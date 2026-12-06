import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkedChunks, createPublisher, stateChange, withTransitionEvents } from '../src/lib/events.mjs';

const BUS = 'arn:aws:events:eu-west-1:121014831971:event-bus/dmt-dev-manager';
const ROUTER = { name: 'dmtr-dev', region: 'eu-west-3', version: '0.21.0', build: 'abc', checkSchedule: 'rate(5 minutes)' };

function fakeEvents({ fail = null } = {}) {
  const calls = [];
  return {
    calls,
    async putEvents(input, options) {
      calls.push({ input, options });
      if (fail === 'throw') throw new Error('Throttling');
      if (fail === 'entries') return { FailedEntryCount: 1, Entries: [{ ErrorCode: 'InternalFailure' }] };
      return { FailedEntryCount: 0 };
    },
  };
}
const logs = () => {
  const lines = [];
  return { lines, info: (e, d) => lines.push(['info', e, d]), warn: (e, d) => lines.push(['warn', e, d]), error: (e, d) => lines.push(['error', e, d]) };
};
const bytes = (value) => Buffer.byteLength(value);

test('without a bus, nothing is published', async () => {
  const events = fakeEvents();
  const publisher = createPublisher({ events, busArn: '', router: ROUTER, log: logs() });
  await publisher.checked({ checkedAt: 'x', workloads: [{ workloadId: 'a' }] });
  await publisher.stateChanged({ workloadId: 'a', from: 'AWAKE', to: 'NAPPING', at: 'x' });
  await publisher.listed({ at: 'x', workload: { workloadId: 'a' } });
  assert.equal(events.calls.length, 0);
  assert.equal(publisher.enabled, false);
});

test('a checked router is sent in entries under 64 KB, calls under 256 KB and 10 entries, to the bus in its region', async () => {
  const events = fakeEvents();
  const publisher = createPublisher({ events, busArn: BUS, router: ROUTER, log: logs() });
  // 300 workloads of about 1.5 KB: several entries, several calls.
  const workloads = Array.from({ length: 300 }, (_, i) => ({ workloadId: `w${i}`, name: 'x'.repeat(1400), state: 'AWAKE' }));
  await publisher.checked({ checkedAt: '2026-10-05T12:00:00.000Z', durationMs: 2500, health: { status: 'ok' }, pauses: [], counts: { AWAKE: 300 }, workloads });
  assert.ok(events.calls.length >= 2);
  const entries = events.calls.flatMap((c) => c.input.Entries);
  for (const call of events.calls) {
    assert.equal(call.options.region, 'eu-west-1');
    assert.ok(call.input.Entries.length <= 10);
    assert.ok(call.input.Entries.reduce((n, e) => n + bytes(e.Detail) + bytes(e.DetailType) + bytes(e.Source), 0) <= 256 * 1024);
  }
  for (const e of entries) {
    assert.deepEqual([e.EventBusName, e.Source, e.DetailType], [BUS, 'dormeto.router', 'Router checked']);
    assert.ok(bytes(e.Detail) <= 64 * 1024, `entry of ${bytes(e.Detail)} bytes`);
  }
  const details = entries.map((e) => JSON.parse(e.Detail));
  assert.deepEqual(details.map((d) => d.chunk), details.map((_, i) => ({ index: i, total: details.length })));
  assert.deepEqual(details.flatMap((d) => d.workloads.map((w) => w.workloadId)), workloads.map((w) => w.workloadId));
  for (const d of details) assert.deepEqual([d.router, d.checkedAt, d.counts], [ROUTER, '2026-10-05T12:00:00.000Z', { AWAKE: 300 }]);
});

test('checkedChunks: the details of Router checked, each under 64 KB, every one with the rest and its chunk, the workloads in order (both routers\' shape)', () => {
  const workloads = Array.from({ length: 300 }, (_, i) => ({ workloadId: `w${i}`, name: 'x'.repeat(1400) }));
  const details = checkedChunks({ router: ROUTER, checkedAt: 'x', counts: { AWAKE: 300 }, managerSettings: { etag: '"e"' }, workloads });
  assert.ok(details.length >= 7);
  for (const [index, d] of details.entries()) {
    assert.ok(bytes(JSON.stringify(d)) <= 64 * 1024, `chunk of ${bytes(JSON.stringify(d))} bytes`);
    assert.deepEqual({ ...d, workloads: undefined }, { router: ROUTER, checkedAt: 'x', counts: { AWAKE: 300 }, managerSettings: { etag: '"e"' }, chunk: { index, total: details.length }, workloads: undefined });
  }
  assert.deepEqual(details.flatMap((d) => d.workloads.map((w) => w.workloadId)), workloads.map((w) => w.workloadId));
  assert.deepEqual(checkedChunks({ router: ROUTER, workloads: [] }), [{ router: ROUTER, chunk: { index: 0, total: 1 }, workloads: [] }]);
});

test('a router without workloads still sends one checked entry', async () => {
  const events = fakeEvents();
  await createPublisher({ events, busArn: BUS, router: ROUTER, log: logs() }).checked({ checkedAt: 'x', counts: {}, workloads: [] });
  assert.deepEqual(JSON.parse(events.calls[0].input.Entries[0].Detail).chunk, { index: 0, total: 1 });
});

test('a state change is one entry; a failed publish is logged, never thrown', async () => {
  for (const fail of [null, 'throw', 'entries']) {
    const events = fakeEvents({ fail });
    const log = logs();
    await createPublisher({ events, busArn: BUS, router: ROUTER, log }).stateChanged({ workloadId: 'a', from: 'ASLEEP', to: 'WAKING', at: '2026-10-05T12:00:00.000Z', wakeId: 'w1' });
    const [entry] = events.calls[0].input.Entries;
    assert.equal(entry.DetailType, 'Workload state changed');
    // The router's region travels in the event: the envelope carries the bus's region.
    assert.deepEqual(JSON.parse(entry.Detail), { router: 'dmtr-dev', region: 'eu-west-3', workloadId: 'a', from: 'ASLEEP', to: 'WAKING', at: '2026-10-05T12:00:00.000Z', wakeId: 'w1' });
    assert.equal(log.lines.some(([level, event]) => level === 'warn' && event === 'PublishFailed'), fail !== null, String(fail));
  }
});

test('every successful state transition is published once; a failed transition or a failed publish changes nothing', async () => {
  const published = [];
  let next = { state: 'WAKING', wakeId: 'w1', version: 3 };
  const store = { transition: async () => next, getRun: async () => null };
  const wrapped = withTransitionEvents(store, { stateChanged: async (c) => { published.push(c); } }, { now: () => Date.UTC(2026, 9, 5, 12) });
  assert.deepEqual(await wrapped.transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING', wakeId: 'w1' } }), next);
  assert.deepEqual(published, [{ workloadId: 'a', from: 'ASLEEP', to: 'WAKING', at: '2026-10-05T12:00:00.000Z', wakeId: 'w1', tags: {} }]);
  await wrapped.transition('a', { cond: { state: 'WAKING' }, set: { holders: 2 } });
  next = null;
  await wrapped.transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } });
  assert.equal(published.length, 1, 'no state change, or the condition failed: nothing published');
  next = { state: 'ASLEEP' };
  const failing = withTransitionEvents(store, { stateChanged: async () => { throw new Error('boom'); } }, { now: () => 0 });
  assert.deepEqual(await failing.transition('a', { cond: { state: 'NAPPING' }, set: { state: 'ASLEEP' } }), { state: 'ASLEEP' });
  assert.equal(wrapped.getRun, store.getRun, 'the other methods are the store\'s');
});

test('a publish that hangs holds a transition (a wake) no longer than its budget', async () => {
  const next = { state: 'WAKING' };
  const store = { transition: async () => next };
  const log = logs();
  const wrapped = withTransitionEvents(store, { stateChanged: () => new Promise(() => {}) }, { now: () => 0, log, budgetMs: 20 });
  const outcome = await Promise.race([wrapped.transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } }), new Promise((r) => setTimeout(() => r('hung'), 500))]);
  assert.deepEqual(outcome, next);
  assert.ok(log.lines.some(([level, event, data]) => level === 'warn' && event === 'PublishSlow' && data.budgetMs === 20));
});

test('a transition\'s event fields (the failure, the wake id and duration) go in the state change, never to the store', async () => {
  const published = [];
  const specs = [];
  const store = { transition: async (id, spec) => { specs.push(spec); return { state: spec.set.state }; } };
  const wrapped = withTransitionEvents(store, { stateChanged: async (c) => { published.push(c); } }, { now: () => Date.UTC(2026, 9, 8, 12) });
  const failure = { kind: 'capacity', backend: 'rds:dmt-dev-demo-rds', message: 'no capacity', at: 1 };
  await wrapped.transition('a', { cond: { state: 'WAKING', wakeId: 'w1' }, set: { state: 'FAILED' }, cause: 'wake-failed', event: { wakeId: 'w1', failure } });
  assert.deepEqual(published[0], { workloadId: 'a', from: 'WAKING', to: 'FAILED', at: '2026-10-08T12:00:00.000Z', cause: 'wake-failed', wakeId: 'w1', failure, tags: {} });
  assert.equal('event' in specs[0], false);
  assert.equal('cause' in specs[0], false);
});

test('a state change carries the workload\'s tags ({} without), for the manager\'s access control', async () => {
  const published = [];
  const store = { transition: async (id, spec) => ({ state: spec.set.state }), getConfig: async (id) => (id === 'a' ? { tags: { team: 'payments' } } : id === 'c' ? null : {}) };
  const wrapped = withTransitionEvents(store, { stateChanged: async (c) => { published.push(c); } }, { now: () => 0 });
  for (const id of ['a', 'b', 'c']) await wrapped.transition(id, { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } });
  assert.deepEqual(published.map((c) => c.tags), [{ team: 'payments' }, {}, {}]);
  const broken = withTransitionEvents({ ...store, getConfig: async () => { throw new Error('boom'); } }, { stateChanged: async (c) => { published.push(c); } }, { now: () => 0 });
  await broken.transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } });
  assert.deepEqual(published.at(-1).tags, {}, 'an unreadable configuration never holds the event back');
});

// The line Google Cloud's router logs at every transition (gcp/src/controller-core.mjs), AWS's too (the review's R24).
test('every state change is logged as StateChanged: the change as the event says it, without the tags, and which router', async () => {
  const log = logs();
  let next = { state: 'FAILED' };
  const store = { transition: async () => next, getConfig: async () => ({ tags: { team: 'payments' } }) };
  const failure = { kind: 'capacity', backend: 'rds:dmt-dev-demo-rds', message: 'no capacity', at: 1 };
  const wrapped = withTransitionEvents(store, { stateChanged: async () => {} }, { now: () => Date.UTC(2026, 9, 8, 12), log, router: ROUTER });
  await wrapped.transition('a', { cond: { state: 'WAKING', wakeId: 'w1' }, set: { state: 'FAILED' }, cause: 'wake-failed', by: 'ana', event: { wakeId: 'w1', failure } });
  assert.deepEqual(log.lines, [['info', 'StateChanged', {
    workloadId: 'a', from: 'WAKING', to: 'FAILED', at: '2026-10-08T12:00:00.000Z', cause: 'wake-failed', by: 'ana', wakeId: 'w1', failure, router: 'dmtr-dev', region: 'eu-west-3',
  }]]);
  await wrapped.transition('a', { cond: { state: 'FAILED' }, set: { holders: 2 } });
  next = null;
  await wrapped.transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } });
  assert.equal(log.lines.length, 1, 'no state change, or the condition failed: no line');
});

test('StateChanged is logged whatever the publish does: no bus, a failing publish', async () => {
  const store = { transition: async (id, spec) => ({ state: spec.set.state }) };
  const off = logs();
  await withTransitionEvents(store, createPublisher({ events: fakeEvents(), busArn: '', router: ROUTER, log: off }), { now: () => 0, log: off, router: ROUTER })
    .transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING', wakeId: 'w1' }, cause: 'request' });
  assert.deepEqual(off.lines, [['info', 'StateChanged', { workloadId: 'a', from: 'ASLEEP', to: 'WAKING', at: '1970-01-01T00:00:00.000Z', wakeId: 'w1', cause: 'request', router: 'dmtr-dev', region: 'eu-west-3' }]]);
  const failing = logs();
  await withTransitionEvents(store, { stateChanged: async () => { throw new Error('boom'); } }, { now: () => 0, log: failing, router: ROUTER }).transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } });
  assert.deepEqual(failing.lines.map(([level, event]) => [level, event]), [['info', 'StateChanged'], ['warn', 'PublishFailed']]);
  // No logger (a test's store): the transition goes on.
  assert.deepEqual(await withTransitionEvents(store, { stateChanged: async () => {} }, { now: () => 0 }).transition('a', { cond: { state: 'ASLEEP' }, set: { state: 'WAKING' } }), { state: 'WAKING' });
});

// A report after an onboarding (vision refusals design §2): the workload's row alone, never the router's state.
test('a workload listed is one entry: the router, when and its row; a failed publish is logged, never thrown', async () => {
  for (const fail of [null, 'throw']) {
    const events = fakeEvents({ fail });
    const log = logs();
    const workload = { workloadId: 'a', name: 'Shop', state: 'AWAKE' };
    await createPublisher({ events, busArn: BUS, router: ROUTER, log }).listed({ at: '2026-11-03T10:00:00.000Z', workload });
    const [entry] = events.calls[0].input.Entries;
    assert.deepEqual([entry.EventBusName, entry.Source, entry.DetailType, events.calls[0].options.region], [BUS, 'dormeto.router', 'Workload listed', 'eu-west-1']);
    assert.deepEqual(JSON.parse(entry.Detail), { router: ROUTER, at: '2026-11-03T10:00:00.000Z', workload });
    assert.equal(log.lines.some(([level, event]) => level === 'warn' && event === 'PublishFailed'), fail !== null, String(fail));
  }
});

test('stateChange: the workload, its two states, the instant as ISO, the wake, the cause and who asked when known, the caller\'s event, the tags when given', () => {
  const at = Date.UTC(2026, 9, 5, 12);
  assert.deepEqual(stateChange({ workloadId: 'a', from: 'ASLEEP', to: 'WAKING', at, wakeId: 'w1' }), { workloadId: 'a', from: 'ASLEEP', to: 'WAKING', at: '2026-10-05T12:00:00.000Z', wakeId: 'w1' });
  const failure = { kind: 'capacity', step: 'wake', message: 'm', at: '2026-10-05T12:00:00.000Z' };
  const change = stateChange({ workloadId: 'a', from: 'WAKING', to: 'FAILED', at, cause: 'wake-failed', by: 'ada', event: { wakeId: 'w1', failure }, tags: { team: 'a' } });
  assert.deepEqual(change, { workloadId: 'a', from: 'WAKING', to: 'FAILED', at: '2026-10-05T12:00:00.000Z', cause: 'wake-failed', by: 'ada', wakeId: 'w1', failure, tags: { team: 'a' } });
  assert.deepEqual(Object.keys(stateChange({ workloadId: 'a', from: null, to: 'AWAKE', at, cause: '', by: undefined, event: {} })), ['workloadId', 'from', 'to', 'at']);
});

// The line is a log: one that cannot be written (a logger that throws) never fails a state change already stored.
test('a StateChanged line that cannot be logged leaves the transition and its event as they are', async () => {
  const calls = [];
  const store = withTransitionEvents({ transition: async () => ({ state: 'ASLEEP' }), getConfig: async () => null },
    { stateChanged: async (c) => { calls.push(c.to); } }, { log: { info: () => { throw new Error('log'); }, warn: () => {} }, now: () => 5 });
  assert.deepEqual(await store.transition('w', { cond: { state: 'NAPPING' }, set: { state: 'ASLEEP' } }), { state: 'ASLEEP' });
  assert.deepEqual(calls, ['ASLEEP']);
});
