// Router events to the manager's event bus (vision scale design, section 3): the router's state after each idle check,
// and each workload state change. The envelope's account and region identify the router; publishing never fails the
// work that triggers it (the next check sends the whole state again).
const SOURCE = 'dormeto.router';
export const ENTRY_MAX = 64 * 1024; // bytes of one entry's detail: PutEvents allows 256 KB per call
export const CALL_MAX = 256 * 1024;
export const ENTRIES_MAX = 10;

export const entrySize = (entry) => Buffer.byteLength(entry.Detail) + Buffer.byteLength(entry.DetailType) + Buffer.byteLength(entry.Source);

// PutEvents entries ({ Source, DetailType, Detail }) in calls of at most 10 entries and 256 KB, in order: both routers' (AWS's
// through its SDK, Google Cloud's signed by the router itself, gcp/src/report.mjs).
export function callsOf(entries) {
  const calls = [];
  let bytes = 0;
  for (const e of entries) {
    const last = calls.at(-1);
    if (last && last.length < ENTRIES_MAX && bytes + entrySize(e) <= CALL_MAX) {
      last.push(e);
      bytes += entrySize(e);
    } else {
      calls.push([e]);
      bytes = entrySize(e);
    }
  }
  return calls;
}

// The details of `Router checked`, both routers' (each puts them on the manager's bus, Google Cloud's with the manager's
// credentials): one per chunk of workloads, each under 64 KB, every one carrying the rest (`base`) and its chunk; one chunk
// without workloads.
export function checkedChunks({ workloads = [], ...base }) {
  const baseSize = Buffer.byteLength(JSON.stringify({ ...base, chunk: { index: 9999, total: 9999 }, workloads: [] }));
  const chunks = [[]];
  let used = baseSize;
  for (const w of workloads) {
    const bytes = Buffer.byteLength(JSON.stringify(w)) + 1;
    if (chunks.at(-1).length && used + bytes > ENTRY_MAX) {
      chunks.push([]);
      used = baseSize;
    }
    chunks.at(-1).push(w);
    used += bytes;
  }
  return chunks.map((part, index) => ({ ...base, chunk: { index, total: chunks.length }, workloads: part }));
}

export function createPublisher({ events, busArn, router, log }) {
  if (!busArn) return { enabled: false, checked: async () => {}, stateChanged: async () => {}, listed: async () => {} };
  const region = busArn.split(':')[3];
  const entry = (detailType, detail) => ({ EventBusName: busArn, Source: SOURCE, DetailType: detailType, Detail: JSON.stringify(detail) });

  // Calls of at most 10 entries and 256 KB.
  async function send(entries, what) {
    for (const call of callsOf(entries)) {
      try {
        const out = await events.putEvents({ Entries: call }, { region });
        if (out?.FailedEntryCount) log.warn('PublishFailed', { what, failed: out.FailedEntryCount, error: out.Entries?.find((x) => x.ErrorCode)?.ErrorCode });
      } catch (err) {
        log.warn('PublishFailed', { what, error: err.message });
      }
    }
  }

  return {
    enabled: true,
    // The router's state: one entry per chunk of workloads, each under 64 KB; every chunk carries the rest.
    async checked(detail) {
      await send(checkedChunks({ router, ...detail }).map((d) => entry('Router checked', d)), 'checked');
    },
    // The router's region travels in the detail: publishing to the manager's bus in another region stamps the envelope
    // with that region (the envelope's account stays the router's).
    async stateChanged(change) {
      await send([entry('Workload state changed', { router: router.name, region: router.region, ...change })], 'state');
    },
    // One workload's row, as a check lists it, when it cannot wait for the next check: after its onboarding (vision
    // refusals design §2). The manager writes it as a row of a check, and never removes a workload for it.
    async listed({ at, workload }) {
      await send([entry('Workload listed', { router, at, workload })], 'listed');
    },
  };
}

// A workload's state change as both routers say it (`Workload state changed`, AWS's detail; Google Cloud's journal and its
// `StateChanged` line): the workload, its two states, the instant (ms) as ISO, the wake, what started or ended it (`cause`) and who
// asked (`by`) when known, then what the change's caller says of it (`event`: the failure, the wake's duration…), and the tags when
// given. Each router adds where it runs.
export const stateChange = ({ workloadId, from, to, at, wakeId, cause, by, event, tags }) => ({
  workloadId, from, to, at: new Date(at).toISOString(), ...(wakeId ? { wakeId } : {}), ...(cause ? { cause } : {}), ...(by ? { by } : {}), ...event,
  ...(tags === undefined ? {} : { tags }),
});

// A transition waits this long at most for its publish: the waker's transitions are on the path of a wake.
export const PUBLISH_BUDGET_MS = 1000;

// The store, with every successful state transition logged and published (controller and waker): one place, none missed.
// The line is `StateChanged`, as Google Cloud's router logs it (gcp/src/controller-core.mjs): the change, then `router`
// ({ name, region }) as its name and region. It is written before the publish, whatever the publish does.
export function withTransitionEvents(store, publisher, { now = Date.now, log = null, budgetMs = PUBLISH_BUDGET_MS, router = null } = {}) {
  const tagged = async (workloadId, change) => ({ ...change, tags: (await store.getConfig?.(workloadId).catch(() => null))?.tags ?? {} });
  return Object.assign(Object.create(store), store, {
    // spec.cause (what started a wake or a nap, or ended one early), spec.by (who asked it from the manager, R8) and
    // spec.event (the failure, the wake id and its duration, R7a) go in the event only, never to the store. A state
    // change dates the run (stateAt) with the event's instant (R8: a check names the same transition as the event).
    async transition(workloadId, { cause, by, event, ...spec } = {}) {
      const to = spec?.set?.state;
      const at = to ? now() : null;
      const next = await store.transition(workloadId, to ? { ...spec, set: { ...spec.set, stateAt: at } } : spec);
      if (next && to) {
        const from = typeof spec.cond?.state === 'string' ? spec.cond.state : null;
        const change = stateChange({ workloadId, from, to, at, wakeId: spec.set.wakeId, cause, by, event });
        // A line that cannot be written never fails a state change already stored.
        try { log?.info('StateChanged', { ...change, ...(router ? { router: router.name, region: router.region } : {}) }); } catch { /* a log */ }
        let timer;
        const slow = new Promise((resolve) => { timer = setTimeout(() => resolve('slow'), budgetMs); });
        try {
          // A slower publish goes on, unwaited; the next check sends the state anyway. The workload's tags (access
          // control by tag) are read inside the budget: an unreadable configuration sends none.
          const outcome = await Promise.race([tagged(workloadId, change).then((c) => publisher.stateChanged(c)), slow]);
          if (outcome === 'slow') log?.warn('PublishSlow', { what: 'state', workloadId, budgetMs });
        } catch (err) {
          log?.warn('PublishFailed', { what: 'state', error: err.message });
        } finally {
          clearTimeout(timer);
        }
      }
      return next;
    },
  });
}
