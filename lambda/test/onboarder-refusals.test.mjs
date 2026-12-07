// The onboarder's refusals (vision refusals design §1; the AWS and Google Cloud review's R4): a request the onboarder understands
// and declines is an answer, `{ refused: { code, message } }`, for a caller that sends `refusals: true`, with the controller's four
// codes and the words its error carries; without the flag it is thrown as before. A failure is thrown either way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOnboarding, workloadIdOf } from '../src/lib/onboarding.mjs';
import { Refusal } from '../src/lib/refusal.mjs';
import { WAKER_ARN, fakeAccount } from './account-fake.mjs';

const NOW = 1_791_158_400_000;
const INSTANCE = 'arn:aws:ec2:eu-west-1:111122223333:instance/i-0bbb';

// A customer's shop (an instance behind a target group, one rule) and a lone instance, a standalone resource.
function setup() {
  const a = fakeAccount();
  const tg = a.customer.targetGroup('shop-app', { targets: [{ Id: 'i-0aaa' }] });
  a.customer.instance('i-0aaa', { tags: { Name: 'shop' } });
  a.customer.instance('i-0bbb', { tags: { Name: 'batch' } });
  const rule = a.customer.rule(10, tg, { host: 'shop.example.com' });
  const logs = [];
  const onboarding = createOnboarding({
    elbv2: a.elbv2, ec2: a.ec2, autoscaling: a.autoscaling, ecs: a.ecs, rds: a.rds, lambda: a.lambda, store: a.store,
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: WAKER_ARN },
    now: () => NOW, sleep: async () => {}, log: { info: (e, d) => logs.push([e, d]), warn: (e, d) => logs.push([e, d]), error: (e, d) => logs.push([e, d]) },
  });
  return { a, tg, rule, onboarding, logs };
}

const onboarded = async (s) => s.onboarding.onboard({ workloadId: 'shop', targetGroupArn: s.tg, by: 'ops' });

// Each refusal: what to arrange, the request, its code and its words.
const REFUSALS = {
  'an action the onboarder does not serve': {
    request: () => ({ action: 'nope' }),
    code: 'unsupported', message: 'unknown action: nope',
  },
  'an onboarding its preview refuses': {
    arrange: (s) => { s.a.state.targetGroups.get(s.tg).targets = []; },
    request: (s) => ({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.tg, by: 'ops' }),
    code: 'invalid', message: 'cannot onboard shop: no backend: no instance, Auto Scaling group or ECS service feeds the target group',
  },
  'an onboarding of a target group that is another workload already': {
    arrange: onboarded,
    request: (s) => ({ action: 'onboard', workloadId: 'shop2', targetGroupArn: s.tg, by: 'ops' }),
    code: 'conflict', message: 'cannot onboard shop2: the target group is already workload shop; instance i-0aaa belongs to workload shop',
  },
  'an onboarding under the id of another target group\'s workload': {
    arrange: async (s) => {
      await onboarded(s);
      s.blog = s.a.customer.targetGroup('blog-app', { targets: [{ Id: 'i-0bbb' }] });
      s.a.customer.rule(30, s.blog, { host: 'blog.example.com' });
    },
    request: (s) => ({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.blog, by: 'ops' }),
    code: 'conflict', message: 'cannot onboard shop: workload shop already exists with another target group',
  },
  'an onboarding of a standalone resource onboarded already': {
    arrange: (s) => s.onboarding.onboard({ resourceArn: INSTANCE, name: 'Batch' }),
    request: () => ({ action: 'onboard', resourceArn: INSTANCE }),
    code: 'conflict', message: `cannot onboard ${workloadIdOf(INSTANCE)}: instance i-0bbb is already onboarded: workload Batch (${workloadIdOf(INSTANCE)})`,
  },
  'an onboarding of a resource that cannot be standalone': {
    request: (s) => ({ action: 'onboard', resourceArn: INSTANCE.replace('i-0bbb', 'i-0aaa') }),
    code: 'invalid', message: `cannot onboard ${workloadIdOf(INSTANCE.replace('i-0bbb', 'i-0aaa'))}: instance i-0aaa feeds target group shop-app: it belongs to an HTTP workload (onboard its target group)`,
  },
  'an offboarding of a workload that is not awake': {
    arrange: async (s) => {
      await onboarded(s);
      s.a.items.get('shop/RUN').state = 'ASLEEP';
    },
    request: () => ({ action: 'offboard', workloadId: 'shop', by: 'ops' }),
    code: 'conflict', message: 'cannot offboard shop: it is ASLEEP, wake it first',
  },
  'an offboarding of a workload Terraform wrote': {
    arrange: async (s) => {
      await onboarded(s);
      delete s.a.items.get('shop/CFG').source;
    },
    request: () => ({ action: 'offboard', workloadId: 'shop', by: 'ops' }),
    code: 'conflict', message: 'cannot offboard shop: written by Terraform, remove its workload module instead',
  },
  'a preview with a database that does not exist': {
    request: (s) => ({ action: 'preview', workloadId: 'shop', targetGroupArn: s.tg, databases: [{ kind: 'rds-instance', id: 'gone' }] }),
    code: 'invalid', message: 'DBInstanceNotFoundFault',
  },
  'a preview with a database that names no id': {
    arrange: (s) => { s.a.customer.database('rds-instance', 'first-of-the-region'); },
    request: (s) => ({ action: 'preview', workloadId: 'shop', targetGroupArn: s.tg, databases: [{ kind: 'rds-instance' }] }),
    code: 'invalid', message: 'databases: an entry needs an id: the RDS instance or cluster identifier',
  },
  'a standalone onboarding with a database that names no id': {
    arrange: (s) => { s.a.customer.database('rds-instance', 'first-of-the-region'); },
    request: () => ({ action: 'onboard', resourceArn: INSTANCE, databases: [{ id: '' }] }),
    code: 'invalid', message: 'databases: an entry needs an id: the RDS instance or cluster identifier',
  },
  'databases that are no list': {
    request: (s) => ({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.tg, databases: 'shop-db' }),
    code: 'invalid', message: 'databases: must be a list of { kind, id } entries',
  },
};

for (const [name, { arrange = () => {}, request, code, message }] of Object.entries(REFUSALS)) {
  test(`${name} is answered refused (${code}) to a caller that reads refusals, in the words thrown to one that does not`, async () => {
    const asked = setup();
    await arrange(asked);
    const changes = asked.a.state.calls.length;
    assert.deepEqual(await asked.onboarding.act({ ...request(asked), refusals: true }), { refused: { code, message } });
    const [, logged] = asked.logs.findLast(([event]) => event === 'Refused');
    assert.deepEqual([logged.code, logged.message], [code, message]);
    assert.ok(asked.a.state.calls.slice(changes).every((c) => /^(describe|list|putPause)/.test(c)), `nothing changed: ${asked.a.state.calls.slice(changes).join(', ')}`);

    // Without the flag (a manager before 0.22.0, a person's invocation), and with one that is not true: the error of before.
    for (const refusals of [undefined, 'true']) {
      const plain = setup();
      await arrange(plain);
      await assert.rejects(plain.onboarding.act({ ...request(plain), ...(refusals === undefined ? {} : { refusals }) }), (err) => {
        assert.ok(err instanceof Refusal && err instanceof Error);
        assert.deepEqual([err.name, err.code, err.message], ['Error', code, message]);
        return true;
      });
      assert.ok(!plain.logs.some(([event]) => event === 'Refused'));
    }
  });
}

test('a database entry without an id is never read as the region\'s first RDS instance: nothing is read from RDS, nothing tagged', async () => {
  const s = setup();
  const first = s.a.customer.database('rds-instance', 'first-of-the-region');
  for (const databases of [[{ kind: 'rds-instance' }], [{}], [{ kind: 'rds-cluster', id: null }], [{ kind: 'rds-instance', id: 'shop-db' }, { kind: 'rds-instance', id: 7 }], [null]]) {
    for (const action of ['preview', 'onboard']) {
      for (const target of [{ workloadId: 'shop', targetGroupArn: s.tg }, { resourceArn: INSTANCE }]) {
        const answer = await s.onboarding.act({ action, ...target, databases, refusals: true });
        assert.deepEqual(answer, { refused: { code: 'invalid', message: 'databases: an entry needs an id: the RDS instance or cluster identifier' } }, `${action} ${JSON.stringify(databases)}`);
      }
    }
  }
  assert.ok(!s.a.state.calls.some((c) => /^describeDB/.test(c)), s.a.state.calls.join(', '));
  assert.deepEqual(s.a.state.databases.get(first).tags, {});
  assert.equal(await s.a.store.getConfig('shop'), null);
  // The functions the tests and the drift path call directly refuse it too.
  await assert.rejects(s.onboarding.preview({ workloadId: 'shop', targetGroupArn: s.tg, databases: [{}] }), { code: 'invalid' });
  await assert.rejects(s.onboarding.onboard({ resourceArn: INSTANCE, databases: [{}] }), { code: 'invalid' });
});

test('a database entry with an id is onboarded as before, a kind-less one as an instance', async () => {
  const s = setup();
  const db = s.a.customer.database('rds-instance', 'shop-db');
  const preview = await s.onboarding.act({ action: 'preview', workloadId: 'shop', targetGroupArn: s.tg, databases: [{ id: 'shop-db' }], refusals: true });
  assert.deepEqual([preview.ok, preview.databases], [true, [{ kind: 'rds-instance', id: 'shop-db', tagged: null }]]);
  await s.onboarding.act({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.tg, databases: [{ id: 'shop-db' }], by: 'ops', refusals: true });
  assert.equal(s.a.state.databases.get(db).tags['dormeto:workload'], 'shop');
});

test('an offboarding still untags a database an older onboarding stored without an id', async () => {
  const s = setup();
  const db = s.a.customer.database('rds-instance', 'first-of-the-region');
  await onboarded(s);
  // What an onboarding before this check wrote: the entry as sent, and the instance RDS answered, tagged.
  Object.assign(s.a.items.get('shop/CFG'), { databases: [{ kind: 'rds-instance' }], tagged: [...s.a.items.get('shop/CFG').tagged, { kind: 'rds-instance', arn: db }] });
  Object.assign(s.a.state.databases.get(db).tags, { 'dormeto:workload': 'shop', 'dormeto:tagged': 'onboarder' });
  const answer = await s.onboarding.act({ action: 'offboard', workloadId: 'shop', by: 'ops', refusals: true });
  assert.equal(answer.refused, undefined);
  assert.deepEqual(s.a.state.databases.get(db).tags, {});
  assert.equal(await s.a.store.getConfig('shop'), null);
});

test('the answers of the actions are the functions\', whatever the flag', async () => {
  for (const refusals of [{}, { refusals: true }]) {
    const s = setup();
    const preview = await s.onboarding.act({ action: 'preview', workloadId: 'shop', targetGroupArn: s.tg, ...refusals });
    assert.deepEqual(preview, await s.onboarding.preview({ workloadId: 'shop', targetGroupArn: s.tg }));
    // A preview's problems are an answer, never a refusal.
    const refusedPreview = await s.onboarding.act({ action: 'preview', workloadId: 'Shop_1', targetGroupArn: s.tg, ...refusals });
    assert.deepEqual([refusedPreview.ok, refusedPreview.refused], [false, undefined]);
    const done = await s.onboarding.act({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.tg, by: 'ops', ...refusals });
    assert.deepEqual(done.steps.map((x) => x.status), ['done', 'done', 'done', 'done', 'done']);
    assert.deepEqual(await s.onboarding.act({ action: 'repair', workloadId: 'shop', ...refusals }), { repaired: [] });
    const gone = await s.onboarding.act({ action: 'offboard', workloadId: 'shop', by: 'ops', ...refusals });
    assert.equal(gone.steps.at(-1).status, 'done');
    // An unknown workload's offboarding finds nothing to do, as before: no refusal.
    assert.deepEqual((await s.onboarding.act({ action: 'offboard', workloadId: 'shop', by: 'ops', ...refusals })).steps.map((x) => x.status), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
  }
});

// What is not a refusal: AWS's own failures (throttling, a right the role lacks), an onboarding or an offboarding left incomplete.
test('a failure is thrown whatever the caller asked: it stays a Lambda error', async () => {
  const failures = [
    ['a throttled onboarding, undone', (s) => { s.a.state.fail.createRule = new Error('Rate exceeded'); }, (s) => ({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.tg, by: 'ops' }),
      /^cannot onboard shop: Rate exceeded \(undone\)$/],
    ['a throttled preview', (s) => { s.a.state.fail.describeTargetGroups = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); }, (s) => ({ action: 'preview', workloadId: 'shop', targetGroupArn: s.tg }),
      /^Rate exceeded$/],
    ['a rule ELB changes only for whoever may read its Cognito user pool client', (s) => {
      const auth = { Type: 'authenticate-cognito', Order: 1, AuthenticateCognitoConfig: { UserPoolArn: 'arn:aws:cognito-idp:eu-west-1:111122223333:userpool/eu-west-1_abc', UserPoolClientId: 'client', UserPoolDomain: 'login' } };
      s.a.state.rules.get(s.rule).actions = [auth, { Type: 'forward', Order: 2, TargetGroupArn: s.tg, ForwardConfig: { TargetGroups: [{ TargetGroupArn: s.tg, Weight: 1 }] } }];
      s.a.state.fail.modifyRule = Object.assign(new Error("User is not authorized to perform 'describeUserPoolClient'"), { name: 'InvalidLoadBalancerActionException' });
    }, (s) => ({ action: 'onboard', workloadId: 'shop', targetGroupArn: s.tg, by: 'ops' }), /^cannot onboard shop: rule 10 authenticates with Amazon Cognito: .* \(undone\)$/],
    ['an offboarding left incomplete', async (s) => {
      await onboarded(s);
      s.a.state.fail.deleteTargetGroup = new Error('Throttling');
    }, () => ({ action: 'offboard', workloadId: 'shop', by: 'ops' }), /^offboard of shop incomplete: waker target group: Throttling$/],
  ];
  for (const [name, arrange, request, message] of failures) {
    for (const refusals of [{}, { refusals: true }]) {
      const s = setup();
      await arrange(s);
      await assert.rejects(s.onboarding.act({ ...request(s), ...refusals }), (err) => {
        assert.ok(!(err instanceof Refusal), name);
        assert.match(err.message, message, name);
        return true;
      });
      assert.ok(!s.logs.some(([event]) => event === 'Refused'), name);
    }
  }
});

// Another onboarding tagged the resource at once (onboarding-standalone.test.mjs, Minor 4): it gives way.
test('a standalone onboarding that gives way to another is a refusal once undone, and a failure when its undo is incomplete', async () => {
  const racing = (s) => {
    const create = s.a.ec2.createTags;
    s.a.ec2.createTags = async (input) => {
      await create(input);
      s.a.state.instances.get('i-0bbb').tags['dormeto:workload'] = 'shop';
    };
  };
  const workloadId = workloadIdOf(INSTANCE);
  const undone = setup();
  await onboarded(undone);
  racing(undone);
  assert.deepEqual(await undone.onboarding.act({ action: 'onboard', resourceArn: INSTANCE, refusals: true }), {
    refused: { code: 'invalid', message: `cannot onboard ${workloadId}: instance i-0bbb belongs to workload shop-app (shop) (undone)` },
  });
  // Its record could not be removed: something is left to look at, and the answer is an error.
  const left = setup();
  await onboarded(left);
  racing(left);
  const remove = left.a.store.deleteWorkload;
  left.a.store.getConfig = async (id) => (id === workloadId ? { workloadId } : null);
  left.a.store.deleteWorkload = async (id) => {
    if (id === workloadId) throw new Error('Throttling');
    return remove(id);
  };
  await assert.rejects(left.onboarding.act({ action: 'onboard', resourceArn: INSTANCE, refusals: true }), (err) => {
    assert.ok(!(err instanceof Refusal));
    assert.match(err.message, /belongs to workload .* \(undo incomplete: workload configuration: Throttling\)$/);
    return true;
  });
});

test('the onboarder function answers its actions through act, and its drift events as before', () => {
  const source = readFileSync(new URL('../src/onboarder.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(Array\.isArray\(event\?\.Records\)\) \{\n {4}const \{ batchItemFailures \} = await onboarding\.repairBatch\(event\.Records\);/);
  assert.match(source, /\n {2}return onboarding\.act\(event\);\n\}/);
  assert.doesNotMatch(source, /switch \(event\?\.action\)/);
});

// The README says what the code does.
test('the README says the onboarder\'s refusals, their codes and what stays an error', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').replace(/[`*]/g, '').replace(/\s+/g, ' ');
  assert.match(readme, /The onboarder's refusals are answers too, \{ refused: \{ code, message \} \}, for a caller that sends refusals: true/);
  assert.match(readme, /invalid \(an onboarding its preview refuses, in the words cannot onboard <id>: <the problems>; a database that does not exist; a databases entry without an id\)/);
  assert.match(readme, /conflict \(the workload, its target group or its resource is another workload already; an offboarding of a workload Terraform wrote, or of one that is not awake\)/);
  assert.match(readme, /unsupported \(unknown action: <name>\)/);
  assert.match(readme, /databases: an entry needs an id: the RDS instance or cluster identifier/);
});
