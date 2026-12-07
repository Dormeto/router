// A standalone workload in the controller (vision standalone workloads design §3, §4, §5): naps, wakes, releases, reconciles
// and checks with no load balancer call at all, its backends from its record and the workload tag, AWAKE when every backend
// runs, napped on its idle signals, its failed wake retried by the check. The ELB client of these tests throws on any call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createController } from '../src/lib/controller-core.mjs';
import { withTransitionEvents } from '../src/lib/events.mjs';
import { STATES } from '../src/lib/state.mjs';
import { STANDALONE_KEYS } from '../src/lib/settings-levels.mjs';
import { METRIC_LAG_MS, PERIOD_MS } from '../src/lib/activity.mjs';
import { asgGroup, ecsService, fakeAppScaling, fakeAutoScaling, fakeClock, fakeEc2, fakeEcs, fakeRds, fakeRdsTagging, fakeStore, fakeTagging } from './fakes.mjs';

const MINUTE = 60_000;
const ID = 'batch';
const TAG = { 'dormeto:workload': ID };
const ARNS = {
  instance: 'arn:aws:ec2:eu-west-1:111122223333:instance/i-0aaa',
  asg: 'arn:aws:autoscaling:eu-west-1:111122223333:autoScalingGroup:0000:autoScalingGroupName/workers',
  ecs: 'arn:aws:ecs:eu-west-1:111122223333:service/jobs/worker',
  'rds-instance': 'arn:aws:rds:eu-west-1:111122223333:db:orders',
  'rds-cluster': 'arn:aws:rds:eu-west-1:111122223333:cluster:ledger',
};

// An ELB client that throws on any call, and says each one.
function noElb() {
  const calls = [];
  const client = new Proxy({}, {
    get(_, name) {
      if (name === 'then' || typeof name === 'symbol') return undefined;
      return () => {
        calls.push(name);
        throw new Error(`ELB called: ${name}`);
      };
    },
  });
  return { client, calls };
}

// A CloudWatch answering every query with a point every 5 minutes of the asked span, `values[query id prefix](t)` (undefined: none).
function idleCloudWatch(values = {}) {
  const calls = [];
  return {
    calls,
    values,
    async getMetricData(input) {
      calls.push(input);
      if (values.failure) throw values.failure;
      return {
        MetricDataResults: input.MetricDataQueries.map((q) => {
          const of = values[q.Id.split('_')[0]];
          const points = [];
          for (let t = input.StartTime.getTime(); t < input.EndTime.getTime(); t += PERIOD_MS) {
            const v = of?.(t);
            if (v !== undefined) points.push([t, v]);
          }
          return { Id: q.Id, StatusCode: 'Complete', Timestamps: points.map(([t]) => new Date(t)), Values: points.map(([, v]) => v) };
        }),
      };
    },
  };
}

// kind: the resource's; state: AWS's at the start ('running' or 'stopped'); companion: an RDS instance beside it.
function setup({ kind = 'instance', state = 'running', run = { state: state === 'running' ? STATES.AWAKE : STATES.ASLEEP }, companion = false, cfg: overrides = {}, metrics = { cpu: () => 1 }, queue = true, start, publisher } = {}) {
  const clock = fakeClock(start ?? Date.UTC(2026, 10, 23, 10, 0));
  const running = state === 'running';
  const cfg = { workloadId: ID, kind: 'standalone', resourceArn: ARNS[kind], name: 'Batch', tags: {}, databases: companion ? [{ kind: 'rds-instance', id: 'side' }] : [], source: 'manager', inherits: STANDALONE_KEYS, ...overrides };
  const store = fakeStore({ config: cfg, run: { awakeSince: running ? clock.now() - 10 * 60 * MINUTE : undefined, ...run }, clock });
  const ec2 = fakeEc2(kind === 'instance' ? ['i-0aaa'] : [], { state: running ? 'running' : 'stopped' });
  if (kind === 'instance') ec2.state.tags['i-0aaa'] = { ...TAG };
  const autoscaling = fakeAutoScaling(kind === 'asg' ? [asgGroup('workers', { min: 1, max: 2, desired: running ? 1 : 0, tags: TAG })] : []);
  const ecs = fakeEcs(kind === 'ecs' ? [ecsService('worker', { cluster: 'jobs', desired: running ? 1 : 0, tags: TAG })] : []);
  const available = running ? 'available' : 'stopped';
  const rds = fakeRds({
    instances: { ...(kind === 'rds-instance' ? { orders: { status: available, tags: TAG } } : {}), ...(companion ? { side: { status: available, tags: TAG } } : {}) },
    clusters: kind === 'rds-cluster' ? { ledger: { status: available, tags: TAG } } : {},
  });
  const ecsTagging = fakeTagging(ecs);
  const rdsTagging = fakeRdsTagging(rds, ID);
  const tagging = {
    async getResources(input) {
      const parts = await Promise.all([ecsTagging, rdsTagging].map((t) => t.getResources(input)));
      return { ResourceTagMappingList: parts.flatMap((p) => p.ResourceTagMappingList ?? []) };
    },
  };
  const elb = noElb();
  const cloudwatch = idleCloudWatch(metrics);
  const changes = [];
  const wrapped = withTransitionEvents(store, { stateChanged: async (c) => { changes.push(c); } }, { now: clock.now });
  const queued = [];
  const invocations = [];
  const logs = [];
  const log = { info: (e, d) => logs.push([e, d]), warn: (e, d) => logs.push([e, d]), error: (e, d) => logs.push([e, d]) };
  let ids = 0;
  const handler = createController({
    store: wrapped, ec2, elbv2: elb.client, cloudwatch, autoscaling, ecs, tagging, appscaling: fakeAppScaling(), rds,
    invokeSelf: async (payload) => { invocations.push(payload); }, ...(queue ? { queueWork: async (m) => { queued.push(m); } } : {}),
    now: clock.now, sleep: clock.sleep, newId: () => `w${++ids}`, log, router: { name: 'dmt-dev' }, ...(publisher ? { publisher } : {}),
  });
  const deliver = (m) => handler({ Records: [{ messageId: 'm', eventSource: 'aws:sqs', body: JSON.stringify(m) }] });
  const causes = () => changes.map((c) => [c.to, c.cause ?? null]);
  const logged = (name) => logs.filter(([event]) => event === name).map(([, data]) => data);
  // What AWS says of the resource now: 'running', 'stopped' or what it is between.
  const resource = () => {
    if (kind === 'instance') return ec2.state.instances['i-0aaa'];
    if (kind === 'asg') return autoscaling.state.groups[0].DesiredCapacity > 0 ? 'running' : 'stopped';
    if (kind === 'ecs') return ecs.state.services[0].desiredCount > 0 ? 'running' : 'stopped';
    const db = kind === 'rds-instance' ? rds.state.instances.orders : rds.state.clusters.ledger;
    return db.status === 'available' || db.status === 'starting' ? 'running' : 'stopped';
  };
  return { handler, store, clock, ec2, autoscaling, ecs, rds, elb, cloudwatch, changes, queued, invocations, deliver, causes, logged, resource, cfg };
}

const KINDS = Object.keys(ARNS);

for (const kind of KINDS) {
  test(`a standalone ${kind}: naps and wakes with no load balancer call`, async () => {
    const s = setup({ kind });
    assert.deepEqual(await s.handler({ action: 'nap', workloadId: ID, by: 'ana' }), { state: STATES.ASLEEP });
    assert.equal(s.resource(), 'stopped');
    assert.deepEqual(s.causes(), [[STATES.NAPPING, 'manager'], [STATES.ASLEEP, null]]);
    s.store.state.run = { ...s.store.state.run, state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
    assert.deepEqual(await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' }), { state: STATES.AWAKE });
    assert.equal(s.resource(), 'running');
    assert.equal(s.store.state.run.state, STATES.AWAKE);
    assert.deepEqual(s.elb.calls, []);
  });
}

test('a standalone instance with a companion database: the instance stops before the database, the database starts before it', async () => {
  const s = setup({ companion: true });
  await s.handler({ action: 'nap', workloadId: ID });
  assert.deepEqual([s.resource(), s.rds.state.calls], ['stopped', [['stop', 'side']]]);
  assert.deepEqual(JSON.parse(s.store.state.run.napBackends), [{ kind: 'instance', id: 'i-0aaa' }, { kind: 'rds-instance', id: 'side' }]);
  s.store.state.run = { ...s.store.state.run, state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
  s.ec2.state.onStart.push(() => assert.equal(s.rds.state.instances.side.status, 'available', 'the database first'));
  assert.deepEqual(await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' }), { state: STATES.AWAKE });
  assert.deepEqual(s.elb.calls, []);
});

test('a resource that lost the workload tag is not napped', async () => {
  const s = setup();
  s.ec2.state.tags['i-0aaa'] = { 'dormeto:workload': 'other' };
  assert.deepEqual(await s.handler({ action: 'nap', workloadId: ID }), { state: 'SKIPPED', reason: 'no-instances' });
  assert.equal(s.resource(), 'running');
});

test('a wake that does not finish in its timeout is FAILED; the check retries it after the backoff, held by a keepAsleep pause', async () => {
  const s = setup({ state: 'stopped' });
  // The instance stays pending: it never runs.
  s.ec2.state.onStart.push(() => { s.ec2.state.instances['i-0aaa'] = 'pending'; });
  s.store.state.run = { state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
  const failed = await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' });
  assert.equal(failed.state, STATES.FAILED);
  assert.match(failed.error, /not every backend runs: instance:i-0aaa is transitioning/);
  assert.equal(JSON.parse(s.store.state.run.failure).kind, 'timeout');
  assert.equal(s.clock.now() - s.store.state.run.failedAt < MINUTE, true);
  // Before the backoff (60 s after the first failure): nothing.
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.FAILED }]);
  s.clock.advance(61_000);
  await s.store.putPause(ID, { by: 'ops', at: s.clock.now(), keepAsleep: true });
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.FAILED, retry: 'held', reason: 'a keepAsleep pause' }]);
  s.store.state.pauses = [];
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.WAKING, retry: 'requested' }]);
  assert.deepEqual(s.causes().at(-1), [STATES.WAKING, 'retry']);
  assert.deepEqual(s.invocations.at(-1), { action: 'wake', workloadId: ID, wakeId: s.store.state.run.wakeId });
  assert.deepEqual(s.elb.calls, []);
});

test('a failed nap is released once its idle window passed, with no load balancer call', async () => {
  // A service whose tasks do not run (neither running nor stopped): the reconcile leaves it FAILED.
  const s = setup({ kind: 'ecs', run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 7, 0), failure: JSON.stringify({ kind: 'unknown', step: 'nap', message: 'x' }) } });
  s.ecs.state.services[0].runningCount = 0;
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.FAILED, release: 'requested' }]);
  assert.deepEqual(s.queued, [{ action: 'release', workloadId: ID, requestedAt: s.clock.now() }]);
  await s.deliver(s.queued[0]);
  assert.deepEqual([s.store.state.run.state, s.resource()], [STATES.ASLEEP, 'stopped']);
  assert.deepEqual(s.elb.calls, []);
  // Its running service: recovered, AWAKE.
  const running = setup({ run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 7, 0), failure: JSON.stringify({ kind: 'unknown', step: 'nap', message: 'x' }) } });
  await running.handler({ action: 'check' });
  assert.deepEqual(running.causes(), [[STATES.AWAKE, 'recovered']]);
});

test('a start made outside Dormeto is seen at the check: AWAKE, cause external-start; an outside stop: ASLEEP, external-stop', async () => {
  for (const kind of KINDS) {
    const s = setup({ kind, state: 'stopped' });
    if (kind === 'instance') s.ec2.state.instances['i-0aaa'] = 'running';
    if (kind === 'asg') await s.autoscaling.updateAutoScalingGroup({ AutoScalingGroupName: 'workers', DesiredCapacity: 1 });
    if (kind === 'ecs') await s.ecs.updateService({ cluster: s.ecs.state.services[0].clusterArn, service: ARNS.ecs, desiredCount: 1 });
    if (kind === 'rds-instance') s.rds.state.instances.orders.status = 'available';
    if (kind === 'rds-cluster') s.rds.state.clusters.ledger.status = 'available';
    await s.handler({ action: 'check' });
    assert.deepEqual(s.causes(), [[STATES.AWAKE, 'external-start']], kind);
    assert.deepEqual(s.elb.calls, [], kind);
  }
  const s = setup();
  s.ec2.state.instances['i-0aaa'] = 'stopped';
  await s.handler({ action: 'check' });
  assert.deepEqual(s.causes(), [[STATES.ASLEEP, 'external-stop']]);
  assert.deepEqual(s.elb.calls, []);
});

test('a database restarted by AWS while its server sleeps is stopped again; the database of a database workload makes it AWAKE', async () => {
  const s = setup({ state: 'stopped', companion: true });
  s.rds.state.instances.side.status = 'available';
  await s.handler({ action: 'check' });
  assert.deepEqual([s.store.state.run.state, s.rds.state.calls], [STATES.ASLEEP, [['stop', 'side']]]);
  assert.deepEqual(s.elb.calls, []);
});

test('idle: every signal under at every point of its idle window, the workload awake for all of it: napped', async () => {
  const s = setup();
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, nap: 'queued' }]);
  const [read] = s.cloudwatch.calls;
  // 120 minutes, ending 10 minutes behind at a 5-minute boundary: 24 points.
  assert.equal(read.EndTime.getTime(), s.clock.now() - METRIC_LAG_MS);
  assert.equal(read.EndTime.getTime() - read.StartTime.getTime(), 120 * MINUTE);
  assert.deepEqual(read.MetricDataQueries.map((q) => q.MetricStat.Metric.MetricName), ['CPUUtilization']);
  await s.deliver(s.queued[0]);
  assert.deepEqual(s.causes(), [[STATES.NAPPING, 'idle'], [STATES.ASLEEP, null]]);
  assert.deepEqual(s.elb.calls, []);
});

test('busy at one point: no nap, and the next read waits until the window can be idle', async () => {
  const s = setup({ metrics: { cpu: (t) => (t === Date.UTC(2026, 10, 23, 9, 20) ? 40 : 1) } });
  const [answer] = await s.handler({ action: 'check' });
  // Under since 09:25: idle once the window starts there, 120 minutes and the 10 minutes' lag later.
  assert.deepEqual(answer, { workloadId: ID, state: STATES.AWAKE, idle: false, idleNotBefore: Date.UTC(2026, 10, 23, 9, 25) + 130 * MINUTE });
  assert.equal(s.store.state.run.idleNotBefore, answer.idleNotBefore);
  assert.deepEqual(s.queued, []);
  await s.handler({ action: 'check' });
  assert.equal(s.cloudwatch.calls.length, 1, 'not read again before then');
});

test('a missing point, a failed read or no signal at all: never napped', async () => {
  const gap = setup({ metrics: { cpu: (t) => (t === Date.UTC(2026, 10, 23, 9, 0) ? undefined : 1) } });
  assert.equal((await gap.handler({ action: 'check' }))[0].idle, false);
  assert.deepEqual(gap.queued, []);
  const failure = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
  const failed = setup({ metrics: { failure } });
  assert.deepEqual(await failed.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, idle: false }]);
  assert.equal('idleNotBefore' in failed.store.state.run, false, 'read again at the next check');
  assert.equal(failed.logged('IdleSignalsUnread').length, 1);
  const none = setup({ cfg: { idleCpuPercent: 'off', inherits: ['idleMinutes', 'wakeTimeoutSeconds', 'idleNetworkBytes', 'idleMetric'] } });
  assert.deepEqual(await none.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, idle: false }]);
  assert.equal(none.cloudwatch.calls.length, 0);
  assert.deepEqual([gap.queued, failed.queued, none.queued], [[], [], []]);
});

test('awake for less than its idle window: no read, no nap', async () => {
  const s = setup({ run: { state: STATES.AWAKE, awakeSince: Date.UTC(2026, 10, 23, 8, 30) } });
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE }]);
  assert.equal(s.cloudwatch.calls.length, 0);
});

test('a paused workload is not napped; a pause wakes an asleep one', async () => {
  const s = setup();
  await s.handler({ action: 'pause', workloadId: ID, by: 'ops', reason: 'release day' });
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, paused: true }]);
  assert.equal(s.cloudwatch.calls.length, 0);
  const asleep = setup({ state: 'stopped' });
  const answer = await asleep.handler({ action: 'pause', workloadId: ID, by: 'ops', reason: 'release day' });
  assert.deepEqual(answer.woken, [ID]);
  assert.deepEqual(asleep.causes(), [[STATES.WAKING, 'pause']]);
  assert.deepEqual([s.elb.calls, asleep.elb.calls], [[], []]);
});

test('a schedule: its nap window naps it, its awake window wakes it and keeps it from its idle nap', async () => {
  // Monday 23 November 2026, 10:00 UTC.
  const napWindow = { timeZone: 'UTC', windows: [{ kind: 'nap', days: ['mon'], start: '09:00', end: '18:00' }], by: 'ops', at: Date.UTC(2026, 10, 20) };
  const s = setup({ metrics: { cpu: () => 50 } });
  s.store.state.schedules[ID] = napWindow;
  await s.handler({ action: 'check' });
  assert.equal(s.queued[0].cause, 'schedule');
  await s.deliver(s.queued[0]);
  assert.deepEqual([s.store.state.run.state, s.resource()], [STATES.ASLEEP, 'stopped']);

  const awakeWindow = { ...napWindow, windows: [{ kind: 'awake', days: ['mon'], start: '09:00', end: '18:00' }] };
  const asleep = setup({ state: 'stopped' });
  asleep.store.state.schedules[ID] = awakeWindow;
  await asleep.handler({ action: 'check' });
  assert.deepEqual(asleep.causes(), [[STATES.WAKING, 'schedule']]);

  const kept = setup();
  kept.store.state.schedules[ID] = awakeWindow;
  kept.store.state.run.scheduleApplied = `awake@${new Date(Date.UTC(2026, 10, 23, 9)).toISOString()}`;
  assert.deepEqual(await kept.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, kept: 'awake window' }]);
  assert.equal(kept.cloudwatch.calls.length, 0);
  assert.deepEqual([s.elb.calls, asleep.elb.calls, kept.elb.calls], [[], [], []]);
});

test('hibernation: an instance launched with it is hibernated by the nap, as an HTTP workload\'s', async () => {
  const s = setup();
  s.ec2.state.configured['i-0aaa'] = true;
  await s.handler({ action: 'nap', workloadId: ID });
  assert.equal(s.ec2.state.stops.at(-1).Hibernate, true);
  assert.equal(JSON.parse(s.store.state.run.hibernated).ids[0], 'i-0aaa');
  const off = setup({ cfg: { hibernate: false } });
  off.ec2.state.configured['i-0aaa'] = true;
  await off.handler({ action: 'nap', workloadId: ID });
  assert.equal(off.ec2.state.stops.at(-1).Hibernate, undefined);
});

test('a queued idle nap reads the signals again once it waited a minute: busy now, no nap (fix round 1, finding 6)', async () => {
  const s = setup();
  await s.handler({ action: 'check' });
  s.clock.advance(2 * MINUTE);
  await s.deliver(s.queued[0]);
  assert.equal(s.store.state.run.state, STATES.ASLEEP);
  assert.equal(s.cloudwatch.calls.length, 2, 'the check read, then the nap');
  const busy = setup();
  await busy.handler({ action: 'check' });
  busy.clock.advance(2 * MINUTE);
  busy.cloudwatch.values.cpu = () => 60;
  assert.deepEqual(await busy.deliver(busy.queued[0]), { batchItemFailures: [] });
  assert.equal(busy.store.state.run.state, STATES.AWAKE);
  assert.deepEqual(busy.logged('NapSkipped'), [{ workloadId: ID, reason: 'busy since it was requested' }]);
  // Delivered within the minute: not read again, as an HTTP queued nap.
  const soon = setup();
  await soon.handler({ action: 'check' });
  await soon.deliver(soon.queued[0]);
  assert.deepEqual([soon.store.state.run.state, soon.cloudwatch.calls.length], [STATES.ASLEEP, 1]);
  assert.deepEqual([s.elb.calls, busy.elb.calls], [[], []]);
});

// --- Fix round 1 of the review (findings-R24-1.md) ---------------------------------------------------------------------

test('finding 1: a group is AWAKE at the size its nap recorded, with every instance in service; short of it, the wake times out', async () => {
  const s = setup({ kind: 'asg' });
  const group = s.autoscaling.state.groups[0];
  Object.assign(group, { MinSize: 3, MaxSize: 3, DesiredCapacity: 3, Instances: [0, 1, 2].map((k) => ({ InstanceId: `i-workers-${k}`, LifecycleState: 'InService' })) });
  await s.handler({ action: 'nap', workloadId: ID });
  const update = s.autoscaling.updateAutoScalingGroup.bind(s.autoscaling);
  // Only one of the three comes in service.
  s.autoscaling.updateAutoScalingGroup = async (input) => {
    await update(input);
    if (input.DesiredCapacity) group.Instances = [{ InstanceId: 'i-workers-0', LifecycleState: 'InService' }, { InstanceId: 'i-workers-1', LifecycleState: 'Pending' }];
  };
  s.store.state.run = { ...s.store.state.run, state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
  const failed = await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' });
  assert.equal(failed.state, STATES.FAILED);
  assert.match(failed.error, /not every backend runs: asg:workers is transitioning/);
  assert.deepEqual(s.elb.calls, []);
});

test('finding 1: a service is AWAKE at the count its nap recorded, with every task running', async () => {
  const s = setup({ kind: 'ecs' });
  const service = s.ecs.state.services[0];
  Object.assign(service, { desiredCount: 3, runningCount: 3 });
  await s.handler({ action: 'nap', workloadId: ID });
  const update = s.ecs.updateService.bind(s.ecs);
  s.ecs.updateService = async (input) => {
    await update(input);
    if (input.desiredCount) service.runningCount = 1;
  };
  s.store.state.run = { ...s.store.state.run, state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
  const failed = await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' });
  assert.equal(failed.state, STATES.FAILED);
  assert.match(failed.error, /ecs:arn:aws:ecs:eu-west-1:111122223333:service\/jobs\/worker is transitioning/);
  // All three running: AWAKE.
  s.ecs.updateService = update;
  s.store.state.run = { ...s.store.state.run, state: STATES.WAKING, wakeId: 'w10', wakeStartedAt: s.clock.now() };
  assert.deepEqual(await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w10' }), { state: STATES.AWAKE });
  assert.equal(service.runningCount, 3);
});

test('finding 1: an outside start is AWAKE once a group runs its whole desired capacity', async () => {
  const s = setup({ kind: 'asg', state: 'stopped' });
  const group = s.autoscaling.state.groups[0];
  Object.assign(group, { DesiredCapacity: 2, Instances: [{ InstanceId: 'i-workers-0', LifecycleState: 'InService' }, { InstanceId: 'i-workers-1', LifecycleState: 'Pending' }] });
  await s.handler({ action: 'check' });
  assert.equal(s.store.state.run.state, STATES.ASLEEP, 'not yet');
  group.Instances[1].LifecycleState = 'InService';
  await s.handler({ action: 'check' });
  assert.deepEqual(s.causes(), [[STATES.AWAKE, 'external-start']]);
});

test('findings 3 and 4: a resource untagged or deleted: nothing stopped (its database included), the state kept, said once a check and in the health', async () => {
  for (const lost of ['untagged', 'deleted']) {
    const s = setup({ companion: true });
    if (lost === 'untagged') s.ec2.state.tags['i-0aaa'] = {};
    else s.ec2.describeInstances = async () => { throw Object.assign(new Error('The instance ID \'i-0aaa\' does not exist'), { name: 'InvalidInstanceID.NotFound' }); };
    const [answer] = await s.handler({ action: 'check' });
    assert.deepEqual(answer, { workloadId: ID, state: STATES.AWAKE, resource: 'missing' }, lost);
    assert.deepEqual(s.rds.state.calls, [], `${lost}: the database is not stopped`);
    assert.equal(s.cloudwatch.calls.length, 0);
    assert.deepEqual(s.logged('ResourceMissing'), [{ workloadId: ID, resourceArn: ARNS.instance }], lost);
    assert.equal(s.store.state.run.resourceMissing, true);
    assert.deepEqual(await s.handler({ action: 'nap', workloadId: ID }), { state: 'SKIPPED', reason: 'no-instances' });
    const { health } = await s.handler({ action: 'router' });
    assert.deepEqual(health.problems.filter((p) => p.code === 'resource-missing'), [{
      level: 'warning', code: 'resource-missing', text: '1 standalone workload without its resource: deleted, or its dormeto:workload tag removed (see the workloads)',
    }], lost);
    assert.deepEqual(s.elb.calls, []);
  }
  // Found again: the mark goes.
  const back = setup();
  back.ec2.state.tags['i-0aaa'] = {};
  await back.handler({ action: 'check' });
  back.ec2.state.tags['i-0aaa'] = { 'dormeto:workload': ID };
  await back.handler({ action: 'check' });
  assert.equal('resourceMissing' in back.store.state.run, false);
});

test('finding 3: a failed wake is not retried while the resource is missing, and a wake without it fails', async () => {
  const s = setup({ state: 'stopped', run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 9, 0), failure: JSON.stringify({ kind: 'timeout', step: 'wake', message: 'x' }), consecutiveFailures: 1 } });
  s.ec2.state.instances['i-0aaa'] = 'pending';
  s.ec2.state.tags['i-0aaa'] = {};
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.FAILED, resource: 'missing' }]);
  s.store.state.run = { state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
  const failed = await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' });
  assert.deepEqual([failed.state, JSON.parse(s.store.state.run.failure).kind], [STATES.FAILED, 'configuration']);
  assert.match(failed.error, /the resource is missing or no longer tagged dormeto:workload/);
});

// The R30 review's I1 (amends plan 1's "an outside stop ends the retries"): a failed wake with everything stopped stays FAILED and is retried.
test('R30 review, I1: a wake that failed with everything stopped stays FAILED, is retried at the backoff and succeeds; a nap request ends the retries', async () => {
  const s = setup({ state: 'stopped' });
  s.store.state.run = { state: STATES.FAILED, failedAt: s.clock.now(), consecutiveFailures: 1, failure: JSON.stringify({ kind: 'capacity', step: 'wake', message: 'no capacity' }) };
  await s.handler({ action: 'check' });
  assert.equal(s.store.state.run.state, STATES.FAILED, 'not called recovered');
  s.clock.advance(61_000);
  assert.deepEqual((await s.handler({ action: 'check' }))[0], { workloadId: ID, state: STATES.WAKING, retry: 'requested' });
  const { wakeId } = s.store.state.run;
  assert.deepEqual(await s.handler({ action: 'wake', workloadId: ID, wakeId }), { state: STATES.AWAKE });
  // A person's nap of a failed one: its release, the retries over.
  const napped = setup({ state: 'stopped' });
  napped.store.state.run = { state: STATES.FAILED, failedAt: napped.clock.now(), consecutiveFailures: 1, failure: JSON.stringify({ kind: 'capacity', step: 'wake', message: 'x' }) };
  assert.deepEqual(await napped.handler({ action: 'request-nap', workloadId: ID, by: 'ana' }), { requested: true });
  await napped.deliver(napped.queued[0]);
  // Journaled as the person's nap (final review of plan 5, M10).
  assert.deepEqual(napped.causes().at(-1), [STATES.ASLEEP, 'manager']);
  napped.clock.advance(60 * MINUTE);
  await napped.handler({ action: 'check' });
  assert.equal(napped.invocations.filter((i) => i.action === 'wake').length, 0);
  assert.deepEqual([s.elb.calls, napped.elb.calls], [[], []]);
});

test('R30 review, I1: a nap window holds the retry of a failed wake', async () => {
  const s = setup({ state: 'stopped', run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 9, 0), consecutiveFailures: 1, failure: JSON.stringify({ kind: 'capacity', step: 'wake', message: 'x' }) } });
  s.store.state.schedules[ID] = { timeZone: 'UTC', windows: [{ kind: 'nap', days: ['mon'], start: '09:00', end: '18:00' }], by: 'ops', at: Date.UTC(2026, 10, 20) };
  const [answer] = await s.handler({ action: 'check' });
  assert.deepEqual([answer.state, answer.retry, answer.reason], [STATES.FAILED, 'held', 'a nap window']);
});

test('R30 review, I2: a failure for a permission stays on the run at every check, never read as recovered, until a nap or a wake succeeds', async () => {
  const s = setup({ run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 9, 58), consecutiveFailures: 2, failure: JSON.stringify({ kind: 'permission', step: 'nap', message: 'not authorized' }) } });
  for (let i = 0; i < 2; i += 1) {
    await s.handler({ action: 'check' });
    assert.deepEqual([s.store.state.run.state, JSON.parse(s.store.state.run.failure).kind, s.store.state.run.consecutiveFailures], [STATES.FAILED, 'permission', 2]);
    s.clock.advance(5 * MINUTE);
  }
  assert.deepEqual(s.causes(), []);
});

test('finding 7: a missing last point is read again at the next check', async () => {
  const last = Date.UTC(2026, 10, 23, 9, 45);
  const s = setup({ metrics: { cpu: (t) => (t === last ? undefined : 1) } });
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, idle: false }]);
  assert.equal('idleNotBefore' in s.store.state.run, false);
  s.cloudwatch.values.cpu = () => 1;
  s.clock.advance(5 * MINUTE);
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.AWAKE, nap: 'queued' }]);
});

test('finding 8: an outside start of a server starts its stopped database, as an HTTP workload\'s reconcile does', async () => {
  const s = setup({ state: 'stopped', companion: true });
  s.ec2.state.instances['i-0aaa'] = 'running';
  await s.handler({ action: 'check' });
  assert.deepEqual(s.causes(), [[STATES.AWAKE, 'external-start']]);
  assert.deepEqual(s.rds.state.calls, [['start', 'side']]);
  assert.deepEqual(s.elb.calls, []);
});

test('finding 9: the retry\'s backoff is the router\'s own for a standalone workload, whatever failedRetrySeconds a record holds', async () => {
  const s = setup({ state: 'stopped', cfg: { failedRetrySeconds: 600 }, run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 10, 0), failure: JSON.stringify({ kind: 'timeout', step: 'wake', message: 'x' }), consecutiveFailures: 1 } });
  s.ec2.state.instances['i-0aaa'] = 'pending';
  s.clock.advance(61_000);
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.WAKING, retry: 'requested' }]);
});

// --- R26: rows, status, events and refusals of a standalone workload --------------------------------------------------------

const ROW_KEYS = ['workloadId', 'name', 'kind', 'resourceArn', 'source', 'tags', 'state', 'stateAt', 'wakeCount', 'awakeSince', 'wakeStartedAt', 'failedAt', 'failure',
  'consecutiveFailures', 'nextAttemptAt', 'updatedAt', 'pendingWake', 'backends', 'pauses', 'stats7d', 'type', 'settingsFrom', 'settings'];

test('a standalone row: its kind and resource, no url, target group, wake mode nor waker counters; its settings its kind\'s', async () => {
  const s = setup();
  await s.handler({ action: 'check' });
  const { workloads: [row] } = await s.handler({ action: 'list' });
  assert.deepEqual(Object.keys(row), ROW_KEYS);
  assert.deepEqual([row.kind, row.resourceArn, row.backends], ['standalone', ARNS.instance, ['instance']]);
  assert.deepEqual(row.stats7d, { wakes: 0 });
  assert.deepEqual(row.settings, { idleMinutes: 120, wakeTimeoutSeconds: 600, idleCpuPercent: 5, idleNetworkBytes: 'off', idleMetric: 'off' });
  assert.deepEqual(Object.keys(row.settingsFrom), STANDALONE_KEYS);
  assert.equal(row.type, 'instance');
  assert.deepEqual(s.elb.calls, []);
});

const STATUS_KEYS = ['workloadId', 'name', 'kind', 'resourceArn', 'router', 'source', 'tags', 'state', 'stateAt', 'drift', 'updatedAt', 'awakeSince', 'wakeStartedAt', 'failedAt',
  'failure', 'consecutiveFailures', 'nextAttemptAt', 'fallbacks', 'wakeCount', 'pendingWake', 'pauses', 'idle', 'nap', 'discovery', 'instances', 'hibernation', 'backends',
  'ignoredTargets', 'recommendations', 'settings', 'settingsFrom', 'type', 'stats'];

test('a standalone status: its signals with their levels, the nap estimate from them, its backends; no route, rule, target, holder or list', async () => {
  // CPU over at 09:20 (the window's points are 07:50 to 09:45): under since 09:25.
  const s = setup({ metrics: { cpu: (t) => (t === Date.UTC(2026, 10, 23, 9, 20) ? 40 : 1) }, cfg: { idleNetworkBytes: 1000, inherits: ['idleMinutes', 'wakeTimeoutSeconds', 'idleCpuPercent', 'idleMetric'] } });
  await s.store.putRouterSettings({ defaults: { idleCpuPercent: 10 }, by: 'ops', at: 1 });
  const status = await s.handler({ action: 'status', workloadId: ID });
  const own = Object.keys(status).filter((k) => !STATUS_KEYS.includes(k));
  assert.deepEqual(Object.keys(status).filter((k) => STATUS_KEYS.includes(k)), STATUS_KEYS);
  // The rest is the schedule's view, as for an HTTP workload.
  assert.deepEqual(own, ['schedule', 'next', 'maintenanceDue', 'joinMinutes', 'joinFrom', 'joinInherited']);
  assert.deepEqual([status.kind, status.resourceArn, status.discovery], ['standalone', ARNS.instance, 'standalone']);
  assert.deepEqual(status.idle, [
    { signal: 'cpu', below: 10, value: 1, underSince: '2026-11-23T09:25:00.000Z', applies: true, from: 'router' },
    { signal: 'network', below: 1000, value: null, underSince: null, applies: true, from: 'workload' },
    { signal: 'metric', below: null, value: null, underSince: null, applies: false, reason: 'off', from: 'default' },
  ]);
  // Its network has no point: no estimate.
  assert.equal(status.nap, null);
  assert.deepEqual(status.backends, [{ kind: 'instance', id: 'i-0aaa', status: 'running' }]);
  assert.deepEqual(status.settings, { idleMinutes: 120, wakeTimeoutSeconds: 600, idleCpuPercent: 10, idleNetworkBytes: 1000, idleMetric: 'off' });
  assert.deepEqual(Object.keys(status.stats ?? {}).filter((k) => ['today', 'total'].includes(k)).map((k) => Object.keys(status.stats[k])), [['wakes'], ['wakes']]);
  assert.deepEqual(s.elb.calls, []);
});

test('the nap estimate of a standalone status: the first check whose window finds every signal under, its awake time included', async () => {
  const s = setup({ metrics: { cpu: (t) => (t === Date.UTC(2026, 10, 23, 9, 20) ? 40 : 1) } });
  const { nap } = await s.handler({ action: 'status', workloadId: ID });
  // Under since 09:25: a window starting there ends at 11:25, read 10 minutes later.
  assert.deepEqual(nap, { eligibleAt: '2026-11-23T11:35:00.000Z', latestAt: '2026-11-23T11:40:00.000Z', inSeconds: 95 * 60 });
  const recent = setup({ run: { state: STATES.AWAKE, awakeSince: Date.UTC(2026, 10, 23, 9, 2) } });
  assert.deepEqual((await recent.handler({ action: 'status', workloadId: ID })).nap.eligibleAt, '2026-11-23T11:15:00.000Z');
  const asleep = setup({ state: 'stopped' });
  assert.equal((await asleep.handler({ action: 'status', workloadId: ID })).nap, null);
});

test('refused for a standalone workload: ensure-awake, the waiting page, a pause\'s exclusion by target group, a nap window\'s wake', async () => {
  const s = setup();
  const refusal = (message) => ({ refused: { code: 'unsupported', message } });
  assert.deepEqual(await s.handler({ action: 'ensure-awake', workloadId: ID, refusals: true }), refusal(`workload ${ID} is a standalone workload: it has no route to repair`));
  await assert.rejects(s.handler({ action: 'ensure-awake', workloadId: ID }), { message: `workload ${ID} is a standalone workload: it has no route to repair` });
  for (const op of ['get', 'put', 'delete']) {
    assert.deepEqual(await s.handler({ action: 'waiting-page', op, workloadId: ID, page: {}, by: 'ana', refusals: true }), refusal(`workload ${ID} is a standalone workload: it has no waiting page`), op);
  }
  assert.deepEqual(await s.handler({ action: 'pause', workloadId: ID, by: 'ops', reason: 'x', exclusionId: 'e1', targetGroupArn: 'arn:aws:elasticloadbalancing:eu-west-1:111122223333:targetgroup/x/1', refusals: true }),
    refusal(`workload ${ID} is a standalone workload: it has no target group to exclude`));
  const schedule = (wake) => ({ timeZone: 'UTC', windows: [{ kind: 'awake', days: ['mon'], start: '08:00', end: '18:00' }, { kind: 'nap', days: ['sat'], start: '00:00', end: '23:00', ...(wake ? { wake } : {}) }] });
  assert.deepEqual(await s.handler({ action: 'schedule', workloadId: ID, schedule: schedule('header'), by: 'ana' }),
    { problems: ['windows[1].wake: a standalone workload has no waiting page: nothing arrives to wake it in a nap window'] });
  assert.equal((await s.handler({ action: 'schedule', workloadId: ID, schedule: schedule(), by: 'ana' })).schedule.windows.length, 2);
  assert.deepEqual(s.elb.calls, []);
});

test('a standalone workload is reported to the manager once onboarded (Workload listed), and its nap and wake events carry what HTTP ones do', async () => {
  const listed = [];
  const changes = [];
  const publisher = { enabled: true, checked: async () => {}, stateChanged: async (c) => { changes.push(c); }, listed: async (l) => { listed.push(l); } };
  const s = setup({ publisher });
  assert.deepEqual(await s.handler({ action: 'report', workloadId: ID }), { reported: true });
  assert.deepEqual([listed.length, listed[0].workload.kind, listed[0].workload.resourceArn, 'url' in listed[0].workload], [1, 'standalone', ARNS.instance, false]);
  await s.handler({ action: 'nap', workloadId: ID });
  const asleep = s.changes.find((c) => c.to === STATES.ASLEEP);
  assert.deepEqual(asleep.stopped, [{ kind: 'ec2', type: 't3.medium', count: 1, os: 'Linux' }]);
  s.store.state.run = { ...s.store.state.run, state: STATES.WAKING, wakeId: 'w9', wakeStartedAt: s.clock.now() };
  await s.handler({ action: 'wake', workloadId: ID, wakeId: 'w9' });
  assert.equal(typeof s.changes.find((c) => c.to === STATES.AWAKE).durationMs, 'number');
  // The check's report too.
  await s.handler({ action: 'check' });
  assert.deepEqual(s.elb.calls, []);
});

test('a standalone workload written by Terraform: its idle settings are changed in its workload module, named by their variables', async () => {
  const s = setup({ cfg: { source: undefined } });
  for (const [key, variable] of [['idleCpuPercent', 'idle_cpu_percent'], ['idleNetworkBytes', 'idle_network_bytes'], ['idleMetric', 'idle_metric'], ['idleMinutes', 'idle_minutes']]) {
    assert.deepEqual(await s.handler({ action: 'settings', workloadId: ID, settings: { [key]: 'off' }, by: 'ana', refusals: true }),
      { refused: { code: 'conflict', message: `workload ${ID} was written by Terraform: set ${variable} in its workload module` } }, key);
  }
});

// --- The final review's fix wave (findings-final-1.md) -------------------------------------------------------------------

test('final review, Important 1: a person\'s nap of a busy workload, delivered 2 minutes later, naps it: only an idle nap is read again', async () => {
  const s = setup({ metrics: { cpu: () => 60 } });
  assert.deepEqual(await s.handler({ action: 'request-nap', workloadId: ID, by: 'ana' }), { requested: true });
  s.clock.advance(2 * MINUTE);
  await s.deliver(s.queued[0]);
  assert.equal(s.store.state.run.state, STATES.ASLEEP);
  assert.equal(s.cloudwatch.calls.length, 0, 'not read');
  assert.deepEqual(s.causes()[0], [STATES.NAPPING, 'manager']);
});

test('final review, Important 1: a queued idle nap is not decided on settings levels that cannot be read', async () => {
  const s = setup();
  await s.handler({ action: 'check' });
  // A new instance, its levels never read: unreadable.
  const handler = createController({
    store: s.store, ec2: s.ec2, elbv2: s.elb.client, cloudwatch: s.cloudwatch, autoscaling: s.autoscaling, ecs: s.ecs, tagging: undefined, appscaling: fakeAppScaling(), rds: s.rds,
    invokeSelf: async () => {}, queueWork: async () => {}, now: s.clock.now, sleep: s.clock.sleep, newId: () => 'w1', log: { info() {}, warn() {}, error() {} }, router: { name: 'dmt-dev' },
  });
  s.store.getRouterSettings = async () => { throw new Error('ThrottlingException'); };
  s.clock.advance(2 * MINUTE);
  await handler({ Records: [{ messageId: 'm', eventSource: 'aws:sqs', body: JSON.stringify(s.queued[0]) }] });
  assert.equal(s.store.state.run.state, STATES.AWAKE);
});

test('final review, Minor 1: a failed nap shows no next attempt (only a failed wake is retried)', async () => {
  const s = setup({ run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 9, 58), consecutiveFailures: 1, failure: JSON.stringify({ kind: 'unknown', step: 'nap', message: 'x' }) } });
  s.ecs.state.services = [];
  const status = await s.handler({ action: 'status', workloadId: ID });
  assert.equal(status.nextAttemptAt, null);
  const { workloads: [row] } = await s.handler({ action: 'list' });
  assert.equal(row.nextAttemptAt, null);
  s.store.state.run.failure = JSON.stringify({ kind: 'timeout', step: 'wake', message: 'x' });
  assert.equal((await s.handler({ action: 'status', workloadId: ID })).nextAttemptAt, '2026-11-23T09:59:00.000Z');
});

test('final review, Minor 2: resourceMissing is in the row and the status, after backends, only while the resource is missing', async () => {
  const s = setup();
  s.ec2.state.tags['i-0aaa'] = {};
  await s.handler({ action: 'check' });
  const { workloads: [row] } = await s.handler({ action: 'list' });
  assert.deepEqual(Object.keys(row).slice(Object.keys(row).indexOf('backends'), Object.keys(row).indexOf('backends') + 3), ['backends', 'resourceMissing', 'pauses']);
  assert.equal(row.resourceMissing, true);
  const status = await s.handler({ action: 'status', workloadId: ID });
  assert.deepEqual(Object.keys(status).slice(Object.keys(status).indexOf('backends'), Object.keys(status).indexOf('backends') + 3), ['backends', 'resourceMissing', 'ignoredTargets']);
  assert.equal(status.resourceMissing, true);
});

test('final review, Minor 7: a settings change of an idle signal or the idle window clears idleNotBefore; another one keeps it', async () => {
  const s = setup({ run: { state: STATES.AWAKE, awakeSince: Date.UTC(2026, 10, 23, 0), idleNotBefore: Date.UTC(2026, 10, 24) } });
  await s.handler({ action: 'settings', workloadId: ID, settings: { hibernate: false }, by: 'ana' });
  assert.equal(s.store.state.run.idleNotBefore, Date.UTC(2026, 10, 24));
  for (const settings of [{ idleCpuPercent: 10 }, { idleMinutes: 60 }, { idleMetric: null }]) {
    s.store.state.run.idleNotBefore = Date.UTC(2026, 10, 24);
    await s.handler({ action: 'settings', workloadId: ID, settings, by: 'ana' });
    assert.equal('idleNotBefore' in s.store.state.run, false, JSON.stringify(settings));
  }
  assert.deepEqual(s.elb.calls, []);
});

// --- The final review of the router, plan 5 (findings-final-router-1.md): the same rules on AWS --------------------------------

const wakeFailure = (kind = 'timeout') => JSON.stringify({ kind, step: 'wake', message: 'x' });
const refusedStop = () => Object.assign(new Error('You are not authorized to perform this operation.'), { name: 'UnauthorizedOperation' });

test('final review (plan 5), I1 and I2: a person\'s nap whose release fails writes a nap\'s failure: never woken again, the release tried once an idle window', async () => {
  const s = setup();
  s.store.state.run = { state: STATES.FAILED, failedAt: s.clock.now() - MINUTE, consecutiveFailures: 1, failure: wakeFailure() };
  s.ec2.stopInstances = async () => { throw refusedStop(); };
  assert.deepEqual(await s.handler({ action: 'request-nap', workloadId: ID, by: 'ana' }), { requested: true });
  // Recorded, not thrown past the queue (M9): the message is done.
  assert.deepEqual(await s.deliver(s.queued.shift()), { batchItemFailures: [] });
  const run = s.store.state.run;
  assert.deepEqual([run.state, JSON.parse(run.failure).step, JSON.parse(run.failure).kind, run.failedAt, run.consecutiveFailures, 'napRequestedAt' in run],
    [STATES.FAILED, 'nap', 'permission', s.clock.now(), 2, false]);
  assert.equal(s.logged('ReleaseFailed').length, 1);
  // 130 minutes of checks, the built-in idleMinutes 120 among them, each release asked delivered: no wake, one release, at its idle
  // window, refused again and recorded again.
  const released = [];
  for (let m = 0; m < 26; m += 1) {
    s.clock.advance(5 * MINUTE);
    await s.handler({ action: 'check' });
    for (const message of s.queued.splice(0)) {
      released.push(s.clock.now());
      await s.deliver(message);
    }
  }
  assert.deepEqual(s.causes().filter(([to]) => to === STATES.WAKING), []);
  assert.deepEqual(released, [Date.UTC(2026, 10, 23, 12, 0)]);
  assert.deepEqual([s.store.state.run.consecutiveFailures, s.store.state.run.failedAt, s.logged('ReleaseFailed').length], [3, released[0], 2]);
  assert.deepEqual(s.elb.calls, []);
});

test('final review (plan 5), I1, M1, M10: a nap request wins over a due retry; its release is journaled as the person\'s and clears the failure', async () => {
  const s = setup({ state: 'stopped' });
  s.store.state.run = { state: STATES.FAILED, failedAt: s.clock.now(), consecutiveFailures: 1, failure: wakeFailure('capacity') };
  assert.deepEqual(await s.handler({ action: 'request-nap', workloadId: ID, by: 'ana' }), { requested: true });
  s.clock.advance(61_000);
  assert.deepEqual(await s.handler({ action: 'check' }), [{ workloadId: ID, state: STATES.FAILED }]);
  const { workloads: [held] } = await s.handler({ action: 'list' });
  assert.equal(held.nextAttemptAt, null, 'no retry is coming');
  await s.deliver(s.queued.find((m) => m.action === 'nap'));
  assert.deepEqual(s.causes(), [[STATES.ASLEEP, 'manager']]);
  assert.equal(s.changes.at(-1).by, 'ana');
  const run = s.store.state.run;
  assert.deepEqual(['failure', 'consecutiveFailures', 'napRequestedAt'].filter((key) => key in run), []);
  const { workloads: [row] } = await s.handler({ action: 'list' });
  assert.deepEqual([row.state, row.failure, row.consecutiveFailures], [STATES.ASLEEP, null, 0]);
  assert.deepEqual(s.elb.calls, []);
});

test('a failed standalone workload\'s release names what it stopped in its ASLEEP event, the check\'s and a person\'s, as its nap does', async () => {
  const failed = (s) => ({ state: STATES.FAILED, failedAt: s.clock.now() - 121 * MINUTE, consecutiveFailures: 1, failure: JSON.stringify({ kind: 'unknown', step: 'nap', message: 'x' }) });
  const s = setup();
  s.store.state.run = failed(s);
  assert.deepEqual(await s.handler({ action: 'release', workloadId: ID }), { state: STATES.ASLEEP });
  assert.deepEqual([s.causes(), s.changes[0].stopped], [[[STATES.ASLEEP, 'failed-released']], [{ kind: 'ec2', type: 't3.medium', count: 1, os: 'Linux' }]]);
  const asked = setup();
  asked.store.state.run = failed(asked);
  await asked.handler({ action: 'request-nap', workloadId: ID, by: 'ana' });
  await asked.deliver(asked.queued[0]);
  assert.deepEqual([asked.causes(), asked.changes[0].stopped], [[[STATES.ASLEEP, 'manager']], [{ kind: 'ec2', type: 't3.medium', count: 1, os: 'Linux' }]]);
});

test('a failed standalone workload\'s release that finds its group already at 0 names no stopped items: the event has no empty list', async () => {
  const s = setup({ kind: 'asg', state: 'stopped' });
  s.store.state.run = { state: STATES.FAILED, failedAt: s.clock.now() - 121 * MINUTE, consecutiveFailures: 1, failure: JSON.stringify({ kind: 'timeout', step: 'nap', message: 'x' }) };
  assert.deepEqual(await s.handler({ action: 'release', workloadId: ID }), { state: STATES.ASLEEP });
  assert.deepEqual([s.causes(), 'stopped' in s.changes[0]], [[[STATES.ASLEEP, 'failed-released']], false]);
});

test('final review (plan 5), M9: only a person\'s nap releases a failed workload; a nap no one asked is skipped', async () => {
  const s = setup({ state: 'stopped', run: { state: STATES.FAILED, failedAt: Date.UTC(2026, 10, 23, 9, 59), consecutiveFailures: 1, failure: wakeFailure() } });
  assert.deepEqual(await s.handler({ action: 'nap', workloadId: ID }), { state: 'SKIPPED', reason: 'not awake (FAILED)' });
  assert.equal(s.store.state.run.state, STATES.FAILED);
  assert.deepEqual(await s.handler({ action: 'nap', workloadId: ID, by: 'ana' }), { state: STATES.ASLEEP });
  assert.deepEqual(s.causes(), [[STATES.ASLEEP, 'manager']]);
});

test('final review (plan 5), M2: nextAttemptAt only while the check will retry then: none while a pause, a nap window, the levels or the resource hold it', async () => {
  const at = Date.UTC(2026, 10, 23, 9, 0);
  const failed = { state: STATES.FAILED, failedAt: at, consecutiveFailures: 1, failure: wakeFailure() };
  const shown = async (s) => [(await s.handler({ action: 'list' })).workloads[0].nextAttemptAt, (await s.handler({ action: 'status', workloadId: ID })).nextAttemptAt];
  const due = new Date(at + MINUTE).toISOString();
  // Nothing holds it: the backoff's time.
  const free = setup({ state: 'stopped', run: { ...failed } });
  assert.deepEqual(await shown(free), [due, due]);
  // A keepAsleep pause: none, at once.
  const paused = setup({ state: 'stopped', run: { ...failed } });
  await paused.store.putPause(ID, { by: 'ops', at: paused.clock.now(), keepAsleep: true });
  assert.deepEqual(await shown(paused), [null, null]);
  // A nap window: none once a check found it held; the retry when it ends.
  const windowed = setup({ state: 'stopped', run: { ...failed } });
  windowed.store.state.schedules[ID] = { timeZone: 'UTC', windows: [{ kind: 'nap', days: ['mon'], start: '09:00', end: '18:00' }], by: 'ops', at: Date.UTC(2026, 10, 20) };
  assert.equal((await windowed.handler({ action: 'check' }))[0].retry, 'held');
  assert.deepEqual(await shown(windowed), [null, null]);
  // Levels it cannot read: none once a check found them so.
  const unread = setup({ state: 'stopped', run: { ...failed } });
  unread.store.getRouterSettings = async () => { throw new Error('ThrottlingException'); };
  // A new instance, its levels never read (the first one's are in its memory): unreadable.
  const fresh = createController({
    store: unread.store, ec2: unread.ec2, elbv2: unread.elb.client, cloudwatch: unread.cloudwatch, autoscaling: unread.autoscaling, ecs: unread.ecs, tagging: undefined, appscaling: fakeAppScaling(), rds: unread.rds,
    invokeSelf: async () => {}, queueWork: async () => {}, now: unread.clock.now, sleep: unread.clock.sleep, newId: () => 'w1', log: { info() {}, warn() {}, error() {} }, router: { name: 'dmt-dev' },
  });
  assert.equal((await fresh({ action: 'check' }))[0].settings, 'unreadable');
  assert.deepEqual(await shown(unread), [null, null]);
  // The resource missing: none.
  const missing = setup({ state: 'stopped', run: { ...failed, resourceMissing: true } });
  assert.deepEqual(await shown(missing), [null, null]);
  // A later failure is not held by an earlier one's hold.
  windowed.store.state.run = { ...windowed.store.state.run, failedAt: at + 30 * MINUTE };
  delete windowed.store.state.schedules[ID];
  assert.deepEqual(await shown(windowed), [new Date(at + 31 * MINUTE).toISOString(), new Date(at + 31 * MINUTE).toISOString()]);
});

test('final review (plan 5), M7: the shared check rules export only what the routers use', async () => {
  const shared = await import('../src/lib/standalone-check.mjs');
  assert.equal('idleNotBeforeOf' in shared, false);
});

test('a standalone workload\'s fallback instance types: set by the settings action as at its onboarding, shown by its status while it has some', async () => {
  const s = setup({ state: 'stopped' });
  assert.equal('fallbackInstanceTypes' in await s.handler({ action: 'status', workloadId: ID }), false);
  const set = await s.handler({ action: 'settings', workloadId: ID, settings: { fallbackInstanceTypes: ['t3a.medium'] }, by: 'ana' });
  assert.deepEqual([set.settings, set.hibernation.from], [{ fallbackInstanceTypes: ['t3a.medium'] }, 'fallback-types']);
  assert.deepEqual((await s.store.getConfig(ID)).fallbackInstanceTypes, ['t3a.medium']);
  const status = await s.handler({ action: 'status', workloadId: ID });
  assert.deepEqual(status.fallbackInstanceTypes, ['t3a.medium']);
  // After `fallbacks`, the types in use.
  assert.equal(Object.keys(status).indexOf('fallbackInstanceTypes'), Object.keys(status).indexOf('fallbacks') + 1);
  assert.deepEqual(await s.handler({ action: 'settings', workloadId: ID, settings: { fallbackInstanceTypes: 'x' }, by: 'ana' }),
    { problems: ['settings: fallbackInstanceTypes: must be a list of at most 5 EC2 instance types, such as t3a.medium'] });
  await s.handler({ action: 'settings', workloadId: ID, settings: { fallbackInstanceTypes: [] }, by: 'ana' });
  assert.equal('fallbackInstanceTypes' in await s.store.getConfig(ID), false);
});
