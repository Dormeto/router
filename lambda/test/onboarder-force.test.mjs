// A forced offboarding (`force: true`, the boolean): a workload that is down (ASLEEP, FAILED) is offboarded as it is. Everything the
// onboarding added goes, as for an awake one; its backends stay down, and the answer names them from the run's record, `left`, with
// what their owner puts back, `notGivenBack`, in Google Cloud's field names. A wake or a nap in flight is refused even so; without
// `force` nothing changes. The Kubernetes cases are in onboarding-k8s.test.mjs, the check's in controller.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOnboarding, workloadIdOf } from '../src/lib/onboarding.mjs';
import { OFFBOARD_HOLD_MS, beingOffboarded, busyText, keptText, leftDown, putBack } from '../src/lib/forced-offboard.mjs';
import { SCALING_PROCESSES, wakeSizeOf } from '../src/lib/backends.mjs';
import { KEDA_PAUSE } from '../src/lib/kubernetes.mjs';
import { Refusal } from '../src/lib/refusal.mjs';
import { WAKER_ARN, fakeAccount } from './account-fake.mjs';

const NOW = 1_791_158_400_000;
const WORKLOAD = 'dormeto:workload';
const SERVICE = 'arn:aws:ecs:eu-west-1:111122223333:service/shop/shop-svc';
const CLUSTER = 'arn:aws:ecs:eu-west-1:111122223333:cluster/shop';

// What the nap recorded of each kind of backend (lib/backends.mjs's toRecord), the item the answer names it by, and its sentence.
const KINDS = {
  instance: {
    record: { kind: 'instance', id: 'i-0aaa' },
    left: { kind: 'instance', id: 'i-0aaa' },
    sentence: 'instance i-0aaa is stopped: start it',
  },
  asg: {
    record: { kind: 'asg', name: 'shop-asg', min: 1, max: 4, desired: 2 },
    left: { kind: 'asg', id: 'shop-asg', name: 'shop-asg', min: 1, max: 4, desired: 2 },
    sentence: 'Auto Scaling group shop-asg is at 0 instances, its processes AlarmNotification, ScheduledActions and AZRebalance suspended: set its minimum size back to 1 and its desired capacity to 2, and resume these processes',
  },
  ecs: {
    record: { kind: 'ecs', id: SERVICE, cluster: CLUSTER, desired: 2, scalable: { min: 1, max: 6 } },
    left: { kind: 'ecs', id: SERVICE, cluster: CLUSTER, desired: 2, scalable: { min: 1, max: 6 } },
    sentence: 'ECS service shop/shop-svc is at 0 tasks, its scalable target at a minimum of 0 with its scaling suspended: set its desired count back to 2 and the target\'s minimum to 1, and resume its scaling',
  },
};
const DATABASE = { record: { kind: 'rds-instance', id: 'shop-db' }, left: { kind: 'rds-instance', id: 'shop-db' }, sentence: 'RDS instance shop-db is stopped: start it' };

// A customer's shop: a backend behind a target group, two rules forwarding to it, and a companion database when asked.
function setup({ backend = 'instance', database = false } = {}) {
  const a = fakeAccount();
  const tg = a.customer.targetGroup('shop-app', { type: backend === 'ecs' ? 'ip' : 'instance', targets: backend === 'instance' ? [{ Id: 'i-0aaa' }] : backend === 'asg' ? [{ Id: 'i-0bbb' }] : [] });
  if (backend === 'instance') a.customer.instance('i-0aaa', { tags: { Name: 'shop' } });
  if (backend === 'asg') {
    a.customer.instance('i-0bbb', { tags: { 'aws:autoscaling:groupName': 'shop-asg' } });
    a.customer.group('shop-asg', { targetGroups: [tg], instances: ['i-0bbb'] });
  }
  if (backend === 'ecs') a.customer.service('shop-svc', { targetGroups: [tg] });
  const db = database ? a.customer.database('rds-instance', 'shop-db') : null;
  const main = a.customer.rule(10, tg, { host: 'shop.example.com' });
  const statics = a.customer.rule(11, tg, { host: 'static.example.com' });
  const logs = [];
  const onboarding = createOnboarding({
    elbv2: a.elbv2, ec2: a.ec2, autoscaling: a.autoscaling, ecs: a.ecs, rds: a.rds, lambda: a.lambda, store: a.store,
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: WAKER_ARN },
    now: () => NOW, sleep: async () => {}, log: { info: (e, d) => logs.push(['info', e, d]), warn: (e, d) => logs.push(['warn', e, d]), error: (e, d) => logs.push(['error', e, d]) },
  });
  return { a, tg, db, main, statics, onboarding, logs };
}

// The shop onboarded, then down: its run as a nap (or a failure) left it.
async function down(s, { state = 'ASLEEP', records, run = {} } = {}) {
  await s.onboarding.onboard({ workloadId: 'shop', targetGroupArn: s.tg, ...(s.db ? { databases: [{ kind: 'rds-instance', id: 'shop-db' }] } : {}), by: 'ops' });
  s.a.items.set('shop/RUN', { state, version: 3, holders: 0, wakeCount: 1, ...(records ? { napBackends: JSON.stringify(records) } : {}), ...run });
  s.a.state.calls.length = 0;
}
const weights = (a, rule) => a.state.rules.get(rule).actions[0].ForwardConfig.TargetGroups.map((g) => [a.state.targetGroups.get(g.TargetGroupArn)?.name, g.Weight]);
// The shadow rules of the onboarding: they carry the switch, above the customer's rules.
const shadows = (a) => [...a.state.rules.values()].filter((r) => r.tags['dormeto:shadows']);
// The steps of a plain offboarding (no `alb-<id>` statement of a router before 0.20.0 to remove).
const PLAIN_STEPS = [['restore rules', 'done'], ['waker target group', 'done'], ['invoke permission', 'skipped'], ['untag backends', 'done'], ['workload configuration', 'done']];
// Nothing of the onboarding is left: no shadow, the rules forward to the application alone, no waker target group, no stored item.
function assertGone(s) {
  assert.deepEqual(shadows(s.a), []);
  for (const rule of [s.main, s.statics]) {
    assert.deepEqual(weights(s.a, rule), [['shop-app', 1]]);
    assert.equal(s.a.state.rules.get(rule).tags[WORKLOAD], undefined);
  }
  assert.ok(![...s.a.state.targetGroups.values()].some((g) => g.name === 'dmt-dev-shop'));
  assert.deepEqual([...s.a.items.keys()], []);
}

for (const [backend, kind] of Object.entries(KINDS)) {
  test(`force offboards an asleep workload whose backend is ${backend}: what the onboarding added goes, the backend and the database stay down and are named with what to put back`, async () => {
    const s = setup({ backend, database: true });
    await down(s, { records: [kind.record, DATABASE.record] });
    const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
    assert.deepEqual(answer.steps.map((x) => [x.name, x.status]), PLAIN_STEPS);
    assert.deepEqual(Object.keys(answer), ['steps', 'left', 'notGivenBack']);
    assert.deepEqual(answer.left, [kind.left, DATABASE.left]);
    assert.deepEqual(answer.notGivenBack, [kind.sentence, DATABASE.sentence]);
    assertGone(s);
    assert.deepEqual(s.a.state.databases.get(s.db).tags, {});
    // The onboarder's role starts nothing: the fake account has no call that starts, sizes or resumes, and none was tried.
    assert.deepEqual(s.a.state.calls.filter((c) => /^(start|update|resume|register(?!Targets)|run|reboot)/.test(c)), []);
    const [level, , said] = s.logs.find(([, event]) => event === 'Offboarded');
    assert.equal(level, 'warn');
    assert.deepEqual([said.workloadId, said.by, said.force], ['shop', 'ops', true]);
    assert.deepEqual(said.left, [kind.sentence, DATABASE.sentence].map((x) => x.split(' is ')[0]));
  });
}

test('force offboards a failed workload too, names a hibernated instance as such, and the instances still on a fallback type', async () => {
  const s = setup();
  await down(s, {
    state: 'FAILED', records: [KINDS.instance.record],
    run: { failedAt: NOW - 60_000, hibernated: JSON.stringify({ ids: ['i-0aaa'], at: NOW - 3_600_000 }), instanceTypes: JSON.stringify({ 'i-0aaa': { from: 't3.medium', to: 't3a.medium' } }) },
  });
  const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.deepEqual(answer.left, [{ kind: 'instance', id: 'i-0aaa', hibernated: true }]);
  assert.deepEqual(answer.notGivenBack, ['instance i-0aaa is stopped, hibernated: start it']);
  assert.deepEqual(answer.fallbacks, [{ instance: 'i-0aaa', from: 't3.medium', to: 't3a.medium' }]);
  assertGone(s);
});

test('a run from a router that recorded instance ids only (napInstances) names its instances', async () => {
  const s = setup();
  await down(s, { run: { napInstances: JSON.stringify(['i-0aaa']) } });
  const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.deepEqual([answer.left, answer.notGivenBack], [[KINDS.instance.left], [KINDS.instance.sentence]]);
});

for (const [name, run, said] of [
  ['has no record of what its nap stopped', {}, 'what the nap of shop stopped is not recorded: see which of its backends and databases run, and at which size'],
  ['has a record that cannot be read', { napBackends: '[{"kind":' }, 'what the nap of shop stopped is not recorded (its record cannot be read): see which of its backends and databases run, and at which size'],
  ['has a record that is no list', { napBackends: '{"kind":"instance"}' }, 'what the nap of shop stopped is not recorded (its record cannot be read): see which of its backends and databases run, and at which size'],
]) {
  test(`force offboards a workload whose run ${name}, and says what it could not name`, async () => {
    const s = setup();
    await down(s, { run });
    const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
    assert.deepEqual(answer.steps.map((x) => [x.name, x.status]), PLAIN_STEPS);
    assert.deepEqual([answer.left, answer.notGivenBack], [[], [said]]);
    assertGone(s);
  });
}

test('without force, a workload that is not awake is refused in the words of before, whatever else the request carries', async () => {
  for (const state of ['ASLEEP', 'FAILED', 'NAPPING', 'WAKING']) {
    for (const force of [undefined, false, 'true', 1, 'yes', {}]) {
      const s = setup();
      await down(s, { state, records: [KINDS.instance.record] });
      await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', ...(force === undefined ? {} : { force }) }), (err) => {
        assert.ok(err instanceof Refusal);
        assert.deepEqual([err.code, err.message], ['conflict', `cannot offboard shop: it is ${state}, wake it first`], `${state}, force ${JSON.stringify(force)}`);
        return true;
      });
      assert.notEqual(await s.a.store.getConfig('shop'), null);
      assert.equal(s.a.items.get('shop/RUN').offboardingAt, undefined);
    }
  }
});

test('a workload Terraform wrote is refused with force as without', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  delete s.a.items.get('shop/CFG').source;
  for (const force of [true, undefined]) {
    await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force }), (err) => {
      assert.deepEqual([err instanceof Refusal, err.code, err.message], [true, 'conflict', 'cannot offboard shop: written by Terraform, remove its workload module instead']);
      return true;
    });
  }
  assert.deepEqual(s.a.state.calls, []);
});

test('a forced offboarding of an awake workload is a plain one: its steps alone, nothing left, no claim on its run', async () => {
  const s = setup({ database: true });
  await s.onboarding.onboard({ workloadId: 'shop', targetGroupArn: s.tg, databases: [{ kind: 'rds-instance', id: 'shop-db' }], by: 'ops' });
  s.a.state.calls.length = 0;
  const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.deepEqual(Object.keys(answer), ['steps']);
  assert.deepEqual(answer.steps.map((x) => [x.name, x.status]), PLAIN_STEPS);
  assert.ok(!s.a.state.calls.includes('transition'));
  assert.deepEqual(s.logs.filter(([, event]) => event === 'Offboarded').map(([level, , d]) => [level, d.force]), [['info', undefined]]);
  assertGone(s);
});

for (const state of ['WAKING', 'NAPPING']) {
  test(`a workload that is ${state} is refused even with force: its transition would run over the offboarding; nothing is removed, and it stays paused for offboarding`, async () => {
    const s = setup();
    await down(s, { state, records: [KINDS.instance.record] });
    const message = `cannot offboard shop: it is ${state}, try again once it is done`;
    assert.equal(busyText('shop', state), message);
    await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), (err) => {
      assert.deepEqual([err instanceof Refusal, err.code, err.message], [true, 'conflict', message]);
      return true;
    });
    assert.deepEqual(await s.onboarding.act({ action: 'offboard', workloadId: 'shop', by: 'ops', force: true, refusals: true }), { refused: { code: 'conflict', message } });
    assert.deepEqual(s.a.state.calls.filter((c) => !c.startsWith('describe') && c !== 'putPause'), []);
    assert.equal(s.a.items.get('shop/PAUSE').reason, 'offboarding');
    assert.equal(s.a.items.get('shop/RUN').offboardingAt, undefined);
    assert.equal(shadows(s.a).length, 2);
    assert.ok([...s.a.state.targetGroups.values()].some((g) => g.name === 'dmt-dev-shop'));
  });
}

test('a forced offboarding claims the run before it changes anything: the check then leaves the workload alone', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  const seen = [];
  for (const method of ['deleteRule', 'modifyRule', 'removeTags', 'deleteTargetGroup']) {
    const real = s.a.elbv2[method];
    s.a.elbv2[method] = async (input) => {
      seen.push(s.a.items.get('shop/RUN')?.offboardingAt);
      return real(input);
    };
  }
  await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.ok(seen.length >= 3, `the two shadows and the waker target group: ${seen.length}`);
  assert.deepEqual([...new Set(seen)], [NOW]);
  assert.equal(beingOffboarded({ state: 'ASLEEP', offboardingAt: NOW }, NOW + OFFBOARD_HOLD_MS - 1), true);
  assert.equal(beingOffboarded({ state: 'ASLEEP', offboardingAt: NOW }, NOW + OFFBOARD_HOLD_MS), false, 'a claim nothing finished no longer holds');
  assert.equal(beingOffboarded({ state: 'ASLEEP' }, NOW), false);
  assert.equal(beingOffboarded(null, NOW), false);
  assert.equal(OFFBOARD_HOLD_MS, 600_000);
});

test('a wake that started between the read of the run and its claim refuses the forced offboarding, nothing removed', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  const pause = s.a.store.putPause;
  s.a.store.putPause = async (...args) => {
    s.a.items.get('shop/RUN').state = 'WAKING';
    return pause(...args);
  };
  await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), (err) => {
    assert.deepEqual([err instanceof Refusal, err.code, err.message], [true, 'conflict', 'cannot offboard shop: it is WAKING, try again once it is done']);
    return true;
  });
  assert.deepEqual(s.a.state.calls.filter((c) => !c.startsWith('describe')), ['putPause', 'transition']);
  // Woken by then: the same request is a plain offboarding.
  s.a.items.get('shop/RUN').state = 'AWAKE';
  assert.deepEqual(Object.keys(await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true })), ['steps']);
  assertGone(s);
});

test('a run that left the state read for another that is no transition (a failed one released) is refused once, to be asked again', async () => {
  const s = setup();
  await down(s, { state: 'FAILED', records: [KINDS.instance.record] });
  const pause = s.a.store.putPause;
  s.a.store.putPause = async (...args) => {
    s.a.items.get('shop/RUN').state = 'ASLEEP';
    s.a.store.putPause = pause;
    return pause(...args);
  };
  await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), (err) => {
    assert.deepEqual([err instanceof Refusal, err.code, err.message], [true, 'conflict', 'cannot offboard shop: it is no longer FAILED but ASLEEP, try again']);
    return true;
  });
  assert.deepEqual((await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true })).left, [KINDS.instance.left]);
});

// A refusal means nothing was changed. A wake that the last look finds once the rules, the waker target group and the tags are gone is a
// failure, in the words of an offboarding left incomplete: it says what is done already and that offboarding again finishes it.
test('a wake a request started while the instrumentation went is seen before the stored items go: the offboarding is left incomplete, never refused, and says what is done', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  const remove = s.a.elbv2.deleteTargetGroup;
  s.a.elbv2.deleteTargetGroup = async (input) => {
    s.a.items.get('shop/RUN').state = 'WAKING';
    return remove(input);
  };
  const message = 'offboard of shop incomplete: workload configuration: kept, it is WAKING: a wake started while it was offboarded; done already: restore rules, waker target group, untag backends; '
    + 'offboard it again once it is done, which finishes it';
  for (const refusals of [true, undefined]) {
    const half = refusals ? s : setup();
    if (!refusals) {
      await down(half, { records: [KINDS.instance.record] });
      const real = half.a.elbv2.deleteTargetGroup;
      half.a.elbv2.deleteTargetGroup = async (input) => {
        half.a.items.get('shop/RUN').state = 'WAKING';
        return real(input);
      };
    }
    await assert.rejects(half.onboarding.act({ action: 'offboard', workloadId: 'shop', by: 'ops', force: true, ...(refusals ? { refusals } : {}) }), (err) => {
      assert.ok(!(err instanceof Refusal), 'a failure, for every caller');
      assert.equal(err.message, message);
      return true;
    });
    assert.deepEqual(half.logs.filter(([, event]) => event === 'Refused'), []);
    assert.deepEqual(half.logs.find(([, event]) => event === 'Offboarded')[2].steps.at(-1), 'workload configuration failed');
  }
  // Half done: the instrumentation is gone, the stored items and the claim are kept.
  assert.deepEqual(shadows(s.a), []);
  assert.ok(![...s.a.state.targetGroups.values()].some((g) => g.name === 'dmt-dev-shop'));
  assert.notEqual(await s.a.store.getConfig('shop'), null);
  assert.equal(s.a.items.get('shop/RUN').offboardingAt, NOW);
  assert.ok(!s.a.state.calls.includes('deleteWorkload'));
  // Asked again while it wakes: refused, and this time nothing was changed by the request.
  s.a.elbv2.deleteTargetGroup = remove;
  const before = s.a.state.calls.length;
  await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), (err) => {
    assert.deepEqual([err instanceof Refusal, err.message], [true, 'cannot offboard shop: it is WAKING, try again once it is done']);
    return true;
  });
  assert.deepEqual(s.a.state.calls.slice(before).filter((c) => !c.startsWith('describe')), ['putPause']);
  // Once awake, offboarding it again finishes it.
  s.a.items.get('shop/RUN').state = 'AWAKE';
  const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.deepEqual(Object.keys(answer), ['steps']);
  assertGone(s);
});

test('a wake the last look finds when the offboarding had nothing to remove is still a refusal: nothing was changed', async () => {
  const s = setup();
  s.a.customer.instance('i-0ccc');
  const { workload } = await s.onboarding.onboard({ resourceArn: 'arn:aws:ec2:eu-west-1:111122223333:instance/i-0ccc' });
  const id = workload.workloadId;
  s.a.items.set(`${id}/RUN`, { state: 'ASLEEP', version: 2, holders: 0, napBackends: JSON.stringify([{ kind: 'instance', id: 'i-0ccc' }]) });
  // Its tag removed by hand since, and nothing recorded as tagged: the untagging finds nothing to do.
  s.a.state.instances.get('i-0ccc').tags = {};
  s.a.items.get(`${id}/CFG`).tagged = [];
  const read = s.a.store.getConfig;
  s.a.store.getConfig = async (...args) => {
    // The wake starts once the offboarding is under way: seen at the last look only.
    if (s.a.items.get(`${id}/RUN`)?.offboardingAt) s.a.items.get(`${id}/RUN`).state = 'WAKING';
    return read(...args);
  };
  s.a.state.calls.length = 0;
  await assert.rejects(s.onboarding.offboard({ workloadId: id, force: true }), (err) => {
    assert.deepEqual([err instanceof Refusal, err.code, err.message], [true, 'conflict', `cannot offboard ${id}: it is WAKING, try again once it is done`]);
    return true;
  });
  assert.notEqual(await read(id), null);
  assert.equal('offboardingAt' in s.a.items.get(`${id}/RUN`), false, 'refused with nothing changed: its claim is given back');
});

test('a workload a wake brought up while the instrumentation went is offboarded with nothing named as left', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  const remove = s.a.elbv2.deleteTargetGroup;
  s.a.elbv2.deleteTargetGroup = async (input) => {
    Object.assign(s.a.items.get('shop/RUN'), { state: 'AWAKE' });
    return remove(input);
  };
  const answer = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.deepEqual(Object.keys(answer), ['steps']);
  assertGone(s);
});

test('a forced offboarding a step of which fails keeps the stored items and its claim, and names what is left when it is run again', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  s.a.state.fail.deleteTargetGroup = new Error('Throttling');
  await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), (err) => {
    assert.ok(!(err instanceof Refusal));
    assert.equal(err.message, 'offboard of shop incomplete: waker target group: Throttling');
    return true;
  });
  assert.equal(s.a.items.get('shop/RUN').offboardingAt, NOW);
  const again = await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true });
  assert.deepEqual([again.left, again.notGivenBack], [[KINDS.instance.left], [KINDS.instance.sentence]]);
  assertGone(s);
});

// --- The claim goes with an offboarding that changed nothing ----------------------------------------------------------------------------

test('a forced offboarding that fails before it changed anything gives its claim back: the workload, intact, is the check\'s again', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  // The first read of the cleaning, before any step: throttled.
  s.a.state.fail.describeTargetGroups = Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
  await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), (err) => {
    assert.deepEqual([err instanceof Refusal, err.message], [false, 'Rate exceeded']);
    return true;
  });
  assert.deepEqual(s.a.state.calls.filter((c) => !c.startsWith('describe')), ['putPause', 'transition', 'releaseOffboarding']);
  assert.equal('offboardingAt' in s.a.items.get('shop/RUN'), false);
  assert.equal(shadows(s.a).length, 2, 'intact');
  // Asked again, it goes through.
  assert.deepEqual((await s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true })).left, [KINDS.instance.left]);
});

test('the claim is given back only when it is this offboarding\'s, and a give-back that fails changes nothing of the answer: the claim then lapses by itself', async () => {
  const s = setup();
  await down(s, { records: [KINDS.instance.record] });
  // Another offboarding's claim (a newer one): left.
  s.a.items.get('shop/RUN').offboardingAt = NOW + 5;
  assert.equal(await s.a.store.releaseOffboarding('shop', NOW), false);
  assert.equal(s.a.items.get('shop/RUN').offboardingAt, NOW + 5);
  assert.equal(await s.a.store.releaseOffboarding('gone', NOW), false);
  // The give-back itself fails: the offboarding's own error is the answer, and a warning says the claim is kept.
  s.a.state.fail.describeTargetGroups = new Error('Rate exceeded');
  s.a.store.releaseOffboarding = async () => { throw new Error('slow down'); };
  await assert.rejects(s.onboarding.offboard({ workloadId: 'shop', by: 'ops', force: true }), { message: 'Rate exceeded' });
  assert.deepEqual(s.logs.filter(([, event]) => event === 'OffboardClaimKept').map(([level, , d]) => [level, d]), [['warn', { workloadId: 'shop', error: 'slow down' }]]);
  assert.equal(s.a.items.get('shop/RUN').offboardingAt, NOW);
});

// --- A standalone workload ------------------------------------------------------------------------------------------------------------

test('force offboards an asleep standalone workload: its tags and its record go, its resource and its database stay down and are named', async () => {
  const s = setup();
  s.a.customer.group('workers');
  const db = s.a.customer.database('rds-cluster', 'ledger');
  const arn = 'arn:aws:autoscaling:eu-west-1:111122223333:autoScalingGroup:0000:autoScalingGroupName/workers';
  const { workload } = await s.onboarding.onboard({ resourceArn: arn, databases: [{ kind: 'rds-cluster', id: 'ledger' }], by: 'ana' });
  assert.equal(workload.workloadId, workloadIdOf(arn));
  const records = [{ kind: 'asg', name: 'workers', min: 0, max: 3, desired: 3 }, { kind: 'rds-cluster', id: 'ledger' }];
  s.a.items.set(`${workload.workloadId}/RUN`, { state: 'ASLEEP', version: 2, holders: 0, napBackends: JSON.stringify(records) });
  await assert.rejects(s.onboarding.offboard({ workloadId: workload.workloadId }), /it is ASLEEP, wake it first/);
  const answer = await s.onboarding.offboard({ workloadId: workload.workloadId, by: 'ana', force: true });
  assert.deepEqual(answer.steps.map((x) => [x.name, x.status]), [['untag resource and databases', 'done'], ['workload configuration', 'done']]);
  assert.deepEqual(answer.left, [{ kind: 'asg', id: 'workers', name: 'workers', min: 0, max: 3, desired: 3 }, { kind: 'rds-cluster', id: 'ledger' }]);
  assert.deepEqual(answer.notGivenBack, [
    'Auto Scaling group workers is at 0 instances, its processes AlarmNotification, ScheduledActions and AZRebalance suspended: set its desired capacity back to 3, and resume these processes',
    'RDS cluster ledger is stopped: start it',
  ]);
  assert.deepEqual([s.a.state.groups.get('workers').tags, s.a.state.databases.get(db).tags], [{}, {}]);
  assert.deepEqual([...s.a.items.keys()], []);
});

test('a standalone workload that is waking or napping is refused even with force; one whose resource is gone is offboarded in any state, as before', async () => {
  const s = setup();
  s.a.customer.instance('i-0ccc');
  const { workload } = await s.onboarding.onboard({ resourceArn: 'arn:aws:ec2:eu-west-1:111122223333:instance/i-0ccc' });
  const id = workload.workloadId;
  s.a.items.set(`${id}/RUN`, { state: 'WAKING', version: 2, holders: 0, napBackends: JSON.stringify([{ kind: 'instance', id: 'i-0ccc' }]) });
  await assert.rejects(s.onboarding.offboard({ workloadId: id, force: true }), { message: `cannot offboard ${id}: it is WAKING, try again once it is done` });
  s.a.items.get(`${id}/RUN`).resourceMissing = true;
  assert.deepEqual(Object.keys(await s.onboarding.offboard({ workloadId: id, force: true })), ['steps']);
  assert.deepEqual([...s.a.items.keys()], []);
});

// --- What the answer says, one backend at a time ---------------------------------------------------------------------------------------

test('each kind of backend is named by its record and one sentence saying what its owner puts back', () => {
  const k8s = { kind: 'k8s', id: 'eks-demo/demo/Deployment/web', cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 2, keda: null };
  const run = {
    state: 'ASLEEP',
    napBackends: JSON.stringify([
      KINDS.instance.record, { kind: 'instance', id: 'i-0hib' }, KINDS.asg.record, KINDS.ecs.record, { kind: 'ecs', id: SERVICE.replace('shop-svc', 'jobs'), cluster: CLUSTER, desired: 1, scalable: null },
      k8s, { ...k8s, id: 'eks-demo/demo/StatefulSet/db', owner: { kind: 'StatefulSet', name: 'db' }, replicas: 0, keda: { name: 'db-scaler', paused: null } },
      { ...k8s, id: 'eks-demo/demo/Deployment/api', owner: { kind: 'Deployment', name: 'api' }, replicas: 3, keda: { name: 'api-scaler', paused: '5' } },
      { ...k8s, id: 'eks-demo/demo/Deployment/given', owner: { kind: 'Deployment', name: 'given' } },
      DATABASE.record, { kind: 'rds-cluster', id: 'ledger' }, { kind: 'lambda', id: 'fn' },
    ]),
    hibernated: JSON.stringify({ ids: ['i-0hib'], at: NOW }),
  };
  const { left, notGivenBack, fallbacks } = leftDown(run, { workloadId: 'shop', given: ['eks-demo/demo/Deployment/given'] });
  assert.deepEqual(fallbacks, []);
  assert.deepEqual(left.map((item) => `${item.kind} ${item.id}`), [
    'instance i-0aaa', 'instance i-0hib', 'asg shop-asg', `ecs ${SERVICE}`, `ecs ${SERVICE.replace('shop-svc', 'jobs')}`,
    'k8s eks-demo/demo/Deployment/web', 'k8s eks-demo/demo/StatefulSet/db', 'k8s eks-demo/demo/Deployment/api', 'rds-instance shop-db', 'rds-cluster ledger', 'lambda fn',
  ]);
  // A field that does not apply is absent, never null (the AWS and Google Cloud review's rule 1).
  assert.deepEqual(left[4], { kind: 'ecs', id: SERVICE.replace('shop-svc', 'jobs'), cluster: CLUSTER, desired: 1 });
  assert.deepEqual(left[5], { kind: 'k8s', id: 'eks-demo/demo/Deployment/web', cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 2 });
  assert.deepEqual(left[1], { kind: 'instance', id: 'i-0hib', hibernated: true });
  assert.deepEqual(notGivenBack, [
    KINDS.instance.sentence,
    'instance i-0hib is stopped, hibernated: start it',
    KINDS.asg.sentence,
    KINDS.ecs.sentence,
    'ECS service shop/jobs is at 0 tasks: set its desired count back to 1',
    'Deployment demo/web is at 0 replicas: scale it back to 2',
    `StatefulSet demo/db is at 0 replicas, its ScaledObject demo/db-scaler paused at 0: remove the annotation ${KEDA_PAUSE} of the ScaledObject, then scale the StatefulSet back to 1`,
    `Deployment demo/api is at 0 replicas, its ScaledObject demo/api-scaler paused at 0: set the annotation ${KEDA_PAUSE} of the ScaledObject back to 5, then scale the Deployment back to 3`,
    DATABASE.sentence,
    'RDS cluster ledger is stopped: start it',
    'lambda fn is down: start it',
  ]);
  assert.equal(notGivenBack.length, left.length, 'one sentence for each backend left');
  left.forEach((item, i) => assert.equal(putBack(item), notGivenBack[i]));
  assert.ok(KINDS.asg.sentence.includes(`${SCALING_PROCESSES.slice(0, -1).join(', ')} and ${SCALING_PROCESSES.at(-1)}`), 'the processes a nap suspends');
});

// A failed workload's release writes the sizes it reads then (the controller's release): after a wake that failed before the group
// was sized, or a nap that failed after it scaled in, the record is at 0.
test('a group or a service whose record is at 0 is never told to go back to 0: its sentence says the size is not recorded, and what a wake would set', () => {
  const PROCESSES = 'its processes AlarmNotification, ScheduledActions and AZRebalance suspended';
  const TARGET = 'its scalable target at a minimum of 0 with its scaling suspended';
  const service = (fields) => ({ kind: 'ecs', id: SERVICE, cluster: CLUSTER, ...fields });
  const cases = [
    [{ kind: 'asg', name: 'shop-asg', min: 0, max: 4, desired: 0 },
      `Auto Scaling group shop-asg is at 0 instances, ${PROCESSES}: its size before the nap is not recorded (a wake would set it to 1), so set the minimum size and the desired capacity the application needs, and resume these processes`],
    // The size its dormeto:wake-desired tag gives a wake, when the record carries it.
    [{ kind: 'asg', name: 'shop-asg', min: 0, max: 4, desired: 0, wakeDesired: 3 },
      `Auto Scaling group shop-asg is at 0 instances, ${PROCESSES}: its size before the nap is not recorded (a wake would set it to 3), so set the minimum size and the desired capacity the application needs, and resume these processes`],
    // A minimum of 0 before the nap is the minimum it has: nothing to set back.
    [{ kind: 'asg', name: 'shop-asg', min: 0, max: 4, desired: 2 }, `Auto Scaling group shop-asg is at 0 instances, ${PROCESSES}: set its desired capacity back to 2, and resume these processes`],
    [service({ desired: 0, scalable: null }), 'ECS service shop/shop-svc is at 0 tasks: its desired count before the nap is not recorded (a wake would set it to 1), so set the count the application needs'],
    [service({ desired: 0, scalable: { min: 0, max: 6 } }),
      `ECS service shop/shop-svc is at 0 tasks, ${TARGET}: its desired count before the nap is not recorded (a wake would set it to 1), so set the count the application needs, and resume its scaling`],
    [service({ desired: 0, scalable: { min: 2, max: 6 } }),
      `ECS service shop/shop-svc is at 0 tasks, ${TARGET}: its desired count before the nap is not recorded (a wake would set it to 1), so set the count the application needs and the target's minimum to 2, and resume its scaling`],
    [service({ desired: 2, scalable: { min: 0, max: 6 } }), `ECS service shop/shop-svc is at 0 tasks, ${TARGET}: set its desired count back to 2, and resume its scaling`],
  ];
  for (const [record, sentence] of cases) {
    const { left, notGivenBack } = leftDown({ state: 'ASLEEP', napBackends: JSON.stringify([record]) }, { workloadId: 'shop' });
    assert.deepEqual(notGivenBack, [sentence]);
    assert.doesNotMatch(notGivenBack[0], /(back to|capacity to|minimum to|count to) 0\b/, sentence);
    // The item keeps what the record holds, its zeros included.
    const { kind, ...recorded } = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
    assert.deepEqual(left, [{ kind, id: record.id ?? record.name, ...recorded }]);
    // The size named is the wake's own rule.
    if (!(record.desired > 0)) assert.ok(sentence.includes(`a wake would set it to ${wakeSizeOf(record)})`));
  }
});

// --- The docs say what the code does ----------------------------------------------------------------------------------------------------

const flat = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/[`*]/g, '').replace(/\s+/g, ' ');

test('the README says the forced offboarding: its field, its answer, each backend\'s sentence, the two states refused and the claim', () => {
  const readme = flat('../../README.md');
  for (const said of [
    'A forced offboarding.',
    'force: true (the boolean; any other value is not read)',
    '{ steps, left, notGivenBack }',
    'cannot offboard <id>: it is <state>, wake it first',
    busyText('<id>', '<WAKING or NAPPING>'),
    `offboard of <id> incomplete: workload configuration: ${keptText('WAKING', ['<the steps done>'])}`,
    'A refusal always means that nothing was changed but the offboarding pause',
    'a forced one first writes the offboarding pause, which stays when the request is then refused',
    'that pause aborts a nap that is still draining at its commit point: the workload is then awake again, paused',
    'Then, before it removes anything, a forced offboarding claims the run for the state it read',
    'The claim is removed when the offboarding ends having changed nothing',
    `for ${OFFBOARD_HOLD_MS / 60_000} minutes`,
    'offboardingAt',
    ...Object.values(KINDS).map((kind) => kind.sentence),
    DATABASE.sentence,
    'RDS cluster ledger is stopped: start it',
    'instance i-0aaa is stopped, hibernated: start it',
    'Deployment demo/web is at 0 replicas: scale it back to 2',
    `its ScaledObject demo/web-scaler paused at 0: remove the annotation ${KEDA_PAUSE} of the ScaledObject, then scale the Deployment back to 2`,
    'what the nap of <id> stopped is not recorded: see which of its backends and databases run, and at which size',
    // A record at 0: never a size of 0 to go back to.
    putBack({ kind: 'asg', id: 'shop-asg', min: 0, max: 4, desired: 0 }),
    putBack({ kind: 'ecs', id: SERVICE, cluster: CLUSTER, desired: 0 }),
    'fallbacks, [{ instance, from, to }]',
  ]) assert.ok(readme.includes(said), said);
  // The example answer is the code's, field for field.
  const example = JSON.parse(readFileSync(new URL('../../README.md', import.meta.url), 'utf8').match(/```json\n(\{\n {2}"steps": \[[\s\S]*?\n\})\n```/)[1]);
  const answer = leftDown({ state: 'ASLEEP', napBackends: JSON.stringify([KINDS.asg.record, DATABASE.record]) }, { workloadId: 'shop' });
  assert.deepEqual([example.left, example.notGivenBack], [answer.left, answer.notGivenBack]);
  assert.deepEqual(Object.keys(example), ['steps', 'left', 'notGivenBack']);
});

test('the scenario pages say what a forced offboarding leaves of their backends, in the code\'s sentences', () => {
  const pages = {
    'ec2-instances.md': ['force: true', KINDS.instance.sentence, 'instance i-0aaa is stopped, hibernated: start it'],
    'auto-scaling-groups.md': ['force: true', KINDS.asg.sentence, 'its size before the nap is not recorded', `a wake would set it to ${wakeSizeOf({ desired: 0 })}`],
    'ecs-services.md': ['force: true', KINDS.ecs.sentence, 'its desired count before the nap is not recorded', `a wake would set it to ${wakeSizeOf({ desired: 0 })}`],
    'databases.md': ['force: true', DATABASE.sentence],
    'kubernetes.md': ['force: true', 'restore replicas', 'Deployment demo/web is at 0 replicas: scale it back to 2', 'notGivenBack'],
    'standalone.md': ['force: true', 'left', 'notGivenBack', busyText('<id>', '<WAKING or NAPPING>')],
  };
  for (const [page, texts] of Object.entries(pages)) {
    const text = flat(`../../docs/scenarios/${page}`);
    for (const said of texts) assert.ok(text.includes(said), `${page}: ${said}`);
  }
});
