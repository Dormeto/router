# Google Cloud: the router and the manager

From router 0.40.0, the Dormeto manager reads a Google Cloud router and acts through it as it does an AWS one. The router
keeps its journal and its check summary in Firestore, answers the manager's calls on one route, `POST /v1/actions`, and
reports to the manager as an AWS router does: after each state change and each check, it puts its journal and its state
on the manager's event bus itself, with credentials the manager's API gives it, so the manager no longer polls it (router
0.41.0 and manager 0.25.0). This page is what the router keeps, what it answers, what it reports and
what is its own. The connection
(the manager's two service accounts and the grants that reach this router) is made by `dormeto gcp connect`, which is
documented in the CLI's README, not here.

## Standalone workloads

From router 0.42.0. A workload is of one of two kinds: an HTTP workload (a backend service of an Application
Load Balancer) or a standalone workload, one Compute Engine VM, managed instance group or Cloud SQL instance that no load
balancer serves ([Standalone workloads](standalone.md)). A standalone workload's row, status and REST `Workload` carry
`kind: "standalone"` and `resource`, its path, and none of `urlMap`, `backendService`, `wakerBackendService`, `lb` or the
waker's settings; its status carries its idle signals and the nap estimate from them. The `preview` and `onboard` actions
take `resource` in place of `urlMap` and `backendService`; `waiting-page`, an exclusion naming a backend service and a nap
window's `wake` are refused for it.

## What the router keeps

- **The event journal**, `events/` in the router's Firestore database: one document for each change of a workload's state,
  with the id `<stateAt padded to 13 digits>-<workloadId>-<state>`, so the ids sort by time. It is written in the same
  commit as the state change, never apart from it, and holds AWS's `Workload state changed` detail: `workloadId`, `from`,
  `to`, `router`, `region`, `project`, `at`, the `cause`, the `wakeId` and `durationMs` of a wake, a `failure`, `by` (who
  asked, for a nap, a wake or a pause from the manager), the `fallbacks`, the VMs `hibernated`, the priced items a nap `stopped` (below) and the workload's `tags`.
  Events are kept 7 days, for the reports: the daily sweep that removes the old counters removes them too.
- **The check summary**, `router/check`: replaced whole at each check (every 5 minutes, `checkSchedule` is
  `*/5 * * * *`) with the time of the check and how long it took, the time of the last check the schedule started, the
  router's health (the same problems as AWS's health that apply here, such as a manager settings document that cannot be
  read, plus pauses that cannot be read), the router's own pauses (a workload's are in its row) and the count of
  workloads by state. After a check that ran out of its 240 s before it reached every workload, it holds `cursor` too, the
  last workload that check started, written alone right after the check's workloads and again with the summary: the next
  check starts after it, as an AWS router's does, so every workload is checked in turn, even while the summary cannot be
  written (the summary then holds the cursor with the last summary written, or alone with null times). A summary
  that cannot be written fails nothing: the check's work is done. A cursor that cannot be written is said in
  `CheckCursorNotStored`, and one that cannot be read in `CheckCursorUnread`: that check starts at the first workload.
- **The organization's level**, `router/manager`: the manager's whole `settings.json` as it pushed it, kept as one JSON
  string (Firestore refuses as a field name some keys a `settings.json` may hold, such as a custom type's tag key
  `__x__`), with its ETag and the time it was stored. Without a push, the organization level reads as unset. It holds
  `events` too, where the router reports (below), once the manager has said it.
- **Where its reports stand**, `router/report`: `sentThrough`, the id of the last journal event put on the manager's bus;
  `lastSentAt`; `recent`, the ids put within the 5 minutes before `sentThrough`; and, until the next report put,
  `lastError` and `lastRefusal`.

## `POST /v1/actions`

The body is AWS's controller payload, `{ "action": …, … }`, and the answers are AWS's controller answers, each built by
the code behind the REST routes the CLI uses (which keep their own answers). The controller is a private Cloud Run
service: the manager calls it with an ID token of its command service account, which holds `roles/run.invoker` on it
(the grant `dormeto gcp connect` makes).

- **The AWS actions it answers:** `router`, `list`, `status`, `request-nap`, `force-wake`, `pause`, `resume`, `rename`,
  `tag`, `settings`, `waiting-page`, `schedule`, `clear-schedule`, `preview`, `onboard`, `offboard` and `report`. The rows of
  `list` carry AWS's row keys, and `status` AWS's status keys: what AWS's status reads live and Google Cloud does not
  (the load balancer's rules, the targets) keeps its key, empty, as the manager's dashboard reads them. A Google Cloud
  row names its backend service where AWS's names its target group.
- **`status`: the last request and the nap estimate.** Not released yet: router 0.46.0. An HTTP workload's
  `lastRequestAt` and `nap` are AWS's (`nap`: `{ "eligibleAt", "latestAt", "inSeconds" }`), filled from what the idle
  check kept on the run, with no read of the status's own; before, both were null. The status says of the requests
  only what a check read. The check reads them every 5 minutes while the workload is awake and keeps on the run when
  it did; it reads none from a wake until the workload has been awake for its idle window and the metric's 210 s,
  while a pause holds the workload, while a schedule keeps it awake, or while the router's settings cannot be read. A
  read is current when it was made since the last wake and at most two checks (10 minutes) ago.
  - `lastRequestAt` is when the last request a current read counted came (in the request logs, the time of the last
    one the waker would not ignore; else the end of the count's last one-minute point with a request), while it is in
    the window the check reads (the idle window and the 210 s before it). It is null otherwise, which means one of two
    things on Google Cloud: no request in that window, as AWS's null, or requests the check has not read.
  - With a current read, `nap.eligibleAt` is the later of the wake and that request, plus the workload's idle window
    and the 210 s (up to a minute early when the check reads the logs, which it reads a minute further back), and
    `latestAt` is one check (5 minutes) later: both are as old as that read, 10 minutes at most.
  - From a wake to the first read after it, the estimate counts from the wake alone, the earliest the nap can be, and
    is answered while that time is ahead; once it has passed, `nap` is null until the check has read.
  - `nap` is null too when the last read is older than two checks (the check is not reading), when the workload is
    not awake, and while a pause holds it: no nap is said due, and no last request said, from requests the check did
    not read.
- **The Google Cloud one:** `manager-settings` (below). The journal is no action's answer: the router reports it (below), and `{ "action": "events" }` is refused as any action the router does not serve (`unsupported` with `refusals`, else a 400 `unknown-action`).
- **`router`** answers AWS's keys and `report`, where the router's reports stand (below); `GET /v1/health` answers it too,
  beside the version, for `dormeto gcp routers show`.
- **`report`** (`{ "action": "report", "workloadId" }`, the manager's ask after an onboarding) puts the workload's row on the
  manager's bus as one `Workload listed` event, so the manager lists the workload before the router's next check. It
  answers AWS's `{ "reported": true }`, or `false` when the router reports nowhere, does not list the workload, or the put
  failed (`ReportFailed`, `what: listed`): the next check lists it then.
- **`upgrade`** (`{ "action": "upgrade", "version", "digests": { "europe", "us", "asia" }, "access", "by" }`) has the
  router update its own waker service, then its controller, to Dormeto's public image of a newer release, by the digest
  of its region's multi-region. It answers `{ "operation": "upgrade", "state": "running", "version", "from" }` and does
  the work in a task of its queue; `{ "action": "upgrade", "op": "get" }` answers the last one, `{ "version", "from",
  "state": "running|done|failed", "step", "error"?, "by", "startedAt", "endedAt"? }`, or `{ "state": "none" }`. In
  `router`, `upgrade` says `{ "allowed", "image": "dormeto|own|null", "recorded"?, "access", "last" }` (`image` is null
  before any install record; `recorded` is the version the install record names, absent when it names none: it stays
  the version before while an upgrade that replaced the controller has not ended). Its refusals are 409, each with a
  reason:
  - `upgrade-not-granted` (the router was not installed `--with upgrades`), `own-image` (an image of `--image`) and
    `access-change` (`access` is not the digest of this router's `access.json`: the release needs another install)
    are `dormeto gcp routers install`'s to do;
  - `not-newer`, `upgrade-running` and `registry-unreadable` (Dormeto's registry did not answer) need nothing but
    another release, or another try.

  A digest that is not the one Dormeto's registry gives the version's tag is a 400. See
  [Upgrades](#upgrades-from-the-manager).
- **The AWS actions it does not answer:** AWS's `wake`, `nap`, `release`, `check`, `ensure-awake`,
  `refresh-lists` and `clusterCheck`, which AWS receives as invocations, and any other name, are answered as AWS's
  controller does: with `"refusals": true`, a refusal `unsupported` (`unknown action: <name>`); without it, a 400
  `{ "error": "unknown action: <name>", "reason": "unknown-action" }`. The wake, nap, release, check and list refresh are
  this router's own work, started by its Cloud Scheduler job and its waker.
- **Refusals.** With `"refusals": true`, a refusal is a 200 `{ "refused": { "code", "message" } }` with AWS's codes,
  `invalid`, `not_found`, `conflict` and `unsupported`; without it, the REST routes' status and `{ "error", "reason" }`.
  An `upgrade` refusal also carries its reason, `{ "refused": { "code", "message", "reason" } }` (`upgrade-running`,
  `not-newer`, `access-change`…, `bad-request` for a 400): the manager decides from it. The actions AWS serves too keep
  AWS's two fields. The problems
  AWS answers as `{ "problems": […] }` (a settings write, a waiting page, a schedule) are answers either way. A pause's
  `keepAsleep` that is not `true` or `false` is refused (`invalid`: `keepAsleep must be true or false`), as on AWS.
- **The REST names beside AWS's.** The REST Workload carries `workloadId` beside `id` and `pauses` (a list, as the rows' are)
  beside `paused` (the first of them): the CLI reads the one, the manager the other. The onboarding takes `databases` or
  `cloudSql`, `settings.fallbackInstanceTypes` or the top-level `fallbackInstanceTypes` (below). A put of a waiting page
  needs `by`, who sets it. The waker answers a request with no workload header, or a header that names no valid ID, a 400
  `{ "error": "x-dormeto-workload names no workload", "reason": "bad-request" }`.
- **`status`'s `settings`** hold AWS's six keys (`idleMinutes`, `waitSeconds`, `drainSeconds`, `wakeTimeoutSeconds`,
  `maxHolders`, `failedRetrySeconds`), and `wakeMode` is beside them, at the top of the status, as on AWS.
- **The fallback machine types after the onboarding.** Not released yet: router 0.46.0. The `settings` action of a workload
  takes `fallbackInstanceTypes` beside the settings of the levels, as on AWS: a list of at most 5 machine types, an empty
  one removing them, checked as at the onboarding (the [Compute Engine page](google-cloud-compute-engine.md#capacity-and-fallback-machine-types)
  has the checks and their words) and answered in `problems` when refused. `status` carries `fallbackInstanceTypes` while
  the workload has some, an HTTP or a standalone one, beside `fallbacks`, the types its VMs run on now.
- **The manager's own actions say who asked**: a wake or a nap from the manager carries `by`, and its events the cause
  `manager`; a pause carries `by` too: the pause itself writes no event, and the wakes it starts write theirs, with the
  cause `pause` and its `by`.

### `manager-settings`

`{ "action": "manager-settings", "settings": <the manager's settings.json>, "etag": <its ETag>, "events"?: { "url",
"audience" } }` stores them in `router/manager` and answers `{ "etag" }`. The `etag` is a string of 1 to 256 characters;
`settings` is needed. `events` is where the router reports: `url`, the https URL of the manager API's route
`/routers/credentials`, and `audience`, the API's endpoint, which the router's identity token names. A push without `events`
keeps the one stored, and `"events": null` stops the reports; anything else than these two strings is a refusal.
`{ "action": "manager-settings", "events": … }` alone (an organization whose `settings.json` was never written has no
ETag to push) stores `events` and leaves the settings and their ETag as they are, none staying none: the answer's `etag`
is the one stored, or null. With `settings`, the `etag` is needed; with neither `settings` nor `events`, the call is refused.

## Reports to the manager

A router whose `router/manager` holds `events` reports; one without reports nothing.

- **Its credentials:** `POST <url>` with `Authorization: Bearer <identity token>` and no body: the token of the router's
  service account for the `audience`, from the metadata server, kept until 5 minutes before it expires. No role, API or
  key is added in Google Cloud: `gcp/access.json` does not change. The manager's API takes the router's project and
  region from the token, never from a body, and answers `{ "credentials": { "accessKeyId", "secretAccessKey",
  "sessionToken", "expiration" }, "bus": { "name", "region" }, "source", "managerSettings": { "etag" } }`: a session of
  the manager's own role, an hour long, that may put on the manager's bus the source
  `dormeto.router.gcp/<project>/<region>` only. The router keeps it in memory, never in Firestore nor in a log, and asks
  again 5 minutes before it expires, plus up to 5 minutes drawn by instance (the controller and the waker ask on their
  own). An answer whose `source` is not `dormeto.router.gcp/` followed by the router's own project and region, or whose
  bus region does not look like a region, is not used: nothing is put (`ReportFailed`).
- **What it puts:** PutEvents, `POST https://events.<bus region>.amazonaws.com/` (`X-Amz-Target: AWSEvents.PutEvents`),
  signed with Signature Version 4 by the router itself (no SDK: the image carries no `node_modules`), entries
  `{ "EventBusName", "Source", "DetailType", "Detail" }` with the session's `source`, at most 10 entries and 256 KB a
  call, a detail under 64 KB. A put refused for its credentials (a 403, or an expired token) drops them and asks the
  manager again, once a report.
- **After each state change** (the controller's and the waker's, once the journal's commit is made): the journal's
  events after the cursor, each as `Workload state changed` with the event's detail (its id left out).
- **After each check** (once `router/check` is written): the same, then `Router checked` in chunks under 64 KB, AWS's
  detail (`router`, the `list` action's router with its `region`; `checkedAt`, `durationMs`, `health`, `pauses`,
  `counts`, `chunk`, `workloads`, the `list` action's rows) and `managerSettings.etag`, the ETag of the organization's
  settings the router holds, which the manager compares with its own file to push it again.
- **The cursor** moves through the last entry put: a call that PutEvents failed in part (`FailedEntryCount`) moves it to
  the entry before the first that failed for a while (throttled or internal), and the rest goes at the next report. An
  entry refused for good (a detail over 64 KB, never sent; another per-entry error; a `ValidationException` to it alone)
  is dropped, logged `ReportDropped` with its journal id (`check` for a `Router checked` chunk), and passed: the cursor
  and the other entries go on. An AWS error is kept and logged by its type and its message's first line, 200 characters
  at most, the session's secrets masked. An event can commit after a later one
  (its time is taken before its commit, and the waker and the controller are two services): each report reads the
  journal from 5 minutes before the cursor and leaves out what `recent` holds, so a late event is put and none is put
  twice.
- **A failed report** holds a state change 2 s at most, a wake's included, and a check too: one report is 2 s at most,
  its credentials, its calls and their two tries included (a 429, a 5xx or a lost connection is tried once more; a
  refusal and a request that ran out of time are not). It is logged (`ReportFailed`; a transition held to its 2 s,
  `ReportSlow`) and kept in `lastError`, and the next report starts from the cursor: an event waits for the next state
  change or check, 5 minutes at most.
- **A refusal**, the credentials route's 403 `router_unknown` (no Google Cloud connection, or the router is not
  registered), is kept in `lastRefusal` and logged once a check (`ReportRefused`). While it lasts only the checks ask;
  the first one put clears it.
- **`report`** (in `router` and `GET /v1/health`): `{ "host", "lastSentAt", "sentThrough", "lastError"?,
  "lastRefusal"? }`, `host` the host of the route's URL; null without `events`, and `{ "error" }` when it cannot be read
  within 2 s.

## What a nap's event names

The `Workload state changed` event of a nap (`to` ASLEEP) names what the nap stopped as priced items, `stopped`, at most 50,
which is what the manager prices (AWS's event names its own the same way). The failed workload's release, which puts a failed
workload to sleep (cause `failed-released`), names them the same way. The run keeps the names of the VMs (and GKE owners) a nap
stopped or suspended, which the row's `hibernated` reads; the items are only for the event.

- **A VM** (`gce`): `{ kind, machineType, family, vcpus, memoryGb, count, os, spot?, suspended?, zone }`. `family` is the machine
  type up to its first `-` (`e2-small` is `e2`, `n2d-custom-4-8192` is `n2d`), and a `custom-` type is `n1`. `vcpus` is the
  machine type's `guestCpus`, but the shared cores bill a fraction: `e2-micro` 0.25, `e2-small` 0.5, `e2-medium` 1, `f1-micro` 0.2
  and `g1-small` 0.5. `memoryGb` is the machine type's `memoryMb` over 1024 (GiB, as Google bills). `os` is `Windows` when a boot
  disk's license is in `/projects/windows-cloud/`, else `Linux` (spelled as AWS's items spell it). `spot` is set for a Spot or preemptible VM and `suspended` for
  one the nap suspended instead of stopping. VMs of one machine type, zone, system, Spot and suspension are one item, with their
  `count`.
- **A Cloud SQL instance** (`cloudsql`): `{ kind, tier, engine, edition, ha, region, vcpus?, memoryGb? }`: `engine` is
  `postgres`, `mysql` or `sqlserver` (from the `databaseVersion`), `edition` is `enterprise` or `enterprise-plus`, and `ha`
  is true for a regional instance. `db-custom-N-M` gives `vcpus` N and `memoryGb` M over 1024, and `db-perf-optimized-N-K` gives K
  vCPUs and 8 GB each (Google's Enterprise Plus N tiers have 8 GB a vCPU); the shared cores and any other tier give neither. An instance
  that no longer exists adds no item.
- **What cannot be read** is an `unknown` item, `{ kind, backend, reason }`, with the backend as `status` names it
  (`instance:<vm>`, `asg:<group>`, `k8s:<id>`, `cloudsql-instance:<name>`) and the reason, cut to 200 characters: a VM deleted since the nap
  stopped it, a refused read, a Cloud SQL instance whose engine or tier is unreadable. Each GKE backend is one, with the reason
  "GKE pods are not priced". Describing never stops a nap: the nap reaches ASLEEP whatever these reads answer. A reason starts with Google's status and
  message (the URL left out). When the whole description fails or takes more than 60 seconds, the event holds one unknown item
  with the backend `all` (not an empty list, which would read as nothing running), and the router says `StoppedUndescribed`.

## The organization level

The router reads `router/manager` through AWS's own parsing, so that both clouds read the same file alike: the hibernation
default (`hibernate`), `joinMinutes`, `endedWindowDays`, the defaults and the custom types, and the organization's
`waitingPage`. The levels are AWS's, the workload's own values first, the organization's after the router's. A
part that is invalid is dropped and said, and the rest applies. A document that is not an object reads as unset and the
router's health says so (`manager-settings-unreadable`). What the organization's level supplies shows in the `hibernation`
view of `status` as the manager's level.

## Router-wide pause

The `pause` action without a `workloadId` pauses the whole router, and `resume` without one lifts it; the pause is
kept in `router/pause`, and shows in `list` (`router.pauses`) and in the workloads' own pauses with the scope
`router`. It is the same pause `dormeto gcp routers pause` sets (`--reason`, `--for`, `--until`, `--keep-asleep`).
A `request-nap` for a workload a pause holds is not a refusal: it answers `{ "requested": false, "reason" }` with the pause's words, as on AWS.
## Exclusions

A manager's exclusion pauses a workload as it does on AWS: a `pause` with an `exclusionId` (1 to 64 characters: letters, digits, `.`, `_` and `-`)
keeps its own pause, `pauses/<workloadId>#<exclusionId>`, beside the operator's, and a `resume` with the `exclusionId` lifts
that one alone; without it, a `resume` lifts the operator's. `status` lists the exclusions' pauses first, with their
`exclusionId`. An exclusion's `pause` names the workload's `backendService` (a path or a name) where AWS's names the
`targetGroupArn`: another backend service, or an unknown workload, is refused `workload not configured: <id>` (with
`(its backend service is not <path>)` for a backend service), and a `targetGroupArn` is refused (`invalid`). A backend
service path must be the workload's own: the router's project, its name, and its scope (`global`, or `regions/<region>` of
a regional or internal load balancer); a bare name is compared by name alone. Offboarding removes every pause of the workload.

## Names and tags

`rename` and `tag` set a workload's name and tags, kept in its configuration beside the ones the CLI's onboarding sets
(`dormeto gcp workloads onboard --name --set-tag`), and shown in the rows and in each event's `tags`. An onboarding says where
it came from, `source: "cli"` or `"manager"`.

## Onboarding through the manager

`preview` and `onboard` take AWS's onboarder payload: `databases` is a list of Cloud SQL instance names (the CLI's) or of
AWS's entries `{ "kind": "cloudsql-instance", "id": <name> }`, not both in one list, and an entry of another kind is
refused (`invalid`); the fallback machine types are `settings.fallbackInstanceTypes`, or `fallbackInstanceTypes` at the
top level, and the REST body's `cloudSql` is accepted beside `databases`: both forms given and different are refused
(`invalid`). GKE access and request logs are not taken: they stay with the CLI. An onboarding from the manager
records `onboardedBy`, who asked (`unknown` when the payload names no one), which the workload's `status` and the REST Workload carry, not the rows of `list`;
one from the CLI records no one. `status`'s `instance` and `asg` backends carry `resourceId`, the numeric id the
onboarding stored (the manager removes the `dormeto=managed` binding on that id at an offboarding, whoever bound it, the
CLI too), and their `location`; a backend stored without its id has none. `status` also keeps the workload's `requestLogs`.

## Ended windows

An ended window (a schedule's window with a date that is past) is removed from its schedule at a check, once it ended
`endedWindowDays` days ago: the organization's value, 365 days when it sets none, and 0 keeps them. When the
organization's settings cannot be read, none is removed, since the organization's 0 may be there. Each removal is
logged, `EndedWindowsRemoved`.

## Upgrades from the manager

From router 0.45.0.

A router installed with `dormeto gcp routers install --with upgrades` holds the role `dormetoRouterUpgrade`
(`run.services.get`, `run.services.update`) on its own two Cloud Run services, and nowhere else. The manager then asks
it to upgrade itself: the manager gains no permission in the project.

- **What it changes:** the two services' image and `DMT_VERSION`, every other setting of the install kept, then the
  install record's image, version and digest. Cloud Run keeps the old revision serving until the new one is ready.
- **What it never does:** deploy an image outside `<europe|us|asia>-docker.pkg.dev/dormeto-releases/router/router`, or
  one whose digest is not the release's in that registry (the router reads the tag's digest itself, without a token);
  change a role, a grant or any other resource. A release whose install differs (the access digest: the APIs, the
  roles' permissions, the grants, the features and the manifest's `install` number) is refused, and the CLI installs it.
- **When a revision does not start:** the service's template goes back to the image that serves, and the upgrade ends
  `failed` with its step and Cloud Run's reason. Asked again, it deploys again.
- **When it fails after the controller was replaced** (the health, the record): the task fails and the queue runs it
  again on the new controller, which leaves the services that serve the target. If the queue's tries run out, the
  upgrade reads `failed` 15 minutes after its start, and the same version asked again ends it.
- **Two requests at once:** one is taken, the other is refused `upgrade-running`.
- **What the grant allows beyond this code:** IAM cannot limit which image an update deploys. Whoever takes over the
  controller could deploy another image as the router's service account, which it already runs as.
- **What the manager does:** it reads `upgrade` in the `router` answer and offers the upgrade only when the router
  would take it: installed `--with upgrades`, on Dormeto's image, with the access of the manager's release. Otherwise
  it shows the reason with the `dormeto gcp routers install` command. A router at the release whose last upgrade to it
  failed is offered the upgrade again only while `recorded` is another version: the same version asked again ends it.
  Its operation sends the action with the release's digests and reads `op: get` every 10 s, for 16 minutes at most; a
  send refused `upgrade-running` is followed when the router's last upgrade runs to that version, and any other refusal ends the operation with its reason. `dormeto gcp routers upgrade` starts that
  operation from the CLI.

## Limits

- **The router reports.** A router older than 0.41.0 does not report: the manager shows it
  too old, with the `dormeto gcp routers install` command that upgrades it.
- **A router older than 0.40.0 has no `/v1/actions`**: the manager lists it with its version and says which
  `dormeto gcp routers install` command upgrades it.
- **The journal is 7 days.** When the manager refuses the reports or cannot be reached for longer, it loses the changes in between; its
  history is inferred from the next check's states.
- **The IP lists stay the router's:** the manager's catalog is in S3, which a Google Cloud router cannot read.
- **What only the CLI undoes:** `offboard` refuses (`conflict`) a GKE workload, whose Kubernetes access is the
  operator's, and a workload whose onboarding turned its backend service's request logs on, which the manager's accounts
  can't set back; the refusal names the command that offboards it, `dormeto gcp workloads offboard <id> --project <p>
  --region <r>`.
