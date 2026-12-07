<div align="center">

<a href="https://dormeto.com"><img src="https://dormeto.com/img/icon.svg" alt="Dormeto" width="96" height="96"></a>

# Dormeto router

[Website](https://dormeto.com) · [Get started](https://dormeto.com/get-started.html) · [Product](https://dormeto.com/product.html) · [Manager](https://github.com/Dormeto/manager)

</div>

Data plane of [Dormeto](https://dormeto.com) ("nap" in Esperanto): it puts idle web workloads to
sleep and wakes them just-in-time on the next request.

**[Supported scenarios](docs/scenarios/README.md):** EC2 instances, Auto Scaling groups, ECS services, RDS and Aurora
databases, standalone workloads, Kubernetes on EKS, and on Google Cloud Compute Engine VMs, Cloud SQL databases and Kubernetes on GKE, each with
its diagram, services, measured wake time, behavior and limits.

On AWS the router is two Lambda functions for the workloads behind an Application Load Balancer (on Google Cloud, [two Cloud
Run services](#google-cloud) of the same two roles):

- `waker` Lambda: ALB target used only while the workload naps. It wakes the workload once, holds the request up to
  `waitSeconds`, then answers a `307` or a self-reloading waiter page.
- `controller` Lambda: switches the ALB rule weights, naps idle workloads (scheduled check of the ALB `RequestCount`) and
  wakes them: it stops and starts EC2 instances and databases, scales Auto Scaling groups, ECS services and Kubernetes
  Deployments to 0 and back, and reconciles external changes.

**Standalone workloads** (router 0.42.0): a workload may also be one EC2 instance, Auto Scaling group, ECS
service, RDS instance or Aurora cluster that no load balancer serves (its configuration has `kind: "standalone"` and
`resourceArn`). It naps when its idle signals (CPU, network, a CloudWatch metric of your own) stay under their thresholds
for its idle window (120 minutes by default), on a schedule or on a person's word, and wakes on a schedule or on a person's
word: nothing wakes it on demand, and it has no waker target group, rule or waiting page. See
[Standalone workloads](docs/scenarios/standalone.md). The rest of this section is an HTTP workload's.

A workload is identified by its **application target group**. Its **rules** are every listener rule of the target
group's load balancer that forwards to it, found at each nap, wake and idle check: a nap switches all of them to the waker
before stopping the backend, a wake switches them back once the targets are healthy. Instrument each rule: a weighted
forward to the application target group (weight 1) and to the workload's waker target group (weight 0), the tag
`dormeto:workload = <workload id>` (the controller may only change tagged rules), and `ignore_changes = [action]` in
Terraform. A rule forwarding to the target group without being instrumented (no waker target group, missing tag, other
target groups, or a listener default rule) is an **issue**: the router never naps the workload while it exists, wakes it
if it appears while the workload sleeps (that rule would reach the stopped backend), and shows it in the status.

Instances are **discovered** from the application target group: every instance target tagged
`dormeto:workload=<workload id>` is managed; other targets are ignored (and shown on the admin dashboard). The nap records
the instances it stopped and the wake starts exactly those. A static `instance_ids` list on the `workload` module is
still supported.

**Auto Scaling groups** tagged `dormeto:workload=<workload id>` and feeding the application target group are managed as
a whole: the nap records their sizes, suspends the scaling processes and scales them to 0; the wake restores the sizes
and resumes the processes. Their instances are never stopped one by one. With a **warm pool** in `Stopped` state and
reuse on scale-in, a nap returns the instances to the pool and a wake restarts them instead of launching new ones (the
application must start at boot); the admin dashboard recommends that configuration when a group has no pool, a running
pool or no reuse on scale-in.

**ECS services** tagged `dormeto:workload=<workload id>` and feeding the application target group (found with the
Resource Groups Tagging API) are napped by `desiredCount = 0`, with their Application Auto Scaling target suspended; the
wake restores both.

**Databases** (RDS DB instances and Aurora DB clusters) tagged `dormeto:workload=<workload id>` are **companions**: the
nap stops them after the application (without waiting), the wake starts them and waits until they are available before
starting the application. A wake that outlasts one Lambda invocation continues in a new one (same wake id) until
`wake_timeout_seconds` (1800 s for a workload with a database, 600 s otherwise: the built-in values of the levels, below, whoever
wrote the workload). While a workload sleeps, a database restarted by AWS after
7 days is stopped again. Read replicas and Aurora Serverless v1 are ignored.

**No-wake requests** get the waiter page without waking the workload: `HEAD`, bot and scanner user agents, well-known
scanner paths (built in), and the configurable **no-wake rules** (`no_wake_rules` on the `router` module for every
workload, and on the `workload` module). A rule matches when all its conditions match: `source_ips` (addresses or CIDR
ranges, from the last `X-Forwarded-For` entry), `path_prefixes`, `path_pattern`, `user_agent_pattern`, `headers` (exact
`value` or `pattern`). Rules also apply to the waiter page's probe. Ignored requests are logged (`WakeIgnored`, with the
reason) and the rules are shown on the admin dashboard.

```hcl
no_wake_rules = [
  { name = "office", source_ips = ["198.51.100.0/24"] },
  { name = "uptime-monitor", user_agent_pattern = "^dormeto-uptime/" },
  { name = "health", path_prefixes = ["/healthz"], headers = [{ name = "x-monitor", value = "yes" }] },
]
```

**Wake mode** (`wake_mode` on the `workload` module): `any` (default) wakes on every request that passes the filters;
`browser` wakes only on the waiter page's JavaScript probe, the `x-dormeto-wake: 1` header (API clients, scripts) or a
**wake rule** (`wake_rules`, same format as the no-wake rules, for example `path_prefixes = ["/api/"]`). Other requests
get the waiter page at once (or JSON naming the wake header), so scanners that do not run JavaScript never wake the
workload; a request arriving during a wake is held as usual. The filters (no-wake rules, `HEAD`, bots, scanner paths)
apply to the probe too. On Google Cloud the waiter page's probe goes to `/_dormeto/wake` with the visitor's path in
`x-dormeto-path`. A workload that sleeps or wakes answers a `202` there, not a `503`: see [the Compute Engine
page](docs/scenarios/google-cloud-compute-engine.md#the-waiting-page).

**Settings and their levels (router 0.37.0):** a workload's idle window, waits, wake timeout, held requests, retry
after a failed wake and wake mode each come from the first level that sets them: the workload, its type, its router,
the organization, then the built-in value. The `workload` module's `idle_minutes`, `wait_seconds`, `drain_seconds`,
`wake_timeout_seconds`, `max_holders`, `failed_retry_seconds` and `wake_mode` are null by default: the module then writes
the built-in value, which an older router reads, and lists the setting in `inherits`, which a newer one leaves to the
levels. A value set, even the built-in one, is the workload's own. A **type** is built in (`instance`, `asg`, `ecs`, `k8s`,
or `databases` for a workload with RDS or Aurora, whose wake timeout is 1800 s) or one of the organization's, picked by
`type` on the module, else by its tags; the manager sets each type's defaults, the router's and the organization's. The
no-wake and wake rules of every level add up, the organization's first. The status says where each value comes from.

**IP reputation lists** (`ip_lists` on the `router` module): lists of networks (scanners, cloud ranges) downloaded by
the controller (daily by default) and used by the waker for every workload. `action = "defer"` (default) handles a
listed source as in browser mode: it gets the waiter page and only the page's probe wakes, so a real visitor loses about
one round trip while a scanner that does not run JavaScript never wakes the workload; `action = "ignore"` never wakes.
The `x-dormeto-wake: 1` header and wake rules override the lists. Formats: JSON (every address or CIDR string, for
example AWS `ip-ranges.json`) or text (first column of each line: ipsum, FireHOL, Spamhaus, CSV). Private and reserved
ranges are dropped at download. Behind a CDN or proxy the source address is the proxy's: do not use cloud range lists
there.

A list can also be an S3 object (`s3://bucket/key`), read with the S3 API: private lists, or lists prepared elsewhere.
The module grants the controller `s3:GetObject` on that object only; a bucket in another account must allow the
controller role in its bucket policy, and a customer managed KMS key in its key policy. Without `s3:ListBucket`, a
missing object is reported as `S3 AccessDenied`.

```hcl
ip_lists = [
  { name = "ipsum", url = "https://raw.githubusercontent.com/stamparm/ipsum/master/ipsum.txt" },
  { name = "aws", url = "https://ip-ranges.amazonaws.com/ip-ranges.json" },
  { name = "censys", url = "s3://my-ip-lists/scanners/censys.txt", action = "ignore" },
]
```

**The manager's lists** (`ip_lists_catalog` on the `router` module, router 0.24.0): with a manager, the lists are
downloaded once by its list function, checked (a version that lost more than half its entries is refused) and published
to its bucket with a manifest each. Set `ip_lists_catalog` to the manager's output of the same name
(`s3://<bucket>/catalog.json`): the waker reads the catalog and the manifests every 5 minutes with conditional GETs, and a
list's data only when its version changes, checked against the manifest's SHA-256; nothing goes to the router table, and
the idle check plays no part. A list of `ip_lists` with the same name wins. Routers installed by the manager get the
catalog without any setting, and a change of the manager's `ip_lists` reaches them within 5 minutes.

**Failed wakes (router 0.25.0):** a failure says why — `capacity`, `quota`, `permission`, `configuration`, `unhealthy`
(the backends started, no target became healthy), `throttled`, `timeout` or `unknown` — with the backend and the AWS
message, on the run until a successful wake, in the `FAILED` event to the manager, and on the waiting page with the next
attempt. A failed Auto Scaling launch or an ECS task that cannot be placed is seen while the wake waits (every 30 s), not
at its timeout; no capacity is waited out, as Auto Scaling and ECS keep trying. An EC2 or RDS start refused for capacity
is tried again within the wake (30 s, 60 s, then every 120 s), and an EC2 instance may fall back to the next type of the
workload's `fallback_instance_types`, given back its own type after its next nap (or, if that nap failed, before its
next start); the controller may change only an instance's type, and only the `dormeto:instance-type` tag. Between failed
wakes, requests wait `failed_retry_seconds`, doubled after each consecutive failure, at most 30 minutes, also once the
workload is back to sleep with its failure. A failed workload whose backends run without a healthy target is stopped
once its idle window has passed (unless paused), so a failure never keeps paying.

**Fallback instance types after the onboarding.** Not released yet: router 0.46.0. The controller's `settings` action
takes a workload's `fallbackInstanceTypes`, an ordered list of at most 5 EC2 instance types; an empty list removes them.
The function that checks them at the onboarding checks them here, and refuses in its words, answered in `problems` with
nothing written: `settings: fallbackInstanceTypes: must be a list of at most 5 EC2 instance types, such as t3a.medium`
(`null` is no list). The list is written in the workload's configuration whatever its state: nothing is read or
changed on the instances, so a sleeping workload takes it as an awake one. Its next wake reads it, but for an instance
its last nap hibernated: that one never falls back at that wake, it starts on its own type with the retry only, and the
list applies after its next plain stop (a workload with a list no longer hibernates, unless its own `hibernate` is
`true`). As at the
onboarding, no kind of backend is refused, for an HTTP or a standalone workload: the list is for the workload's own EC2
instances, and a workload without one never uses it. A workload Terraform wrote is refused (`conflict`): `workload <id>
was written by Terraform: set fallback_instance_types in its workload module`. A list removed while an instance runs on
one of its types changes nothing for that instance: its next stop gives it its own type back. The answer is the
settings action's, `{ level, settings, hibernation, resolved }`: `settings` says the list back, and `hibernation` its
resolution, `fallback-types` while the workload has a list and no `hibernate` of its own. `status` answers
`fallbackInstanceTypes` while the workload has some, beside `fallbacks`, the types its instances run on now.

**State history (router 0.26.0):** each state change dates the run (`stateAt`, in summaries and the status) with the
instant of its `Workload state changed` event, and an event of a nap or a wake asked from the manager says who (`by`).
The manager keeps the history from these events and fills a lost one from the next check (the same instant names the
same transition); the router keeps none. Each state change is also logged by the function that wrote it, the controller
or the waker, as a `StateChanged` line with the event's fields without the tags, then `router` and `region`, with or
without a manager: the line Google Cloud's router logs, which adds its `project` (router 0.45.0).

**Refusals and reports (router 0.37.0):** a request the controller refuses (a workload Terraform wrote, one not
configured, a bad name, tags or pause) is an answer, `{ refused: { code, message } }`, for a caller that sends
`refusals: true`, as the manager does: it no longer counts as a Lambda error in the router's health. Without the flag
it is thrown as before. The onboarder answers its own the same way (**The onboarder's refusals**, below). After an onboarding, the manager asks for the workload's row (`report`): the router publishes it
as a `Workload listed` event, so the workload shows in the manager at once instead of at the next check.

**What a nap stops (router 0.27.0):** before stopping, a nap describes its backends by what prices them — EC2 instance
types and OS (an Auto Scaling group at its desired capacity), a Fargate service's task size × desired count, RDS and
Aurora classes, Aurora Serverless v2 at its minimum capacity — and the event of its end carries them (`stopped`) for the
manager's savings. A backend it cannot describe is said as unknown; the nap goes on. A Fargate size needs
`ecs:DescribeTaskDefinition`, in the router's role and DmtRouterBoundary. Since router 0.28.0 an item says what ran on
Spot (`spot: true`): an instance whose lifecycle is `spot` (alone or in an Auto Scaling group: on-demand and Spot
instances of one type are two items), and a Fargate service's share on `FARGATE_SPOT`, its desired count split by its
capacity provider strategy as ECS places tasks (the base first, then the weights); a share on EC2 capacity is not
counted. It reads what the nap already describes: no new permission. Since router 0.29.0 a Kubernetes workload's pods
are described too: on Fargate as a Fargate item per size (the size in the pod's `CapacityProvisioned` annotation, else
its requests plus 256 MB for the Kubernetes components, rounded up to a Fargate size), on EC2 nodes as a `k8s-pods` item
(replicas, each pod's CPU and memory requests, its node's instance type, operating system, allocatable and capacity type,
and whether a node autoscaler removes the nodes they free: Karpenter's labels, or the configuration's `autoscaler`). Pods
without requests are said as unknown. The release of a failed workload, which stops its backends as a nap does, describes
them the same way before stopping them: its event (cause `failed-released`, or `manager` for a person's nap of a failed
standalone workload) carries `stopped` and the instances it hibernated, as a nap's and as Google Cloud's release (Not
released yet: router 0.46.0). A release that finds nothing running names nothing: after a nap that failed once it had
scaled a group or a service to 0, its event has no `stopped`, never an empty list, so the manager lists that sleep as
not described instead of pricing it at nothing; a backend it cannot read is still said as unknown. The other ways to
asleep carry none: a workload found stopped by the check (`external-stop`, `recovered`).

**Kubernetes on EKS (router 0.29.0):** a workload whose application target group serves the pods of one Deployment or
StatefulSet of an EKS cluster, behind an ALB of the AWS Load Balancer Controller (from an Ingress or a
TargetGroupBinding), is napped by scaling its owner to 0 through the `scale` subresource once its pods are drained, and
woken by giving back its recorded replicas (at least 1). A KEDA ScaledObject is paused at 0
(`autoscaling.keda.sh/paused-replicas: "0"`) for the nap and given back its own pause at the wake; an HPA needs nothing
(it leaves a target at 0 replicas alone). The onboarding refuses a new workload whose ScaledObject has
`minReplicaCount: 0`, set or left to KEDA's default, as on GKE and in the same words (router 0.45.0).
The router calls the cluster's API over HTTPS with an EKS token its role
signs and the certificate authority from `eks:DescribeCluster` (no Kubernetes library in the bundles). The endpoint
may be public and open to every address (called directly), or private, or public but limited to some addresses, with
private access on: the calls then go through a **proxy**, a small function of the router's bundle (`kube-proxy.mjs`) that
runs in the cluster's VPC and relays them to the cluster's API (router 0.33.0). There is one proxy per cluster, named
`<router name>-kube-<cluster>`; it only reaches its own cluster's endpoint, holds no Kubernetes identity (the router's
token travels with each call) and needs no NAT gateway. The manager creates, updates and removes the proxies of the
routers it installs; for a router written in Terraform, use the module `terraform/modules/kubernetes-proxy` once per
cluster, beside `eks-access` (its README says to destroy it before the cluster's VPC). A cluster whose public endpoint is
limited to some addresses with private access off is not reachable: turn private access on. The configuration's
`kubernetes` (written by the onboarding) names the cluster, namespace, owner, the switching mode and, for an Ingress,
its name and the Service it routes to; Kubernetes workloads come from the manager's onboarding (the `workload` module
has no Kubernetes setting). Their wake timeout is the built-in 600 s, which leaves room for a node to launch (the onboarding lists it in `inherits`, so the
levels decide; 1800 s with a database companion).

The controller deletes the listener rules it does not own, so the switch lives in the objects it reads:

- **TargetGroupBinding** (`rule`): the rules belong to the customer, instrumented as any other rule (shadow rules,
  weights).
- **An Ingress in an IngressGroup** (`ingress`): the onboarding adds Dormeto's Ingress `dormeto-<workload id>` (label
  `dormeto.com/managed`) to the group in the workload's namespace, ranked just before the customer's
  (`group.order`), with the customer rule's host, path, conditions and `listen-ports` and its target group annotations
  (health check, success codes, thresholds, protocol, target type, attributes), forwarding by `actions.dormeto` to the
  Service with the application's weight and to the waker target group with the waker's. It carries no tag nor any
  annotation the controller applies to the whole group. The controller gives that Ingress its own target group: while
  Dormeto's rule is there, its target group takes the workload's requests, so the idle check counts both target groups,
  the wake waits for a healthy target in Dormeto's, and the status names the one serving (`servingTargetGroupArn`). The
  customer's Ingress is never changed.
- **An Ingress outside any group** (`patched-ingress`): it owns its ALB, so Dormeto patches it (its rule's backend
  becomes the same weighted `actions.dormeto`) and offboarding restores it exactly. GitOps owners need to ignore that
  annotation (the onboarding dialog gives the snippet).

The rule the controller makes for Dormeto's Ingress has no `dormeto:workload` tag: the router finds it by its forward to
the waker target group. After each switch the router waits until the load balancer's rule shows the weights (120 s,
else a `configuration` failure quoting the Ingress's Warning Events); a nap whose switch does not show is aborted and the
workload stays awake (cause `switch-failed`). Wake failures: pods unschedulable (`FailedScheduling`) are `capacity` and
waited out, image pulls and crash loops `configuration`, a 401 or 403 from the cluster `permission`, an unreachable
cluster or a 5xx the new class `cluster`, each quoting the pods' latest Warning Events. Kubernetes changes do not reach
CloudTrail: the idle check finds the replicas set while asleep (GitOps self-heal: a drift event, not a visitor's wake)
and Dormeto's Ingress or the patch changed or removed, applies the switch again and records the drift.

**Access to a cluster:** the router's controller, waker and onboarder roles have EKS access entries in the Kubernetes
group `dormeto:router`, made by the manager when it installs or upgrades the router (`DmtCommandRole`'s statement
`EksAccessEntries`) or by the `eks-access` module (`terraform/modules/eks-access`), which also gives `DmtDiscoveryRole`
the read-only `AmazonEKSViewPolicy`. The group's rights are in [`kubernetes/dormeto-router.yaml`](kubernetes/dormeto-router.yaml),
supposed to be applied (`kubectl apply -f`, or by the module with the `kubernetes` provider): a ClusterRole with exactly
the rights the router checks (read Deployments, StatefulSets, ReplicaSets, Pods, Services, Events, Ingresses, HPAs and
ScaledObjects; get Nodes; scale Deployments and StatefulSets; patch ScaledObjects; create, patch and delete Ingresses),
its binding, and a ValidatingAdmissionPolicy (Kubernetes 1.30 or later) refusing the group's create and delete of an
Ingress without the `dormeto.com/managed` label, and any change of the group adding or removing that label. A cluster on `aws-auth` only (`CONFIG_MAP`) needs the roles mapped by
hand or a switch to `API_AND_CONFIG_MAP`. The controller's `clusterCheck` action asks the cluster what the router may do
(`SelfSubjectRulesReview`, then a `SelfSubjectAccessReview` per right an incomplete review does not list) and names
what is missing; the onboarding refuses a workload until nothing is.

```bash
kubectl apply -f kubernetes/dormeto-router.yaml
aws lambda invoke --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"clusterCheck","cluster":"eks-demo","namespace":"demo"}' /dev/stdout
```

**Statistics:** while a workload is not awake, the waker counts ignored requests per reason, deferred requests (browser
mode) and wakes per trigger in a daily item of the state table (`STATS#<day>`, kept 35 days); the admin dashboard shows
today and the last 7 days. With `metrics_enabled` on the `router` module, the same events also publish the CloudWatch
metrics `IgnoredRequests`, `DeferredRequests` and `Wakes` (namespace `Dormeto`, dimensions `Router`, `WorkloadId`)
through the embedded metric format of the log lines: no API call, about 0.30 USD per metric and month.

**Pause** (router management): a router or a workload can be paused, with a reason, its author and an optional
automatic resume (`until`, at most 366 days ahead). A paused workload, or every workload of a paused router, is never
napped: the idle check skips it and a nap request is refused (`SKIPPED`, reason `paused`, also when the pause arrives
during the drain); the reconcile still runs and requests still wake. Pausing wakes the asleep and failed workloads (a
napping one gets a pending wake) unless `keepAsleep`. Pauses live in the state table (`ROUTER / PAUSE`,
`WL#<id> / PAUSE`, and `WL#<id> / PAUSE#<exclusion>` for a manager exclusion), never in the configuration item that
Terraform writes; an expired pause no longer counts and the next idle check deletes it (`PauseExpired`). The manager
pauses and resumes from its Routers and workload views:

```bash
aws lambda invoke --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"pause","workloadId":"demo","by":"ops@example.com","reason":"load test","until":"2026-10-06T08:00:00Z"}' /dev/stdout
aws lambda invoke --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"resume","workloadId":"demo","by":"ops@example.com"}' /dev/stdout
```

A pause's answer lists in `woken` the wakes this pause started or set, a router pause's queued wakes among them. Resuming a
workload the router does not know is refused (`not_found`: `workload not configured: <id>`), and an exclusion's lift of one
answers `{ "resumed": false }`. Both are from router 0.40.0.

**Schedules (router 0.31.0):** weekly awake and nap windows per workload, and a maximum nap. A schedule is an
operational record like a pause, stored in the state table (`WL#<id> / SCHEDULE`), set by the manager (dashboard, API,
CLI) for any workload whatever wrote its configuration; the `workload` Terraform module does not carry it. The
controller's `schedule` action validates and writes it (`{problems}` and nothing written when invalid, else the stored
schedule, `next` and `maintenanceDue`), `clear-schedule` removes it, and `status` answers `schedule` (null without),
`next` (the next 5 events within 8 days, or 400 when a window has a `repeat` or a `from`: `awake-start`, `awake-end`,
`nap-start`, `nap-end`, with their window) and
`maintenanceDue` (ISO, when `maxNapDays` applies and the workload is asleep). The summary carries `scheduled: true`. From
router 0.40.0, a schedule the router cannot read (a time zone the runtime refuses) is answered as stored, with no `next`
event, and logged `ScheduleSkipped`; the check leaves it out, so its `maxNapDays` is not due either.

```json
{
  "timeZone": "Europe/Paris",
  "windows": [
    { "kind": "awake", "days": ["mon", "tue", "wed", "thu", "fri"], "start": "08:30", "end": "19:00" },
    { "kind": "nap",   "days": ["mon", "tue", "wed", "thu", "fri"], "start": "20:00", "end": "07:00", "wake": "header" },
    { "kind": "nap",   "days": ["sat"], "start": "00:00", "end": "00:00", "wake": "never" }
  ],
  "exceptions": ["2026-12-25", "2027-01-01"],
  "maxNapDays": 7
}
```

```bash
aws lambda invoke --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"schedule","workloadId":"demo","by":"ops@example.com","schedule":{"timeZone":"Europe/Paris","maxNapDays":7}}' /dev/stdout
aws lambda invoke --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"clear-schedule","workloadId":"demo","by":"ops@example.com"}' /dev/stdout
```

- **Fields:** `timeZone` is an IANA name (offsets such as `+01:00` are refused), stored in its canonical form, and required
  with windows. At most 100 `windows` (20 before 0.36.0): `kind` `awake` or `nap`, `days` (a set of `mon` to `sun`, the day the window
  starts), `start` and `end` as `HH:MM` with minutes a multiple of 5. An `end` at or before the `start` ends the next day,
  and `start` equal to `end` lasts 24 hours. A nap window's `wake` is `never` (the default) or `header`. An awake and a
  nap window may not overlap anywhere in the week (refused, naming both); two windows of one kind may, and their union
  counts. At most 100 `exceptions` (local dates `YYYY-MM-DD`): a window that starts on one does not apply. `maxNapDays`
  is 1 to 60. A schedule holds windows, `maxNapDays`, or both. Unknown fields are refused; `by` and `at` in a submitted
  schedule are ignored (the router stores who and when itself). Times are local wall times: a start in a skipped hour
  applies at the first valid minute after it, a start in a repeated hour at its first occurrence.
- **Recurrences (router 0.36.0):** a window can repeat on more than weekdays, within a range of dates. A window without
  the new fields reads as before, and a router before 0.36.0 refuses them as unknown.
  - `from` and `until` are local dates `YYYY-MM-DD`, both included and each optional. No occurrence starts outside them.
    One started on `until` runs to its end.
  - `repeat` replaces `days`: a window has one or the other. `interval` is 1 to 99, 1 by default. Above 1, `from` is
    required: it anchors the count.
  - `{ "pattern": "daily", "interval": 3 }` counts days from `from`.
  - `{ "pattern": "weekly", "interval": 2, "days": ["mon", "thu"] }` counts weeks, Monday to Sunday, from the week of `from`.
  - `{ "pattern": "monthly", "interval": 3, "day": 15 }` counts months from the month of `from`. A `day` past the month's
    end falls on its last day. `{ "pattern": "monthly", "nth": 1, "weekday": "mon" }` takes `nth` 1 to 4, or -1 for the last,
    instead of `day`.
  - Yearly is monthly with `interval` 12: `from` gives its month.
  - `{ "pattern": "cron", "cron": "30 8 * * 1-5", "minutes": 630 }` replaces `start` and `end` too, and takes no `interval`.
    `minutes` is how long each occurrence lasts in wall time: a multiple of 5, from 5 to 10080 (7 days).
  - A `cron` is crontab's five fields, `minute hour day-of-month month day-of-week`, at most 200 characters. Each field is
    `*`, a number, a range `a-b`, a step `*/s` or `a-b/s`, or a comma list of those. Months also take `JAN` to `DEC`, weekdays
    `SUN` to `SAT`, in any case. Weekdays are 0 to 7, 0 and 7 both Sunday. `?` is `*`, as a whole day field. With both day
    fields restricted (anything but `*` or `?`), either one matches. A day field starting with `*`, such as `*/2`, goes alone:
    beside the other day field it is refused, because cron versions read that differently.
  - Every minute of a `cron` must be a multiple of 5: `*` is refused, `*/5` and `0,30` are accepted. An expression that never
    matches (`0 8 31 2 *`) is refused. `cron(...)`, six fields, `L`, `W` and `#` are refused: EventBridge's weekday 1 is Sunday,
    so its expressions do not read the same here.
  - Exception dates, the wake modes and clock changes apply to these occurrences as to weekly ones.
  - A window's own `exceptions` (router 0.36.0), at most 100 local dates `YYYY-MM-DD`: that window does not start on them,
    the others do. The schedule's `exceptions` skip every window. The dashboard moves one occurrence of a series this way: its
    date on the series, and a window of that one date (`from` and `until` the same) at the new times.
  - Overlaps: two plain weekly windows are compared over the week, as above. As soon as either has `from`, `until`, `repeat`
    or dates of its own, the pair is compared day by day in wall time, over the next 400 local days from the later of today
    and their `from` dates. An exception date, the schedule's or the window's, has no occurrence to compare. The refusal gives the first date:
    `windows[1]: the nap window overlaps the awake window windows[0] (2027-03-15 08:00–12:00)`. Beyond those 400 days an overlap
    is not refused, and the occurrence that started last applies.
- **Joined windows (router 0.36.0):** two occurrences of one kind separated by a short gap count as one, so a workload is
  not woken or napped for the gap. This applies to existing schedules too: set 0 to keep a gap.
  - `joinMinutes` is the largest gap that joins, both ends included: a whole number from 0 to 120, a multiple of 5. 0 never
    joins. The gap is elapsed time, so a clock change counts as it passes.
  - The most specific level that sets it wins: `joinMinutes` on the workload's schedule, the router's (the controller's
    `settings` action), the organization's (`workloads.joinMinutes` in the manager's `settings.json`, within 5 minutes), else
    15. A level that cannot be read counts as unset, logged `JoinLevelUnreadable`. On Google Cloud the same levels
    apply: the schedule's, the router's (`dormeto gcp routers settings --join-minutes`) and the organization's, which the
    manager pushes to the router, else 15. The waker keeps the router's and the organization's values for 60 seconds, so
    a change there reaches it within a minute.
  - Not joined: two kinds, a gap where the other kind starts, a start an exception date or a range removes. The overlap
    check on save compares windows as written.
  - `status` and the `schedule` action answer `joinMinutes`, `joinFrom` (`workload`, `router`, `organization` or `default`) and
    `joinInherited` (`{ joinMinutes, joinFrom }`: what removing the workload's own would give).
  - The limit, as for touching windows: the second start is still a new occurrence, so a manager's Nap or Wake taken before it
    lasts until it.
- **Ended windows leave (router 0.36.0):** the check removes a window that has no valid occurrence ending within the last year
  and none to come. Valid: its pattern, its range, its own dates and the schedule's decide, so a range ending lately whose last
  occurrence is older leaves, and a window without `until` never does. The dates without a window older than a year in the
  schedule's zone leave too (the schedule's and each window's). A schedule left with no window and no `maxNapDays` is removed.
  - The delay is the organization's `workloads.endedWindowDays` in the manager's `settings.json`: 0 keeps them, else 30 to 3650
    days, 365 by default and without a manager. While the settings were never read, or cannot be, nothing is removed.
  - Only between occurrences, since an occurrence's id holds its window's index; and only over the schedule as the check read
    it (a conditional write), so a save since is kept. Logged `EndedWindowsRemoved` with the counts. Who set the schedule
    and when stay as they were. On Google Cloud too, from router 0.40.0, with the `endedWindowDays` of the settings the
    manager pushes to the router: 365 days without them, and 0 keeps them.
- **The check applies it** on the clock's 5-minute marks: the `check_schedule` of the `router` module is
  `cron(0/5 * * * ? *)` (not `rate(5 minutes)`), so 08:45 is met at the 08:45 check, within its latency. Each occurrence
  of a window is applied once (the run item records the last one, `scheduleApplied`), so a missed check or a deploy
  mid-window cannot apply it twice. An awake occurrence wakes an asleep or failed workload as the manager's Wake does
  (cause `schedule`, counted `wake:schedule`) and gives a napping one its pending wake; a nap occurrence naps an awake
  workload (cause `schedule`). A schedule saved in the middle of a window applies at the next check, whose active
  occurrence is not yet applied, and back-to-back windows of one kind are separate occurrences (a manual nap at 11:00 is woken at 12:00
  by an awake window starting then). While an awake window is active there is no idle nap; a manager's Nap inside it
  stays until the window's next occurrence. A nap is skipped when an awake window starts within 30 minutes (the idle
  nap, and a nap occurrence within 30 minutes of its start).
- **Pauses win:** a keep-awake pause (no `keepAsleep`) wins over a nap window, a `keepAsleep` pause over an awake window
  and over the maintenance wake. A hold by a pause postpones the occurrence: it is not recorded, so it applies when the
  hold ends if the window is still active.
- **The waker in a nap window:** a request that would wake gets the waiter page instead (nothing starts, nothing is
  held), unless the window's `wake` is `header` and the request carries `x-dormeto-wake: 1`. No-wake rules still apply
  first. The page tells when the nap ends, with its date when that is more than 6 days away, and the JSON body has `napUntil`
  (`{at, local, timeZone}`); the response also carries `x-dormeto-nap-until`. A nap that goes on past the 8 days read, such as
  windows that keep joining, has no end to tell: the page says "Napping on schedule.", `at` and `local` are null, and the header
  is `unknown`. Refused requests count as `ignored:schedule`. The manager's Wake still wakes (cause
  `manager`).
- **Maximum nap:** an asleep workload that has slept more than `maxNapDays` (from its run item's `stateAt`) is woken
  for maintenance (cause `maintenance`, counted `wake:maintenance`, never as traffic) and napped again by the idle
  check when no traffic comes. A workload asleep since before router 0.26.0 counts from its next state change.

**Hibernation (router 0.32.0):** a nap hibernates the EC2 instances outside an Auto Scaling group it stops instead of stopping them: AWS
saves the memory on the encrypted root volume and a start resumes the processes where they were (faster wakes, warm
caches, sessions kept), at no extra cost. Auto Scaling groups (scaled to 0), ECS, Kubernetes and databases are
unchanged (AWS forbids it for the first two, the others have none). It is on by default and safe: an instance that was
launched with hibernation and is running is hibernated, any other instance is stopped as before, and a hibernation AWS
refuses becomes a stop, so it never fails a nap.

- **AWS requirements, at launch only:** the instance is launched with hibernation enabled
  (`HibernationOptions.Configured`, `hibernation = true` on `aws_instance`), a supported instance family, an encrypted
  EBS root volume with room for the memory (at least the memory plus the operating system and applications), and a
  memory under 150 GiB on Linux (16 GiB on Windows). An instance launched without it can only be stopped; Dormeto never
  changes that. An instance cannot be hibernated in the first minutes after its launch (about 2 on Linux, 5 on
  Windows): AWS refuses and the instance is stopped.
- **Levels, the most specific set wins:** (1) the workload's `hibernate` (`true` or `false`); (2) otherwise, a workload
  with `fallback_instance_types` does not hibernate (a hibernated instance cannot change type, so the inherited default
  would silently disable the fallback that guarantees its wakes; `hibernate = true` on the workload accepts that trade);
  (3) the router's setting (`true`, `false` or unset); (4) the manager's default (`true` when never set), as the router
  last read it; (5) a router without `ip_lists_catalog` uses `true`, the built-in default, while a router that has not
  read the manager's settings yet (just upgraded, before its first check), or whose reads keep failing, stops plainly
  until a read succeeds (logged `HibernationLevelUnreadable`; its health warns while the reads fail), so that an
  administrator's "off" holds from the first nap after an upgrade.
- **Where each is set:** the workload's in the `workload` module (`hibernate`, `bool`, default `null`: inherit; the key is
  written to the configuration only when set, so an apply never writes `false` by default) or at onboarding (setting
  `hibernate`), and afterwards from the manager for the workloads it onboarded (a Terraform workload's is refused:
  "set hibernate in its workload module"); the router's from the manager's Router view or
  `dormeto aws routers settings <router> --hibernate true|false|inherit` (the controller's `settings` action, stored in the
  state table at `ROUTER / SETTINGS` like a pause); the default for every router from the manager's Routers view or
  `dormeto aws settings set --hibernate true|false`, published as `settings.json` beside the IP lists catalog
  (`ip_lists_catalog`), which the routers already read. A router without `ip_lists_catalog` reads no manager settings
  and ignores the manager's default: set its router level instead.
- **The routers' pickup:** each router's check reads `settings.json` with a conditional GET at most every 5 minutes and
  keeps the last value in its state table (`ROUTER / MANAGER-SETTINGS`), so a nap reads the table and never S3. A missing
  object means never set (`true`). An unreadable or invalid one keeps the last value read (with none read yet, the
  manager's level stays unknown and the naps stop plainly) and shows a warning in the router's details and health.
- **A level that cannot be read at a nap is a plain stop** (logged `HibernationLevelUnreadable`), even for a workload set
  `hibernate: true`: the record that could not be read may be an administrator's "off".
- **What a nap does:** hibernated instances go in one `StopInstances` call with `Hibernate`, the others in one plain call.
  The stop wait stays 5 minutes; an accepted hibernation still `stopping` then is left to finish (`HibernationOngoing`)
  and the nap completes. The run keeps `hibernated` (instance ids and time) until a wake reaches `AWAKE`; the nap's event
  to the manager carries the ids. A wake starts the instances as usual (a start resumes a hibernated one) and never
  changes the type of a hibernated instance: a capacity refusal is tried again on its own type until the wake deadline.
- **59 days, then a fresh boot:** AWS does not support an instance hibernated for more than 60 days. A workload
  hibernated for 59 days is woken for maintenance (cause `maintenance`), whether it has a schedule or not, and the nap
  after that wake stops instead of hibernating, so its next wake boots afresh (AWS: start, stop, start). Any wake that
  completes 59 days or more after the hibernation does the same, whatever caused it, and so does a start outside Dormeto
  that the check finds. A schedule's shorter `maxNapDays` wakes it earlier, and a `keepAsleep` pause holds the
  maintenance wake. `status` gives `maintenanceDue` as the earlier of the two.
- **Never hibernated:** instances of an Auto Scaling group, of ECS or of a Kubernetes node group, databases, instances
  launched without hibernation, instances running on a fallback type (stopped so they get their own type back), instances
  of a run that asks for a fresh boot, and everything when the resolution says `false`. `status` answers `hibernation`
  (the resolution and where it comes from, each level, the instances that can hibernate, `freshBoot`; `unknown: true`
  with `false` from the manager while its level decides but has not been read yet).
- **Access: nothing to apply again.** `ec2:StopInstances` and `ec2:DescribeInstances` were already granted, and the routers
  already read the catalog's prefix.

**Waiting page (router 0.35.0):** the page a visitor sees while a workload wakes takes a template (icon, title, description) or
the customer's own full HTML, at three levels, each overriding the one above: the workload, the router, the organization.
Dormeto's own sentences are English or French by the visitor's `Accept-Language` (the answer says `vary: accept-language`),
and a progress bar follows the workload's real wake times. From router 0.36.0 the title and the description take Markdown:
`**bold**`, `*italic*`, `` `code` ``, https links, and in the description also headings, lists, quotes and code blocks. Raw
HTML shows as text.

- **The document:** `{ "mode": "template", "icon": "auto", "title": "Acme portal", "description": "..." }` or
  `{ "mode": "custom", "html": "<!doctype html>..." }`. `icon` is `auto` (the application's favicon), `none`, or a
  `data:image/...;base64` URI of at most 64 KiB (PNG, JPEG, WebP, SVG, ICO, checked by the bytes); `title` at most 80
  characters; `description` at most 500; `html` at most 256 KiB. The most specific level with a document decides the mode; a
  template takes each field from the most specific template that has it (nothing set is a template with `icon: auto`). A
  stored value no check saw (Terraform, a hand-edited `settings.json`) is read through the same rules: a bad field is
  dropped, a custom page with no valid `html` is no document, and the page still answers.
- **Where each level lives:** the workload's in its own item `WL#<id> / PAGE` (written by the `workload` module's
  `waiting_page`, with no `by`, or by the manager), the router's at `ROUTER / PAGE` (the controller's `waiting-page`
  action), the organization's in the `waitingPage` key of the manager's `settings.json`, which the waker and the controller
  read directly with a conditional GET (cached 60 s; a failed read keeps the last value, none on a cold instance; no copy in
  the table; their roles already read the catalog's prefix) apart from `hibernate`, which the check copies as before (a bad
  one never unreads the other). Each field of a stored document (`mode`, `icon`, `title`, `description`, `html`) is its own
  string attribute, so 256 KiB of HTML fits DynamoDB's item whatever its characters. Never fields of the configuration. A
  Scan of the check still reads (and bills) these items before its filter drops them. `deleteWorkload` removes the items.
- **Terraform:** `waiting_page = { mode = "template", icon = "data:image/png;base64,${filebase64("logo.png")}", title = "..." }`
  or `{ mode = "custom", html = file("waiting.html") }`; null writes nothing. The workload then refuses changes from the
  manager (a delete too, of an item without `by`). Moving a workload to `waiting_page` over a page the manager wrote may fail
  at the first apply: clear the page in the manager first. HCL checks sizes in bytes and shapes; the router checks the rest.
- **The favicon:** a nap reads the application's home page (`https://<first literal host of its rules>/`, certificates
  checked, `dormeto-router`, at most 3 redirects on the same host, 256 KiB), takes its `icon`, `shortcut icon` or
  `apple-touch-icon` link, else `/favicon.ico`, and keeps it (at most 32 KiB, its type from its bytes; only a rule that is all host, or the path `/*`, gives the host) in `WL#<id> / FAVICON`.
  It runs only when the page is a template with `icon: auto`, at most once in 24 hours whatever the outcome, inside a 3 s
  budget, after every check of the nap passed and just before the route switches; it never fails or changes the nap. An
  internal load balancer, a wildcard or host-less rule, an `http:`-only listener or a favicon behind a login gives no
  icon: upload one.
- **The progress bar:** a wake that reaches `AWAKE` adds its duration to the run's `recentWakes` (the last 10); the page
  uses their median. Answers in `WAKING` carry `x-dormeto-wake-elapsed` (ms) and, with a recorded wake,
  `x-dormeto-wake-typical`. A custom page gets the probe at the very start of its document and its `data-dormeto`
  hooks (`status`, `elapsed`, `progress`) and the `dormeto:state` event; a template answer carries a content security policy,
  a custom one none.
- **The waker reads these settings** only when it answers an HTML page, after the wake was triggered, cached 60 seconds per
  warm instance (200 workloads at most), waiting 1 second for them at most; a read that fails or is late keeps the last value
  (or none) and logs `WaitingPageUnread`.
- **Access: nothing to apply again.**

**Health** (`router` action, manager Routers view): the last scheduled idle check (late after three periods: an error,
workloads do not nap), Lambda errors and throttles of the controller and the waker over 24 hours and the waker's peak
concurrency, messages waiting in the `check-failures` and `controller-failures` queues, IP lists' last download, failed
workloads; and the router configuration with its source (`terraform`). Metrics and queues are read at most once a minute.

Health also warns when the router can need more than 80% of the account's Lambda concurrency limit in the region (10 in
a region the account barely uses): its waker's 24-hour peak plus its queued naps and wakes, drift repairs and the check.
Requests beyond the limit get errors until a quota increase.

**Onboarding** (`<router>-onboarder`, invoked by the manager): `preview`, `onboard` and `offboard` a workload from its
application target group, with their own role (the controller keeps its least privilege). The workload id is derived
from the target group (16 hexadecimal characters of the SHA-256 of its ARN: `printf %s <arn> | shasum -a 256 | cut -c1-16`);
people see its name, the target group name unless given at onboarding, changed with the controller's `rename` (the
`workload` module's `name` for Terraform workloads). One permission per router (`dormeto-alb`) lets the load balancers
invoke the waker from its target groups `<router>-*`, so router names have at most 15 characters. Upgrading to 0.20:
the router's permission is created first; the per-workload `alb-<id>` statements of earlier versions stay (offboarding
removes those of manager workloads; the `workload` module only forgets its own, remove them by hand if wanted). Onboarding tags the backends
`dormeto:workload` (with the marker `dormeto:tagged = onboarder`), creates and registers the waker target group, writes
the configuration and covers every rule forwarding to the target group; each step finds what exists first, and a failed
onboarding of a new workload is undone. Offboarding (the workload awake, or with `force`, below) removes only what onboarding added: shadows,
rules back to a plain forward, waker target group, permission, the tags carrying the marker, the configuration. A
workload written by the `workload` module is refused (remove the module instead). A standalone workload (router
0.42.0) is onboarded from its resource: `preview` and `onboard` take `resourceArn` in place of `targetGroupArn`,
and tag the resource and its databases; the reasons a resource cannot be one are on
[its page](docs/scenarios/standalone.md#what-can-be-standalone).

**The onboarder's refusals.** Not released yet: router 0.46.0. The onboarder's refusals are answers too,
`{ refused: { code, message } }`, for a caller that sends `refusals: true`, which every manager from 0.22.0 sends with
each synchronous call and reads back as the error of before, with its code. Without the flag, or with a value that is
not `true`, a refusal is thrown as before: a Lambda error with the same words. The codes are the controller's:

- `invalid` (an onboarding its preview refuses, in the words `cannot onboard <id>: <the problems>`; a database that
  does not exist; a `databases` entry without an `id`);
- `conflict` (the workload, its target group or its resource is another workload already; an offboarding of a workload
  Terraform wrote, or of one that is not awake);
- `unsupported` (`unknown action: <name>`).

`not_found` is not used: offboarding a workload the router does not know finds nothing to do, as before. A preview's
`problems` stay an answer (`ok: false`), never a refusal. A failure is no refusal and stays a Lambda error, whatever
the flag: AWS's own errors (throttling, a right the role or `DmtRouterBoundary` lacks, the Amazon Cognito rule below),
a Kubernetes switch the load balancer did not apply, an onboarding stopped by one of these (`cannot onboard <id>: …
(undone)`), one whose undo is incomplete, and an offboarding left incomplete (`offboard of <id> incomplete: …`). An
error the Kubernetes checks caught (EKS throttled, the cluster's API unreachable) is one too: the preview lists it
among its `problems` as before (`cluster <name>: <the error>`), and an onboarding whose preview has one fails with the
words of a refused one (`cannot onboard <id>: <the problems>`) instead of answering `invalid`: try it again. A
refusal answered is no error of the onboarder function (its Lambda `Errors` metric); the router's health never counted
the onboarder's errors: it reads the controller's and the waker's.

A `databases` entry names its database, `{ kind, id }`: `kind` is `rds-instance` (also when left out) or
`rds-cluster`, `id` its identifier. An entry without an `id` is refused at `preview` and at `onboard`
(`invalid`: `databases: an entry needs an id: the RDS instance or cluster identifier`), and `databases` that is not a
list too (`databases: must be a list of { kind, id } entries`), with the flag or without. Before, RDS answered every
instance of the region for such an entry and the onboarder took the first as the companion; the manager's API has
refused one since manager 0.24.0. Offboarding still untags what an earlier onboarding tagged that way.

**A forced offboarding.** Not released yet: router 0.46.0. `offboard` takes `force: true` (the boolean; any other value
is not read) for a workload that is down, `ASLEEP` or `FAILED`, and that cannot or should not be woken first. Everything
the onboarding added goes, as for an awake workload: the shadows and the rules back to a plain forward, or the Kubernetes
switch, the waker target group, the tags, the stored items. The backends stay down: the onboarder's role starts nothing
and sizes nothing, and a forced offboarding needs no right it did not have. The one thing it puts back is a Kubernetes
owner's replicas, with KEDA's pause (the step `restore replicas`), with no wait for a healthy pod, where the plain
offboarding of an asleep Kubernetes workload waits for one.

The answer is `{ steps, left, notGivenBack }`, in Google Cloud's field names. `left` names each backend the last nap
recorded as stopped, by its record: `kind`, `id`, and what the nap recorded of it (a group's `name`, `min`, `max` and
`desired`; a service's `cluster`, `desired` and `scalable`; an owner's `cluster`, `namespace`, `owner`, `replicas` and
`keda`; `hibernated: true` for an instance the nap hibernated). `notGivenBack` has one sentence for each, saying what
its owner puts back:

- an EC2 instance: `instance i-0aaa is stopped: start it`, or `instance i-0aaa is stopped, hibernated: start it`;
- an Auto Scaling group: `Auto Scaling group shop-asg is at 0 instances, its processes AlarmNotification,
  ScheduledActions and AZRebalance suspended: set its minimum size back to 1 and its desired capacity to 2, and resume
  these processes`;
- an ECS service: `ECS service shop/shop-svc is at 0 tasks, its scalable target at a minimum of 0 with its scaling
  suspended: set its desired count back to 2 and the target's minimum to 1, and resume its scaling`, or, with no
  scalable target, `ECS service shop/jobs is at 0 tasks: set its desired count back to 1`;
- a database: `RDS instance shop-db is stopped: start it`, `RDS cluster ledger is stopped: start it`;
- a Kubernetes owner whose replicas could not be given back (the cluster no longer answers, the owner is gone; the
  step `restore replicas` is then `failed`, and stops nothing): `Deployment demo/web is at 0 replicas: scale it back
  to 2`, or, with KEDA, `Deployment demo/web is at 0 replicas, its ScaledObject demo/web-scaler paused at 0: remove the
  annotation autoscaling.keda.sh/paused-replicas of the ScaledObject, then scale the Deployment back to 2`.

```json
{
  "steps": [
    { "name": "restore rules", "status": "done" },
    { "name": "waker target group", "status": "done", "detail": "dmt-dev-shop" },
    { "name": "invoke permission", "status": "skipped" },
    { "name": "untag backends", "status": "done", "detail": "Auto Scaling group shop-asg, RDS instance shop-db" },
    { "name": "workload configuration", "status": "done" }
  ],
  "left": [
    { "kind": "asg", "id": "shop-asg", "name": "shop-asg", "min": 1, "max": 4, "desired": 2 },
    { "kind": "rds-instance", "id": "shop-db" }
  ],
  "notGivenBack": [
    "Auto Scaling group shop-asg is at 0 instances, its processes AlarmNotification, ScheduledActions and AZRebalance suspended: set its minimum size back to 1 and its desired capacity to 2, and resume these processes",
    "RDS instance shop-db is stopped: start it"
  ]
}
```

A sentence never names 0 as a size to go back to. A failed workload's release records the sizes it reads then, so a
group or a service can be recorded at 0 (a wake that failed before it was sized, a nap that failed after it scaled in):
its size before the nap is then not recorded, and the sentence says so, with what a wake would set (the
`dormeto:wake-desired` size when the record has it, else 1): `Auto Scaling group shop-asg is at 0 instances, its
processes AlarmNotification, ScheduledActions and AZRebalance suspended: its size before the nap is not recorded (a
wake would set it to 1), so set the minimum size and the desired capacity the application needs, and resume these
processes`; `ECS service shop/shop-svc is at 0 tasks: its desired count before the nap is not recorded (a wake would
set it to 1), so set the count the application needs`. A minimum recorded at 0 is the one the group or the scalable
target has: the sentence leaves it out. The `left` item keeps what the record holds, its zeros included.

The answer also has `fallbacks`, `[{ instance, from, to }]`, when instances are still on a fallback type. `left` is
the record of the last nap, not a reading of AWS: after a failed wake, some of what it names may already run. A run
with no record of its nap, or with one that cannot be read, is offboarded all the same: `left` is empty, and
`notGivenBack` says `what the nap of <id> stopped is not recorded: see which of its backends and databases run, and at
which size`.

Without `force`, nothing changes: a workload that is not awake is refused in the words of before (`cannot offboard
<id>: it is <state>, wake it first`), and the manager wakes it, then offboards it. A workload Terraform wrote is refused
with `force` as without. With `force`, an awake workload is offboarded as without it (`{ steps }`), and so is a
standalone workload whose resource is gone. A wake or a nap in flight is refused even with `force` (`conflict`: `cannot
offboard <id>: it is <WAKING or NAPPING>, try again once it is done`): the controller would write the route after the
rules were given back, and start or stop backends the answer had named. Google Cloud's forced offboarding goes through
in these two states.

Like the plain offboarding, a forced one first writes the `offboarding` pause, which stays when the request is then
refused: no nap starts meanwhile, and the workload stays paused until it is offboarded, or its pause replaced or
removed. For a refused `NAPPING`, that pause aborts a nap that is still draining at its commit point: the workload is
then awake again, paused, and offboarding it again is a plain offboarding. A nap already stopping its backends ends
`ASLEEP` or `FAILED`, a wake `AWAKE` or `FAILED`, and the check ends one whose invocation stopped: ask again then.

Then, before it removes anything, a forced offboarding claims the run for the state it read (`offboardingAt`; a run
whose state changed since is refused, `conflict`). The check then leaves the claimed workload alone for 10 minutes: it
is not woken for its rules, which are no longer instrumented, no route is repaired, no state is inferred from its
backends, and a failed one is neither retried nor released. The claim is removed when the offboarding ends having
changed nothing (a refusal, AWS throttling its first reads), so the check has the intact workload again; one that ends
half done keeps it, until it is finished or the 10 minutes have passed.
The run is read again before the stored items go, since a request still starts a wake until the switch is given back.
A wake found then leaves the offboarding incomplete: a Lambda error for every caller, never a refusal, because the
rules, the waker target group and the tags are already gone (`offboard of <id> incomplete: workload configuration: kept,
it is WAKING: a wake started while it was offboarded; done already: <the steps done>; offboard it again once it is
done, which finishes it`). The stored items are kept; the workload wakes with no waker in front of it and is not
repaired, being offboarded; the same request, once it is awake, finishes the offboarding as a plain one. A refusal
always means that nothing was changed but the `offboarding` pause. An offboarding left incomplete by a failed step
keeps the run: run again with `force`, it names what is left.

**Workload tags (router 0.30.0):** Dormeto's own labels on a workload, key and value (`team = payments`, `env = staging`),
never AWS tags: the manager groups workloads and grants access by them. At most 50 per workload; a key of 1 to 128
characters and a value of at most 256, in letters, digits, spaces and `_ . : / = + - @`; keys are case-sensitive and the
prefix `dormeto:` is reserved. Terraform workloads set them with the `workload` module's `tags` (`map(string)`, default
`{}`); the onboarder's `preview` and `onboard` take `tags`; the controller's `tag` action replaces the tags of a workload
the manager onboarded (a Terraform workload is refused, like `rename`). Summaries, the `list` action, the workload's
`status` and the state change events carry `tags` (`{}` without): the manager reads them from `status` when the router
has stopped reporting.

```bash
aws lambda invoke --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"tag","workloadId":"demo","tags":{"team":"payments","env":"staging"},"by":"ops@example.com"}' /dev/stdout
```

**Shadow rules:** a customer rule is covered by a Dormeto rule just before it on its listener (same conditions, weighted
forward, tags `dormeto:workload` and `dormeto:shadows = <rule ARN>`), so the customer's rule and its infrastructure as
code stay untouched. A shadow only passes over the workload's own rules and rules no request of the customer rule can
match (other literal host headers): never an authentication, a redirect or another target group that could take those
requests. A rule with an action before its forward or a rewrite, or with no free priority, is instrumented in place; a
rule forwarding to other target groups too (blue/green) is left alone (an issue). ELB changes a rule that authenticates
with Amazon Cognito only for whoever may read its user pool client: the controller and the onboarder may, on the user
pools of their account and region (0.23.1; installed routers need the `DmtRouterBoundary` of that release). **Drift:** CloudTrail events on rules,
target groups and `dormeto:workload` tags (any caller but the router's roles, successful calls only) invoke the
onboarder, which repairs the workloads they concern; the idle check asks for a repair when it finds one to make. Each
repair is a drift event (90 days) in the workload status and the router health.

**A customer's Terraform.** Terraform does not know what onboarding added, so every plan offers to remove it, and an apply
is repaired about a minute later (69 s measured twice). Until the repair a rule changed in place forwards straight to the
application, so visitors of a sleeping workload get the load balancer's own error. Onboarding from the manager, a customer's
configuration needs:

```hcl
provider "aws" {
  ignore_tags {
    key_prefixes = ["dormeto:"]
  }
}
```

and `lifecycle { ignore_changes = [...] }` with `action` on a rule instrumented in place (a rule covered by a shadow needs
nothing). `aws_ecs_service`, `aws_autoscaling_group` and `aws_instance` have their fields in their
[scenario pages](docs/scenarios/README.md). The provider block covers everything that provider writes: leave it out if it
also declares `dormeto:` tags, as it does for a workload written with the `workload` module, which is not repaired either.
Checked with a saved plan on imported dev resources (2026-10-31): without these lines the plan removes the tags on an EC2
instance, an Auto Scaling group, an ECS service, an RDS instance and a rule, and resets the rule's action and the group's
capacity; with them, none of that is in the plan.

```bash
aws lambda invoke --function-name dmt-dev-onboarder --cli-binary-format raw-in-base64-out --payload '{"action":"preview","workloadId":"onb","targetGroupArn":"<arn>"}' /dev/stdout
```

**Events to the manager** (router 0.21.0, `manager_event_bus_arn` or the blueprint's `${managerBus}`): after each idle
check, the controller sends the router's state (identity, health, pauses, counts, workload summaries, in entries under
64 KB) to the manager's event bus; the controller and the waker send each workload state change as it happens. The idle
check also stores the router's health (Lambda errors and throttles, failure queues, concurrency limit, measured at most
every 15 minutes): the `router` action reads it instead of calling CloudWatch. Publishing never fails the work behind it.

**Installed by the manager:** `npm run package` writes `dist/router-<version>.zip`, `dist/blueprint-<version>.json`
(every resource and IAM policy of a router, placeholders filled by the installer) and `dist/router-boundary.json`
(`DmtRouterBoundary`). The manager installs, upgrades and removes routers from them by API calls (no Terraform or
CloudFormation); `lambda/test/blueprint.test.mjs` keeps the blueprint's IAM actions equal to this module's. Since 0.23.0
the blueprint also describes the **forwarder** of event-driven discovery refresh (one role per account,
`dmtr-<env>-forwarder`, and one rule per region, `dmtr-<env>-discovery`): the load balancer changes discovery reads
(`install/forward-pattern.json`, never target registrations nor Dormeto's own calls, `${commandRole}` included), sent
to the manager's bus.
`terraform/dev-paris` is a customer-style application in eu-west-3 used to test that path (about 18 USD a month).

The `dev` environment has four workloads: `demo` (one EC2 instance, `https://dev.dormeto.com/`), `demo-asg` (an Auto
Scaling group, `https://asg.dev.dormeto.com/`), `demo-ecs` (an ECS Fargate service in browser wake mode, `https://ecs.dev.dormeto.com/`) and
`demo-rds` (an ECS Fargate service with a PostgreSQL instance, `https://rds.dev.dormeto.com/`).

Design: `docs/specs/2026-10-03-mvp-alb-ec2-design.md` in the Dormeto/vision repository (private).

## Layout

| Path | Content |
|---|---|
| `docs/scenarios` | The supported scenarios: diagrams, services, wake times, behavior, limits |
| `lambda/src` | Lambda code (Node.js 24, no bundled dependency): the entry points and the AWS clients (`aws/`) |
| `lambda/src/lib` | Both routers' library: the AWS router's logic, and what the Google Cloud router imports from it (schedules, settings levels, pauses, the check's loop, the manager's actions, waiting page, waker, rows, events, failures). No cloud SDK: each cloud passes its own store and calls. The Lambda zip and the Cloud Run image both hold it |
| `lambda/test` | Unit tests (`node --test`) |
| `gcp/src`, `gcp/test` | The Google Cloud router's two Cloud Run roles (waker, controller) on that library, and their unit tests |
| `terraform/modules/router` | DynamoDB table, Lambdas, IAM, idle check schedule |
| `terraform/modules/workload` | Waker target group and workload configuration; a standalone workload's configuration from `resource_arn` |
| `terraform/dev` | `dev` environment: demo VPC, ALB, EC2 on `dev.dormeto.com`, router wiring |
| `scripts/e2e.sh` | End-to-end acceptance against `dev` |
| `kubernetes/dormeto-router.yaml` | The rights of the group `dormeto:router` in an EKS cluster (ClusterRole, binding, admission policy) |
| `terraform/modules/eks-access` | The router roles' access entries, `DmtDiscoveryRole`'s view policy, the manifest |
| `terraform/dev-eks` | `dev-eks`: an EKS cluster written as a customer would, with six demo workloads (about 155 USD a month while it exists) |
| `lambda/test-k8s`, `scripts/kind-*.sh` | Kubernetes integration tests in kind (podman by default) |
| `terraform/gcp-dev` | `gcp-dev`: Google Cloud demo VMs behind a global and a regional external Application Load Balancer in `dormeto-dev2`, no IAM (about 80 USD a month while it exists) |
| `gcp/tools/measure.mjs` | G0's measures on `gcp-dev`: URL map switch (plain or weighted), VM and managed group wake, `request_count` delay, the health of a backend service out of service |
| `gcp/Containerfile`, `scripts/gcp-image.sh` | The Google Cloud router's container image (Node 24, distroless) and its build script |

## Usage

Requirements: Node.js ≥ 24, Terraform 1.16.5 (tfenv reads `.terraform-version`), AWS CLI v2, profile
`kloudy-dormeto-prd`.

```bash
npm test                                   # unit tests
npm run test:k8s                           # Kubernetes integration tests in kind on podman (KIND_EXPERIMENTAL_PROVIDER=docker for Docker; scripts/kind-down.sh after)
export AWS_PROFILE=kloudy-dormeto-prd
terraform -chdir=terraform/dev init
terraform -chdir=terraform/dev apply
./scripts/e2e.sh                           # end-to-end acceptance (about 10 minutes)
# If `terraform` is not 1.16.5 (for example a mise shim), use: TERRAFORM='tfenv exec' ./scripts/e2e.sh
terraform -chdir=terraform/dev destroy     # the ALB costs about 18 USD per month
```

Operations:

```bash
# Force a nap, run the idle check, read the runtime state
aws lambda invoke --cli-read-timeout 900 --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"nap","workloadId":"demo"}' /dev/stdout
aws lambda invoke --cli-read-timeout 900 --function-name dmt-dev-controller --cli-binary-format raw-in-base64-out --payload '{"action":"check"}' /dev/stdout
aws dynamodb get-item --table-name dmt-dev-router --key '{"pk":{"S":"WL#demo"},"sk":{"S":"RUN"}}'
```

## Google Cloud

Since 0.34.0 the router also runs on Google Cloud: `gcp/src` holds the two Cloud Run roles, one container image,
`DMT_ROLE` (`waker` or `controller`) picks the role. `dormeto gcp routers install` (the CLI) creates the services, from Dormeto's public image by
default (router 0.40.0 and CLI 0.14.0 or later) or from your own with `--image`. Its scenarios, each with its limits:

- [Compute Engine VMs](docs/scenarios/google-cloud-compute-engine.md): instance groups behind a global external
  Application Load Balancer since 0.34.0; zonal network endpoint groups, the regional and classic load balancers (the
  router swaps their URL map's references at each nap and wake), schedules and pauses, and IP lists from 0.37.0.
- [Cloud SQL databases](docs/scenarios/google-cloud-sql.md): instances named at the onboarding, stopped after the
  application and started before it, from 0.37.0.
- [Kubernetes on GKE](docs/scenarios/google-kubernetes-engine.md): a Deployment or StatefulSet behind standalone network
  endpoint groups, scaled to 0 and back, from 0.37.0.
- [Standalone workloads](docs/scenarios/standalone.md): a Compute Engine VM, a managed instance group or a Cloud SQL
  instance that no load balancer serves, napped on its Cloud Monitoring signals, a schedule or a person (router
  0.42.0).
- [The router and the manager](docs/scenarios/google-cloud-manager.md): the journal, the check summary and `POST
  /v1/actions`, through which the Dormeto manager reads and acts on a Google Cloud router, from 0.40.0.

Router 0.37.0 adds zonal network endpoint groups, the regional and classic load balancers, schedules, pauses, IP lists
(`dormeto gcp routers install --ip-list`), Cloud SQL companions and GKE pods, the last two with the access that
`dormeto gcp routers install --with cloud-sql,gke` adds (their APIs, the roles `dormetoRouterDatabasesRead`,
`dormetoRouterDatabases` and `dormetoRouterKubernetes`, and a Kubernetes Role per GKE workload, which the CLI applies).
They were accepted on 2026-11-04 in `dormeto-dev` with CLI 0.11.0: each page says what was accepted and measured.

Router 0.40.0 gives the Google Cloud router AWS's settings by level, the wake mode and the no-wake and wake rules, the branded waiting page, a
capacity retry with fallback machine types, and the internal Application Load Balancers: the [Compute Engine
page](docs/scenarios/google-cloud-compute-engine.md) says what each does, what Google Cloud fixes and why, and
[Kubernetes on GKE](docs/scenarios/google-kubernetes-engine.md) says which load balancers GKE owns and are refused.

Router 0.40.0 fixes the limits of 0.37.0 on Google Cloud, and each is on the
[Compute Engine page](docs/scenarios/google-cloud-compute-engine.md): a running wake or nap beats every minute, and one
that stops is sent again or called stuck within minutes; the naps of one URL map share its updates, and a busy map gives
a nap up instead of failing it; at most 20 naps are in flight per router; an idle nap reads the traffic again before it
stops anything; a nap checks an unmanaged group's VMs and the backend service's backends; and a classic load balancer on
the Standard tier is found, and Google accepts it for the swap (measured). With `--request-logs` the idle check reads
the load balancer's request logs and ignores what the waker ignores: the logs decide alone, as Monitoring's count is
sampled, but an empty log leaves the count to decide. GKE refuses a KEDA `minReplicaCount: 0`. The fixes' acceptance passed on 2026-11-08 in
`dormeto-dev`, with the image 0.38.0-dev.2 and the CLI built from `main`.

From router 0.45.0. A router installed `--with upgrades` (the role `dormetoRouterUpgrade` on its own two
Cloud Run services) upgrades itself to a newer release of Dormeto's image when the manager asks, between two releases
whose install is the same: [the manager page](docs/scenarios/google-cloud-manager.md#upgrades-from-the-manager).

```bash
# Build (podman, linux/amd64) dormeto-router:<version> from gcp/Containerfile; <version> is x.y.z, or a pre-release:
# x.y.z-dev.<n> for a dev image, x.y.z-rc.<n> for a release candidate (a release's own tag is immutable once pushed)
./scripts/gcp-image.sh 0.45.0
# Run the controller's health locally: GET /v1/health -> {"version","project","region"}
podman run --rm -p 8080:8080 -e DMT_ROLE=controller -e DMT_PROJECT=p -e DMT_REGION=europe-west1 -e DMT_DATABASE=d -e DMT_QUEUE=q dormeto-router:0.45.0
# Build and push europe-west1-docker.pkg.dev/dormeto-dev2/dormeto/router:<version> (repository `dormeto`; the named gcloud
# configuration's own access; no default configuration, no default project; --repository can be repeated, and each
# pushed image's digest is printed)
./scripts/gcp-image.sh 0.45.0 --push --configuration dormeto-dev2 --repository europe-west1-docker.pkg.dev/dormeto-dev2/dormeto
```

Dormeto publishes the image, public, at `<europe|us|asia>-docker.pkg.dev/dormeto-releases/router/router:<version>` from
router 0.40.0 (`terraform/gcp-releases` creates the three repositories), and `dormeto gcp routers install` uses it by default
from CLI 0.14.0. The old names `dormeto gcp install`, `dormeto gcp uninstall` and `dormeto gcp status` of CLI 0.11.0 are
gone from CLI 0.14.0: unknown commands, with no alias and no notice.
Building your own is for `--image`, for example inside a VPC Service Controls perimeter, which keeps the public
repository out. An image in another project needs Artifact Registry Reader for the project's Cloud Run service agent,
which the customer gives.

The dev repository `dormeto` is created once, by hand, in `dormeto-dev2`. Creating it grants nothing of ours, but it can
create Artifact Registry's service agent and its binding: Google's own, the CLI shows it at its next run. Cloud Run's
service agent reads the project's repositories, so the same project needs no grant:

```bash
gcloud artifacts repositories create dormeto --repository-format=docker --location=europe-west1 --configuration=dormeto-dev2
```

The image carries `package.json`, `lambda/src/lib` and `gcp/src` only, on `gcr.io/distroless/nodejs24-debian12` (Node
24.2 or later: `server.mjs` uses `import.meta.main`). `gcp/access.json` is the manifest of the access the router needs.
`terraform/gcp-dev` is the demo VMs and load balancers of the acceptance, with no IAM; its classic load balancer, zonal
NEG, Cloud SQL instance and GKE cluster are behind variables that default to off (`enable_classic`, `enable_neg`,
`enable_sql`, `enable_gke`, plus `enable_classic_standard` and `enable_ten` with `ten_map` for the measures, and `enable_internal` for the
internal load balancers).

## Version

`package.json` holds the router version. Terraform exposes it to both Lambdas as `DMT_VERSION`, with `DMT_BUILD` (first
12 hex characters of the Lambda zip SHA-256, identifying the exact deployed code). The admin dashboard and `status.json`
show them, and `dormeto-e2e` records them in its reports.

## Admin dashboard (feature flag)

With `admin_dashboard_enabled = true` (default in `dev`), the waker Lambda also serves a lightweight dashboard behind a
secret URL: state, time before nap, underlying resources (route, instance, target health), force nap and force awake.

```bash
terraform -chdir=terraform/dev output -raw admin_url          # open it in a browser
curl -sS "$(terraform -chdir=terraform/dev output -raw admin_url)status.json"
terraform -chdir=terraform/dev apply -replace='random_password.admin[0]'   # rotate the secret
```

The secret is also stored as the SSM SecureString `/dmt-<env>/admin-secret`, named in the workload configuration, so
that operators and `dormeto-e2e` can retrieve it with AWS credentials. The secret URL is the only protection: never share it. Disable the flag with `-var admin_dashboard_enabled=false`.
