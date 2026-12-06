// The router's state on Google Cloud: the DynamoDB store's methods over Firestore's REST API (Native mode, one database
// per router). One document per workload and kind: `workloads/<id>` (the configuration), `runs/<id>` (the state
// machine), `schedules/<id>`, `pauses/<id>` (a workload's pause, or `<id>#<exclusionId>`: a manager's exclusion's), `router/pause` (the router's), `stats/<id>-<day>` (the day's counters, committed in
// batches, kept 35 days), `router/sweep` (the day of the last sweep of the old counters), `router/settings` (the router level of the settings:
// hibernate, joinMinutes, defaults, by, at), `router/check` (the last check's summary, and where the next check starts), `router/manager` (the organization's settings,
// pushed by the manager, as one JSON string, and where the router reports), `router/report` (where its reports stand, report.mjs), `router/page` (the router's waiting page) and, per workload, `pages/<id>` (its
// waiting page) and `favicons/<id>` (the favicon read while it was awake); `events/<stateAt, 13 digits>-<id>-<to>` (the journal: a
// state change, committed with the run's, kept 7 days); and the IP lists:
// `lists/<name>` (the meta) and `listParts/<name>-<version>-<index>` (the packed parts, 350 kB at most). A transition reads the run, checks its condition, and commits
// with the document's `updateTime` as precondition: the conditional write of DynamoDB.
import { STATES, matches, addStats, emptyStats, utcDay, DAY_MS } from '../../lambda/src/lib/state.mjs';
import { beats, resendClaim } from './heartbeat.mjs';
import { eventOf } from './rows.mjs';

const BASE = 'https://firestore.googleapis.com/v1';
// Reads again after a lost precondition (another writer changed the run between the read and the commit).
const ATTEMPTS = 5;
const LIST_PAGE = 300;
// Parts weigh up to 350 kB: few per page and per batchGet (a response stays far below a hundred MB).
const PART_PAGE = 10;
const DELETE_BATCH = 100;
// The counters are added up in memory and committed at most this often per document (a flood of probes would contend on it).
const STATS_FLUSH_MS = 10_000;
const STATS_DAY = /^stats\/(.+)-(\d{4}-\d{2}-\d{2})$/;
// Between two attempts: a random delay up to BACKOFF_MS times the attempt, so contending writers drift apart.
const BACKOFF_MS = 40;

export function toValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (value instanceof Uint8Array) return { bytesValue: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toValue) } };
  if (typeof value === 'object') return { mapValue: { fields: toFields(value) } };
  throw new TypeError(`unsupported value type: ${typeof value}`);
}

export function fromValue(value) {
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(fromValue);
  if ('mapValue' in value) return fromFields(value.mapValue.fields);
  if ('bytesValue' in value) return Buffer.from(value.bytesValue, 'base64');
  if ('timestampValue' in value) return value.timestampValue;
  throw new TypeError(`unsupported Firestore value: ${Object.keys(value).join(', ')}`);
}

export function toFields(object) {
  return Object.fromEntries(Object.entries(object).map(([name, value]) => [name, toValue(value)]));
}

export function fromFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, fromValue(value)]));
}

// A field path in an update mask or a transform: names with other characters than letters, digits and `_` (the
// counters `ignored:bot`) are quoted with backticks.
const fieldPath = (name) => (/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) ? name : `\`${name.replace(/[\\`]/g, '\\$&')}\``);

// Firestore documents read and written (roles/datastore.user, on the router's database).
const READ = ['datastore.entities.get', 'datastore.entities.list'];
const WRITE = ['datastore.entities.create', 'datastore.entities.update', 'datastore.entities.delete'];
export const CALLS = {
  read: READ,
  write: WRITE,
};

// The waiting page's fields, as AWS's item holds them: each its own string.
const PAGE_FIELDS = ['mode', 'icon', 'title', 'description', 'html'];
// A waiting page's document, by level as AWS's pageKey: 'router', or { workloadId } (so no workload ID can be the router's).
const pagePath = (level) => {
  if (level === 'router') return 'router/page';
  if (typeof level?.workloadId === 'string' && level.workloadId) return `pages/${level.workloadId}`;
  throw new TypeError(`unknown waiting page level: ${JSON.stringify(level)}`);
};

// The same value, whatever the order of its maps' fields: Firestore gives a map's fields in no fixed order, so two reads of one
// document differ as JSON texts (seen live on router/upgrade, 2026-12-06).
const canonical = (value) => JSON.stringify(value, (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const same = (a, b) => canonical(a ?? null) === canonical(b ?? null);
const lostPrecondition = (err) => err?.status === 'FAILED_PRECONDITION' || err?.status === 'ABORTED';
const isStatus = (status) => (err) => err?.status === status;

export function createFirestoreStore({ google, project, database, region = database?.replace(/^dmtr-/, ''), now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = null, after = (ms, fn) => setTimeout(fn, ms).unref(), cancel = clearTimeout }) {
  const root = `projects/${project}/databases/${database}/documents`;
  const url = (path) => `${BASE}/${root}/${path}`;
  const commit = (writes) => google.request('POST', `${BASE}/${root}:commit`, { writes });
  const named = (path) => `${root}/${path}`;
  const router = { name: `dmtr-${region}`, region, project };
  const partId = (name, version, index) => `listParts/${encodeURIComponent(name)}-${version}-${String(index).padStart(4, '0')}`;

  // Every document of a collection, as { name (the path below the root), fields }; `mask` limits the fields.
  async function listAll(collection, { pageSize = LIST_PAGE, mask = [] } = {}) {
    const documents = [];
    let pageToken;
    do {
      const query = new URLSearchParams({ pageSize: String(pageSize), ...(pageToken ? { pageToken } : {}) });
      for (const field of mask) query.append('mask.fieldPaths', field);
      const page = await google.request('GET', `${url(collection)}?${query}`);
      for (const doc of page.documents ?? []) documents.push({ name: doc.name.slice(root.length + 1), fields: fromFields(doc.fields) });
      pageToken = page.nextPageToken;
    } while (pageToken);
    return documents;
  }

  async function deleteDocuments(paths) {
    for (let i = 0; i < paths.length; i += DELETE_BATCH) await commit(paths.slice(i, i + DELETE_BATCH).map((path) => ({ delete: named(path) })));
  }

  // The counts not yet committed, per document (`<id>-<day>`): { workloadId, counters (name → n), timer }.
  const pendingStats = new Map();

  // Commits one document's counts with `increment: n`. A commit that fails keeps its counts for the next one (added back to
  // what came meanwhile), logged; it never throws.
  async function flushStatsDoc(docId) {
    const entry = pendingStats.get(docId);
    if (!entry) return;
    pendingStats.delete(docId);
    cancel(entry.timer);
    try {
      await commit([{
        update: { name: named(`stats/${docId}`) },
        updateMask: { fieldPaths: [] },
        updateTransforms: [...entry.counters].map(([counter, n]) => ({ fieldPath: fieldPath(counter), increment: { integerValue: String(n) } })),
      }]);
    } catch (err) {
      log?.warn('StatsWriteFailed', { workloadId: entry.workloadId, counters: Object.fromEntries(entry.counters), error: err.message });
      const next = pendingStats.get(docId) ?? { workloadId: entry.workloadId, counters: new Map(), timer: null };
      for (const [counter, n] of entry.counters) next.counters.set(counter, (next.counters.get(counter) ?? 0) + n);
      next.timer ??= after(STATS_FLUSH_MS, () => flushStatsDoc(docId));
      pendingStats.set(docId, next);
    }
  }

  const pauseOf = (workloadId, doc) => ({ workloadId, ...doc.value.pause });
  const ROUTER_PAUSE = 'router/pause';
  const INSTALL_RECORD = 'install/record';
  const ROUTER_UPGRADE = 'router/upgrade';
  // A workload's pauses are `pauses/<id>` (the operator's) and `pauses/<id>#<exclusionId>` (an exclusion's; an id never holds `#`).
  const pausePath = (workloadId, exclusionId) => `pauses/${workloadId}${exclusionId ? `#${exclusionId}` : ''}`;
  // The same document in a URL: its id's characters encoded (a `#` would be taken for the fragment).
  const pauseUrlPath = (workloadId, exclusionId) => `pauses/${encodeURIComponent(`${workloadId}${exclusionId ? `#${exclusionId}` : ''}`)}`;
  const pauseDocOf = (doc) => {
    const [workloadId] = doc.name.slice('pauses/'.length).split('#');
    return { workloadId, ...doc.fields.pause };
  };

  // Deletes a pause's document, with its time as precondition; false when `at` is given and differs, or when there is none.
  async function removeDoc(path, at, readPath = path) {
    for (let attempt = 1; ; attempt += 1) {
      const doc = await read(readPath);
      if (!doc || (at !== undefined && doc.value.at !== at)) return false;
      try {
        await commit([{ delete: named(path), currentDocument: { updateTime: doc.updateTime } }]);
        return true;
      } catch (err) {
        if (!lostPrecondition(err) || attempt >= ATTEMPTS) throw err;
      }
    }
  }

  // The document, or null: { fields (as objects), updateTime }.
  async function read(path) {
    try {
      const doc = await google.request('GET', url(path));
      return { value: fromFields(doc.fields), updateTime: doc.updateTime };
    } catch (err) {
      if (err?.status === 'NOT_FOUND' || err?.code === 404) return null;
      throw err;
    }
  }

  // Read-decide-commit on a run, under the `updateTime` precondition. `decide(run)` returns { set, remove } or null (no
  // write), and `event: { id, detail }` for a document of the journal committed with the run; the answer is the new run, or null when
  // there is no run or nothing to do.
  async function modifyRun(workloadId, decide) {
    const path = `runs/${workloadId}`;
    for (let attempt = 1; ; attempt += 1) {
      const doc = await read(path);
      if (!doc) return null;
      const change = await decide(doc.value);
      if (!change) return null;
      const next = { ...doc.value, ...change.set };
      for (const name of change.remove ?? []) delete next[name];
      const names = [...Object.keys(change.set), ...(change.remove ?? [])];
      try {
        await commit([{
          update: { name: named(path), fields: toFields(change.set) },
          updateMask: { fieldPaths: names.map(fieldPath) },
          currentDocument: { updateTime: doc.updateTime },
        }, ...(change.event ? [{ update: { name: named(`events/${change.event.id}`), fields: toFields(change.event.detail) } }] : [])]);
        return next;
      } catch (err) {
        if (!lostPrecondition(err) || attempt >= ATTEMPTS) throw err;
        await sleep(Math.random() * BACKOFF_MS * attempt);
      }
    }
  }

  return {
    async getConfig(workloadId) {
      return (await read(`workloads/${workloadId}`))?.value.config ?? null;
    },

    async listConfigs() {
      return (await listAll('workloads')).map((doc) => doc.fields.config);
    },

    // The configurations and the schedules (id → schedule), as the DynamoDB store's one pass.
    async listWorkloads() {
      const configs = await this.listConfigs();
      const schedules = new Map((await listAll('schedules')).map((doc) => [doc.name.slice('schedules/'.length), doc.fields.schedule]));
      return { configs, schedules };
    },

    // The workload's schedule, beside its configuration: `{...schedule, by, at}`.
    async getSchedule(workloadId) {
      return (await read(`schedules/${workloadId}`))?.value.schedule ?? null;
    },

    async putSchedule(workloadId, schedule) {
      await commit([{ update: { name: named(`schedules/${workloadId}`), fields: toFields({ schedule }) } }]);
    },

    // Replace the schedule as read (`from`) by `next`, or remove it when `next` is null: false when it changed since (a save kept).
    async replaceSchedule(workloadId, from, next) {
      const path = `schedules/${workloadId}`;
      const doc = await read(path);
      if (!doc || !same(doc.value.schedule, from)) return false;
      const precondition = { currentDocument: { updateTime: doc.updateTime } };
      try {
        await commit([next ? { update: { name: named(path), fields: toFields({ schedule: next }) }, ...precondition } : { delete: named(path), ...precondition }]);
      } catch (err) {
        if (lostPrecondition(err)) return false;
        throw err;
      }
      return true;
    },

    // True when there was one.
    async deleteSchedule(workloadId) {
      if (!(await read(`schedules/${workloadId}`))) return false;
      await commit([{ delete: named(`schedules/${workloadId}`) }]);
      return true;
    },

    // A workload's pauses (its operator's, and an exclusion's each) and the router's (`router/pause`, workloadId null): [{ workloadId, exclusionId?, by, at, reason, until?,
    // keepAsleep }], expired ones included (the controller filters them).
    async getPauses(workloadId) {
      if (!workloadId) {
        const doc = await read(ROUTER_PAUSE);
        return doc ? [pauseOf(null, doc)] : [];
      }
      return (await listAll('pauses')).map(pauseDocOf).filter((p) => p.workloadId === workloadId);
    },

    // Every pause, the router's first when there is one.
    async listPauses() {
      const router = await read(ROUTER_PAUSE);
      return [
        ...(router ? [pauseOf(null, router)] : []),
        ...(await listAll('pauses')).map(pauseDocOf),
      ];
    },

    // The install record the CLI writes (dormeto gcp routers install): the document install/record, its one field `data` the
    // record as JSON; null before any install. putInstall changes the keys given and keeps the others, unless the
    // record changed meanwhile (the CLI's run wins: the write is refused by its precondition).
    async getInstall() {
      const doc = await read(INSTALL_RECORD);
      return doc?.value.data ? JSON.parse(doc.value.data) : null;
    },
    async putInstall(patch) {
      const doc = await read(INSTALL_RECORD);
      if (!doc?.value.data) throw new Error('no install record: dormeto gcp routers install writes it');
      const data = JSON.stringify({ ...JSON.parse(doc.value.data), ...patch });
      await commit([{ update: { name: named(INSTALL_RECORD), fields: toFields({ data }) }, currentDocument: { updateTime: doc.updateTime } }]);
    },
    // The router's last upgrade of itself (upgrade.mjs), or null.
    async getUpgrade() {
      return (await read(ROUTER_UPGRADE))?.value.upgrade ?? null;
    },
    // Written only when the stored upgrade is still `from` (null: none), so that two requests, or two works, do not
    // overwrite each other: false when it changed meanwhile.
    async putUpgrade(upgrade, from) {
      const doc = await read(ROUTER_UPGRADE);
      if (!same(doc?.value.upgrade, from)) return false;
      try {
        await commit([{ update: { name: named(ROUTER_UPGRADE), fields: toFields({ upgrade }) }, currentDocument: doc ? { updateTime: doc.updateTime } : { exists: false } }]);
        return true;
      } catch (err) {
        if (lostPrecondition(err) || err?.status === 'ALREADY_EXISTS') return false;
        throw err;
      }
    },

    // The router-wide pause, as stored: { by, at, reason, until?, keepAsleep }, or null.
    async getRouterPause() {
      return (await read(ROUTER_PAUSE))?.value.pause ?? null;
    },
    async putRouterPause(pause) {
      await commit([{ update: { name: named(ROUTER_PAUSE), fields: toFields({ pause, at: pause.at }) } }]);
    },
    // false when `at` is given and the pause changed meanwhile (a newer pause is kept), or when there was none.
    async deleteRouterPause({ at } = {}) {
      return removeDoc(ROUTER_PAUSE, at);
    },

    // A workload's pause is written by its id, an exclusion's (`pause.exclusionId`) beside it; null is the router's.
    async addPause(workloadId, pause) {
      if (!workloadId) return this.putRouterPause(pause);
      await commit([{ update: { name: named(pausePath(workloadId, pause.exclusionId)), fields: toFields({ pause, at: pause.at }) } }]);
    },

    // false when `at` is given and the pause changed meanwhile (a newer pause is kept), or when there was none.
    // `exclusionId` names an exclusion's pause; without, the operator's (or the router's).
    async removePauses(workloadId, { at, exclusionId } = {}) {
      return workloadId ? removeDoc(pausePath(workloadId, exclusionId), at, pauseUrlPath(workloadId, exclusionId)) : removeDoc(ROUTER_PAUSE, at);
    },

    async getRun(workloadId) {
      return (await read(`runs/${workloadId}`))?.value ?? null;
    },

    // A change of state commits its event with the run (`events/…`), so that none is missed whoever transitions it. `cause` (what started
    // a wake or a nap), `by` (who asked it) and `event` (the wake id and its duration, the failure, the VMs suspended, a nap's priced items) go in
    // the event only, never on the run.
    transition(workloadId, { cond, set = {}, remove = [], increment = [], cause, by, event }) {
      let tags;
      return modifyRun(workloadId, async (run) => {
        if (!matches(run, cond)) return null;
        const counted = Object.fromEntries(increment.map((name) => [name, (run[name] ?? 0) + 1]));
        // A state change dates the run (`maintenanceDue` reads it); a caller that dates it itself is kept.
        const dated = set.state !== undefined && set.state !== run.state && !('stateAt' in set) ? { stateAt: now() } : {};
        const changed = { ...set, ...dated, ...counted, version: (run.version ?? 0) + 1, updatedAt: now() };
        if (set.state === undefined || set.state === run.state) return { set: changed, remove };
        // The workload's tags go in the event: those the caller has (the waker read the configuration), else read; a configuration that
        // cannot be read sends none.
        tags ??= event?.tags ?? (await this.getConfig(workloadId).catch((err) => {
          log?.warn('EventTagsUnreadable', { workloadId, error: err.message });
          return null;
        }))?.tags ?? {};
        const detail = eventOf({
          workloadId, from: run.state, to: set.state, stateAt: changed.stateAt, cause, tags, router,
          event: { ...(set.wakeId ? { wakeId: set.wakeId } : {}), ...(by ? { by } : {}), ...event },
        });
        return { set: changed, remove, event: { id: `${String(changed.stateAt).padStart(13, '0')}-${workloadId}-${set.state}`, detail } };
      });
    },

    // The journal after the event `after` (null: from the oldest kept), oldest first, `limit` at most: `{ events: [{ id, …detail }], next }`,
    // `next` the last id of a full page (there may be more), else null.
    async listEvents({ after = null, limit }) {
      const answers = await google.request('POST', `${BASE}/${root}:runQuery`, {
        structuredQuery: {
          from: [{ collectionId: 'events' }],
          ...(after ? { where: { fieldFilter: { field: { fieldPath: '__name__' }, op: 'GREATER_THAN', value: { referenceValue: named(`events/${after}`) } } } } : {}),
          orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
          limit,
        },
      });
      const events = answers.filter((a) => a.document).map(({ document }) => ({ id: document.name.slice(`${root}/events/`.length), ...fromFields(document.fields) }));
      return { events, next: events.length === limit ? events.at(-1).id : null };
    },

    // Deletes the events of changes before `beforeMs`, in batches; the count deleted.
    async sweepEvents(beforeMs) {
      const cut = String(beforeMs).padStart(13, '0');
      const old = (await listAll('events', { mask: ['workloadId'] })).filter((doc) => doc.name.slice('events/'.length) < cut);
      await deleteDocuments(old.map((doc) => doc.name));
      return old.length;
    },

    // Daily counter (`ignored:<reason>`, `deferred:<reason>`, `wake:<trigger>`) in `stats/<id>-<day>`. Added up in memory and
    // committed within 10 s per document, as a field transform (concurrent routers add up without a precondition): it
    // resolves at once, nothing waits for Firestore on the request path. `flushStats` commits what is left.
    async count(workloadId, counter) {
      const docId = `${workloadId}-${utcDay(now())}`;
      const entry = pendingStats.get(docId) ?? { workloadId, counters: new Map(), timer: null };
      entry.counters.set(counter, (entry.counters.get(counter) ?? 0) + 1);
      entry.timer ??= after(STATS_FLUSH_MS, () => flushStatsDoc(docId));
      pendingStats.set(docId, entry);
    },

    // Commits every buffered count (the process is stopping: SIGTERM). Resolves when done; a commit that fails is logged.
    async flushStats() {
      await Promise.all([...pendingStats.keys()].map(flushStatsDoc));
    },

    // Deletes the counters of days before `before`'s day (`stats/<id>-<day>`), in batches; the count deleted.
    async sweepStats(before) {
      const limit = utcDay(before);
      const old = (await listAll('stats')).filter((doc) => (STATS_DAY.exec(doc.name)?.[2] ?? limit) < limit);
      await deleteDocuments(old.map((doc) => doc.name));
      return old.length;
    },

    // The daily sweep, once a UTC day whoever asks (the check of any controller instance): true for the call that wrote
    // today's date in `router/sweep`, which sweeps.
    async claimSweep() {
      const day = utcDay(now());
      const doc = await read('router/sweep');
      if (doc && doc.value.day >= day) return false;
      try {
        await commit([{
          update: { name: named('router/sweep'), fields: toFields({ day }) },
          currentDocument: doc ? { updateTime: doc.updateTime } : { exists: false },
        }]);
        return true;
      } catch (err) {
        if (lostPrecondition(err) || isStatus('ALREADY_EXISTS')(err)) return false;
        throw err;
      }
    },

    // A workload's counters, buffered or committed (an offboarding).
    async deleteStats(workloadId) {
      for (const [docId, entry] of pendingStats) {
        if (entry.workloadId !== workloadId) continue;
        cancel(entry.timer);
        pendingStats.delete(docId);
      }
      const own = new RegExp(`^stats/${workloadId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{4}-\\d{2}-\\d{2}$`);
      await deleteDocuments((await listAll('stats')).filter((doc) => own.test(doc.name)).map((doc) => doc.name));
    },

    // Today and the last `days` days (today included), added up.
    async getStats(workloadId, days) {
      const t = now();
      const since = utcDay(t - (days - 1) * DAY_MS);
      const today = utcDay(t);
      const names = Array.from({ length: days }, (_, i) => `${workloadId}-${utcDay(t - i * DAY_MS)}`);
      const answers = await google.request('POST', `${BASE}/${root}:batchGet`, { documents: names.map((name) => named(`stats/${name}`)) });
      const total = emptyStats();
      const todayStats = emptyStats();
      for (const { found } of answers) {
        if (!found) continue;
        // addStats reads DynamoDB's { N: } attributes.
        const item = Object.fromEntries(Object.entries(fromFields(found.fields)).map(([name, n]) => [name, { N: String(n) }]));
        addStats(total, item);
        if (found.name.endsWith(`/stats/${workloadId}-${today}`)) addStats(todayStats, item);
      }
      return { days, since, today: todayStats, total };
    },

    // Onboarding: the configuration document, and the initial run. With mustExist (a rename), false when the workload
    // is gone: never written back after an offboarding.
    async putConfig(workloadId, config, { mustExist = false } = {}) {
      try {
        await commit([{
          update: { name: named(`workloads/${workloadId}`), fields: toFields({ config }) },
          ...(mustExist ? { currentDocument: { exists: true } } : {}),
        }]);
        return true;
      } catch (err) {
        if (mustExist && isStatus('NOT_FOUND')(err)) return false;
        throw err;
      }
    },

    // false when a run exists already (the controller owns it).
    async initRun(workloadId, at) {
      try {
        await commit([{
          update: { name: named(`runs/${workloadId}`), fields: toFields({ state: STATES.AWAKE, version: 0, awakeSince: at, holders: 0, wakeCount: 0 }) },
          currentDocument: { exists: false },
        }]);
        return true;
      } catch (err) {
        if (isStatus('ALREADY_EXISTS')(err)) return false;
        throw err;
      }
    },

    // Offboarding: configuration, run, schedule, every pause (the operator's and the exclusions') and the daily counters, as AWS's offboarding.
    async deleteWorkload(workloadId) {
      const exclusions = (await listAll('pauses', { mask: ['at'] })).filter((doc) => doc.name.startsWith(`pauses/${workloadId}#`));
      await commit([
        ...['workloads', 'runs', 'schedules', 'pauses', 'pages', 'favicons'].map((kind) => ({ delete: named(`${kind}/${workloadId}`) })),
        ...exclusions.map((doc) => ({ delete: named(doc.name) })),
      ]);
      await this.deleteStats(workloadId);
    },

    // The waiting page of a level: its own document, never a field of the configuration. { page, by, at }: by and at are
    // null for a document with none; a document with no mode is page null. `eventual` is AWS's cache hint: Firestore reads are
    // always strong.
    async getWaitingPage(level, { eventual = false } = {}) {
      const doc = await read(pagePath(level));
      if (!doc) return null;
      const page = typeof doc.value.mode === 'string' ? { mode: doc.value.mode } : null;
      if (page) for (const field of PAGE_FIELDS.slice(1)) if (typeof doc.value[field] === 'string') page[field] = doc.value[field];
      return { page, by: doc.value.by || null, at: typeof doc.value.at === 'number' ? doc.value.at : null };
    },
    // The whole document at each write: the fields the page lacks are gone.
    async putWaitingPage(level, page, { by, at }) {
      const fields = Object.fromEntries(PAGE_FIELDS.filter((field) => typeof page[field] === 'string').map((field) => [field, page[field]]));
      await commit([{ update: { name: named(pagePath(level)), fields: toFields({ ...fields, by: String(by ?? ''), at }) } }]);
    },
    // True when there was one. Only Firestore's NOT_FOUND says there was none: a refusal for contention is thrown, never read as
    // "no page".
    async deleteWaitingPage(level) {
      try {
        await commit([{ delete: named(pagePath(level)), currentDocument: { exists: true } }]);
        return true;
      } catch (err) {
        if (isStatus('NOT_FOUND')(err)) return false;
        throw err;
      }
    },

    // The application's favicon, read while it was awake: { icon, fetchedAt, error }, icon a data URI or null.
    async getFavicon(workloadId, { eventual = false } = {}) {
      return (await read(`favicons/${workloadId}`))?.value ?? null;
    },
    async putFavicon(workloadId, favicon) {
      await commit([{ update: { name: named(`favicons/${workloadId}`), fields: toFields(favicon) } }]);
    },

    // The router's own settings: router/settings {hibernate?, joinMinutes?, defaults?, by, at}, the whole record at each
    // write; none of the three set: unset, no document.
    async getRouterSettings() {
      const doc = await read('router/settings');
      const { hibernate, joinMinutes, defaults, by, at } = doc?.value ?? {};
      if (hibernate === undefined && joinMinutes === undefined && defaults === undefined) return null;
      return {
        ...(hibernate === undefined ? {} : { hibernate }),
        ...(joinMinutes === undefined ? {} : { joinMinutes }),
        ...(defaults === undefined ? {} : { defaults }),
        by: by ?? null, at: at ?? 0,
      };
    },
    async putRouterSettings({ hibernate, joinMinutes, defaults, by, at }) {
      const name = named('router/settings');
      const record = {
        ...(typeof hibernate === 'boolean' ? { hibernate } : {}),
        ...(typeof joinMinutes === 'number' ? { joinMinutes } : {}),
        ...(defaults && Object.keys(defaults).length ? { defaults } : {}),
      };
      if (!Object.keys(record).length) {
        await commit([{ delete: name }]);
        return;
      }
      await commit([{ update: { name, fields: toFields({ ...record, by: String(by ?? ''), at }) } }]);
    },

    // The last check's summary (router/check), replaced whole at each check: the health the manager reads, the counts by state, and the
    // last check the schedule started. None before the first.
    async getCheck() {
      return (await read('router/check'))?.value ?? null;
    },
    async putCheck(summary) {
      await commit([{ update: { name: named('router/check'), fields: toFields(summary) } }]);
    },
    // Where the next check starts (null: it reached every workload), written alone right after the check's loop, so a summary that
    // is not written keeps it all the same (B1); the summary carries it too.
    async setCheckCursor(cursor) {
      await commit([{ update: { name: named('router/check'), fields: cursor ? toFields({ cursor }) : {} }, updateMask: { fieldPaths: ['cursor'] } }]);
    },

    // The organization's settings as the manager pushed them (router/manager {settingsJson, etag, at}), `settings` parsed from its one
    // JSON string: the reader judges whether it is an object. A document written before, its settings a map (`settings`), reads as it
    // was. None before the manager pushed any.
    async getManagerSettings() {
      const doc = await read('router/manager');
      if (!doc) return null;
      const { settingsJson, settings, etag, at, events } = doc.value;
      // A document of events alone (the manager's organization has no settings.json yet) has no settings: unset.
      const pushed = typeof settingsJson === 'string' ? { settings: JSON.parse(settingsJson) } : 'settings' in doc.value ? { settings } : {};
      return { ...pushed, etag: etag ?? null, at: at ?? 0, ...(events ? { events } : {}) };
    },

    // The manager's push: its whole settings.json, replacing the last, as one JSON string, since Firestore refuses as fields what a
    // settings.json may hold (a reserved name such as a custom type's tag key `__x__`, an array in an array). The only writer is the
    // router's `manager-settings` action. `events`, where the router reports (report.mjs): kept when the push has none, removed by null;
    // a push of events alone (no `settings`) leaves the settings, their ETag and date as they are.
    async putManagerSettings({ settings, etag, at, events }) {
      const withSettings = settings !== undefined;
      const fields = withSettings ? { settingsJson: JSON.stringify(settings), etag: etag ?? null, at, ...(events ? { events } : {}) } : { ...(events ? { events } : {}) };
      await commit([{
        update: { name: named('router/manager'), fields: toFields(fields) },
        updateMask: { fieldPaths: [...(withSettings ? ['settingsJson', 'etag', 'at'] : []), ...(events === undefined ? [] : ['events'])] },
      }]);
    },

    // Where the router's reports to the manager stand (report.mjs): router/report, null before the first.
    async getReport() {
      return (await read('router/report'))?.value ?? null;
    },
    // `change(read)` gives the whole record from the one read (null: none), committed on that read's precondition, read and asked
    // again when another writer (the waker, another instance) came between.
    async updateReport(change) {
      for (let attempt = 1; ; attempt += 1) {
        const doc = await read('router/report');
        const next = await change(doc?.value ?? null);
        try {
          await commit([{
            update: { name: named('router/report'), fields: toFields(next) },
            currentDocument: doc ? { updateTime: doc.updateTime } : { exists: false },
          }]);
          return next;
        } catch (err) {
          if (!(lostPrecondition(err) || isStatus('ALREADY_EXISTS')(err)) || attempt >= ATTEMPTS) throw err;
          await sleep(Math.random() * BACKOFF_MS * attempt);
        }
      }
    },

    // The kinds of a workload's backends, written apart from the transitions (no version change).
    async setBackendKinds(workloadId, kinds) {
      return (await modifyRun(workloadId, () => ({ set: { backendKinds: kinds } }))) !== null;
    },

    // What a nap suspended or stopped; only a wake that reaches AWAKE removes it. On an existing run only.
    async setHibernated(workloadId, { ids, at }) {
      return (await modifyRun(workloadId, () => ({ set: { hibernated: JSON.stringify({ ids, at }) } }))) !== null;
    },

    // What the idle check read (controller-core.mjs), written apart from the transitions when it changes. On an existing run only.
    async setIdleReads(workloadId, reads) {
      return (await modifyRun(workloadId, (run) => (run.idleReads === reads ? null : { set: { idleReads: reads } }))) !== null;
    },

    // The last request the idle check counted (controller-core.mjs, ms), written apart from the transitions when it is later than the
    // one kept. On an existing run only.
    async setLastRequest(workloadId, at) {
      return (await modifyRun(workloadId, (run) => ((run.lastRequestAt ?? 0) >= at ? null : { set: { lastRequestAt: at } }))) !== null;
    },

    async setPendingWake(workloadId) {
      // Only the first request of a nap marks it: one log line and one counted wake per pending wake.
      return (await modifyRun(workloadId, (run) => (run.state === STATES.NAPPING && run.pendingWake !== true ? { set: { pendingWake: true } } : null))) !== null;
    },

    // A running wake's or nap's heartbeat (heartbeat.mjs), `field` its id's (`wakeId`, `napId`): written while the run still holds
    // that id, with no version and no `updatedAt` change (the deadline of a stuck nap reads it). True when written.
    async beat(workloadId, field, id) {
      return (await modifyRun(workloadId, (run) => (beats(run, field, id) ? { set: { beatAt: now() } } : null))) !== null;
    },

    // One resend a minute of a stale wake, twice at most, whoever asks (the check, any waker instance): true for the call that wrote
    // `resentAt` and the wake's count (`resends`), which sends it.
    async claimResend(workloadId, wakeId) {
      return (await modifyRun(workloadId, (run) => {
        const set = resendClaim(run, wakeId, now());
        return set ? { set } : null;
      })) !== null;
    },

    async tryAcquireHolder(workloadId, max) {
      try {
        return (await modifyRun(workloadId, (run) => ((run.holders ?? 0) < max ? { set: { holders: (run.holders ?? 0) + 1 } } : null))) !== null;
      } catch (err) {
        if (!lostPrecondition(err)) throw err;
        // Too many writers on the run: refused, as when the maximum is reached.
        log?.warn('HolderContended', { workloadId, error: err.message });
        return false;
      }
    },

    async releaseHolder(workloadId) {
      try {
        await modifyRun(workloadId, (run) => ((run.holders ?? 0) > 0 ? { set: { holders: run.holders - 1 } } : null));
      } catch (err) {
        if (!lostPrecondition(err)) throw err;
        log?.warn('HolderReleaseContended', { workloadId, error: err.message });
      }
    },

    // IP reputation lists: `lists/<name>` holds the meta, `listParts/<name>-<version>-<nnnn>` the packed parts.
    async getListMeta(name) {
      return (await read(`lists/${encodeURIComponent(name)}`))?.value ?? null;
    },

    // Fields set and fields removed in one write. When it points the meta at a version, the parts of the other versions
    // and the expired ones (no TTL policy: it needs one more permission) are deleted; before that, readers still have
    // the old version.
    async setListMeta(name, set, remove = []) {
      await commit([{
        update: { name: named(`lists/${encodeURIComponent(name)}`), fields: toFields(set) },
        updateMask: { fieldPaths: [...Object.keys(set), ...remove].map(fieldPath) },
      }]);
      if (set.version === undefined) return;
      const nowS = Math.floor(now() / 1000);
      const stale = (await listAll('listParts', { pageSize: PART_PAGE, mask: ['list', 'version', 'expiresAt'] }))
        .filter((part) => part.fields.list === name && (part.fields.version !== set.version || part.fields.expiresAt <= nowS));
      await deleteDocuments(stale.map((part) => part.name));
    },

    async putListPart(name, version, index, data, expiresAt) {
      await commit([{ update: { name: named(partId(name, version, index)), fields: toFields({ list: name, version, index, data, expiresAt }) } }]);
    },

    // The parts of a version, in order (they are numbered from 0: the first missing one ends them).
    async getListParts(name, version) {
      const parts = [];
      for (let from = 0; ; from += PART_PAGE) {
        const ids = Array.from({ length: PART_PAGE }, (_, i) => partId(name, version, from + i));
        const answers = await google.request('POST', `${BASE}/${root}:batchGet`, { documents: ids.map(named) });
        const found = new Map(answers.filter((a) => a.found).map((a) => [a.found.name, a.found]));
        for (const id of ids) {
          const doc = found.get(named(id));
          if (!doc) return parts;
          parts.push(fromFields(doc.fields).data);
        }
      }
    },
  };
}
