// Onboarding a Kubernetes workload (vision docs/specs/2026-10-11-kubernetes-design.md, sections 3 to 8): its owner behind
// the target group, the router's rights in the cluster, and the switch — Dormeto's Ingress in the customer's group, the
// customer's lone Ingress patched, or today's rules (TargetGroupBinding).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOnboarding, workloadIdOf } from '../src/lib/onboarding.mjs';
import { Refusal } from '../src/lib/refusal.mjs';
import { ROUTER_RULES } from '../src/lib/kube-access.mjs';
import { LB, LISTENER, WAKER_ARN, fakeAccount, tgArn } from './account-fake.mjs';
import { fakeClock, fakeKubernetes, k8sCustomerIngress, k8sOwner, k8sPod } from './fakes.mjs';

const ALB = 'alb.ingress.kubernetes.io/';
const host = (h) => ({ Field: 'host-header', Values: [h], HostHeaderConfig: { Values: [h] } });
const path = (p) => ({ Field: 'path-pattern', Values: [p], PathPatternConfig: { Values: [p] } });
const forward = (groups) => [{ Type: 'forward', Order: 1, ForwardConfig: { TargetGroups: groups.map(([TargetGroupArn, Weight]) => ({ TargetGroupArn, Weight })) } }];

const grouped = () => ({ cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, switch: 'ingress', ingress: { name: 'web', ruleIndex: 1, groupOrder: -100, service: { name: 'web', port: { number: 80 } } }, autoscaler: 'karpenter' });

// The customer's cluster and load balancer: the Ingress web in its group (rule 2 on the ALB), its target group with the
// pod; the controller makes Dormeto's rule (priority 1, its own target group) from Dormeto's Ingress.
function setup({ ingress = k8sCustomerIngress(), stuck = false, scaledObjects = [], keda = true } = {}) {
  const a = fakeAccount();
  const tg = a.customer.targetGroup('k8s-demo-web', { type: 'ip', targets: [{ Id: '10.0.1.1' }] });
  const ours = a.customer.targetGroup('k8s-demo-dormeto', { type: 'ip' });
  const customerRule = a.customer.rule(2, tg, { host: 'web.example.com', path: '/*' });
  const k8s = fakeKubernetes({ owners: [k8sOwner('web', { replicas: 2 })], pods: [k8sPod('web-1', { ip: '10.0.1.1' })], ingresses: [ingress], scaledObjects, keda });
  k8s.state.review = { resourceRules: ROUTER_RULES.map((r) => ({ apiGroups: [r.group], resources: r.resources, verbs: r.verbs })), incomplete: false };
  let lagging = null;
  k8s.state.onIngress = (object, before) => {
    if (stuck) return;
    // Dormeto's Ingress deleted: the controller removes its rule, and the waker target group leaves the load balancer.
    if (!object && before?.metadata.name.startsWith('dormeto-')) {
      const rule = a.state.rules.get(`${LISTENER.replace(':listener/', ':listener-rule/')}/dormeto`);
      a.state.rules.delete(`${LISTENER.replace(':listener/', ':listener-rule/')}/dormeto`);
      const wakerArn = rule?.actions[0].ForwardConfig.TargetGroups[1].TargetGroupArn;
      if (wakerArn) a.state.targetGroups.get(wakerArn).lbs = [];
      return;
    }
    if (!object) return;
    const action = object.metadata.annotations?.[`${ALB}actions.dormeto`];
    if (!action) {
      // The customer's Ingress restored: the controller forwards its rule to the application alone again, and the waker
      // target group leaves the load balancer, a few seconds later (at the router's next wait).
      const rule = a.state.rules.get(customerRule);
      const wakerArn = rule.actions[0].ForwardConfig.TargetGroups[1]?.TargetGroupArn;
      if (!object.metadata.name.startsWith('dormeto-') && wakerArn) {
        lagging = () => {
          rule.actions = forward([[tg, 1]]);
          a.state.targetGroups.get(wakerArn).lbs = [];
        };
      }
      return;
    }
    const [app, waker] = JSON.parse(action).forwardConfig.targetGroups;
    const wakerTg = a.state.targetGroups.get(waker.targetGroupARN);
    if (wakerTg && !wakerTg.lbs.includes(LB)) wakerTg.lbs.push(LB);
    if (object.metadata.name.startsWith('dormeto-')) {
      a.state.rules.set(`${LISTENER.replace(':listener/', ':listener-rule/')}/dormeto`, { priority: '1', isDefault: false, conditions: [path('/*'), host('web.example.com')], actions: forward([[ours, app.weight], [waker.targetGroupARN, waker.weight]]), tags: {}, listener: LISTENER });
    } else {
      a.state.rules.get(customerRule).actions = forward([[tg, app.weight], [waker.targetGroupARN, waker.weight]]);
    }
  };
  const clock = fakeClock();
  const onboarding = createOnboarding({
    elbv2: a.elbv2, ec2: a.ec2, autoscaling: a.autoscaling, ecs: a.ecs, rds: a.rds, lambda: a.lambda, store: a.store, kubernetesOf: async () => k8s,
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: WAKER_ARN },
    now: clock.now, sleep: async (ms) => { lagging?.(); lagging = null; return clock.sleep(ms); }, log: { info() {}, warn() {}, error() {} },
  });
  return { a, tg, ours, customerRule, k8s, onboarding, id: workloadIdOf(tg) };
}
const k8sWrites = (k8s) => k8s.state.calls.filter(([method]) => ['POST', 'PATCH', 'DELETE'].includes(method));

test('preview of a grouped Ingress workload: its owner, the customer rule covered by Dormeto\'s Ingress, nothing changed', async () => {
  const s = setup();
  const preview = await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped() });
  assert.deepEqual(preview.problems, []);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.backends, [{ kind: 'k8s', id: 'eks-demo/demo/Deployment/web', tagged: null }]);
  assert.deepEqual(preview.rules.map((r) => [r.priority, r.action]), [['2', `covered by Dormeto's Ingress demo/dormeto-${s.id}`]]);
  assert.ok(s.a.state.calls.every((c) => c.startsWith('describe') || c.startsWith('list')), s.a.state.calls.join(', '));
  assert.deepEqual(k8sWrites(s.k8s), []);
});

test('preview refuses a Kubernetes workload that cannot be onboarded, with every reason', async () => {
  const cases = [
    [() => ({ kubernetes: { ...grouped(), switch: 'sidecar' } }), 'kubernetes: switch must be rule, ingress or patched-ingress'],
    [() => ({ kubernetes: { ...grouped(), owner: { kind: 'DaemonSet', name: 'web' } } }), 'kubernetes: cluster, namespace and an owner (Deployment or StatefulSet) are required'],
    [(s) => { s.k8s.state.owners = []; return {}; }, 'Deployment demo/web not found in cluster eks-demo'],
    [(s) => { s.a.state.targetGroups.get(s.tg).targets = [{ Id: '10.0.9.9' }]; return {}; }, 'targets 10.0.9.9 of the target group are not pods of Deployment demo/web'],
    [(s) => { s.k8s.state.review.resourceRules = s.k8s.state.review.resourceRules.filter((r) => !r.resources.includes('nodes')); return {}; },
      'the router may not get nodes in namespace demo: apply the ClusterRole Dormeto publishes (kubernetes/dormeto-router.yaml) and its binding to the group dormeto:router'],
    [(s) => { delete s.k8s.state.ingresses[0].metadata.annotations[`${ALB}group.name`]; return {}; }, 'Ingress demo/web is not in an IngressGroup'],
    [() => ({ kubernetes: { ...grouped(), switch: 'patched-ingress' } }), 'Ingress demo/web is in IngressGroup eks-demo-group: Dormeto adds its own Ingress to the group (switch ingress)'],
    [(s) => { s.k8s.state.ingresses = []; return {}; }, 'Ingress demo/web not found in cluster eks-demo'],
    [(s) => { s.k8s.state.reviewError = Object.assign(new Error('connect ETIMEDOUT'), { name: 'KubernetesError', status: 0, reason: 'ETIMEDOUT' }); return {}; }, 'cluster eks-demo: connect ETIMEDOUT'],
  ];
  for (const [arrange, reason] of cases) {
    const s = setup();
    const preview = await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped(), ...arrange(s) });
    assert.equal(preview.ok, false, reason);
    assert.ok(preview.problems.includes(reason), `${reason} in ${JSON.stringify(preview.problems)}`);
  }
});

// A refusal is a request understood and declined. An error the checks caught (EKS throttled, the API unreachable) is no finding about
// the workload: the preview still lists it, in the same words, and the onboarding fails, a Lambda error for every caller.
test('an onboarding whose Kubernetes checks hit an error fails in the words of before, never refused; a finding is still refused; the preview keeps its shape', async () => {
  const healthy = setup();
  const shape = Object.keys(await healthy.onboarding.preview({ targetGroupArn: healthy.tg, kubernetes: grouped() }));
  const unreachable = (s) => { s.k8s.state.reviewError = Object.assign(new Error('connect ETIMEDOUT'), { name: 'KubernetesError', status: 0, reason: 'ETIMEDOUT' }); return s.onboarding; };
  // EKS answers the cluster's description with a throttling error.
  const throttled = (s) => createOnboarding({
    elbv2: s.a.elbv2, ec2: s.a.ec2, autoscaling: s.a.autoscaling, ecs: s.a.ecs, rds: s.a.rds, lambda: s.a.lambda, store: s.a.store,
    kubernetesOf: async () => { throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); },
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: WAKER_ARN }, now: Date.now, sleep: async () => {}, log: { info() {}, warn() {}, error() {} },
  });
  // An error beside a finding (the owner's Ingress is gone... and the rights review fails): still a failure.
  const both = (s) => { s.k8s.state.ingresses = []; return unreachable(s); };
  for (const [arrange, problem] of [[unreachable, 'cluster eks-demo: connect ETIMEDOUT'], [throttled, 'cluster eks-demo: Rate exceeded'], [both, 'cluster eks-demo: connect ETIMEDOUT']]) {
    const s = setup();
    const onboarding = arrange(s);
    const request = { targetGroupArn: s.tg, kubernetes: grouped() };
    const preview = await onboarding.act({ action: 'preview', ...request, refusals: true });
    assert.deepEqual([preview.ok, preview.problems.includes(problem), Object.keys(preview)], [false, true, shape], problem);
    for (const refusals of [true, undefined]) {
      await assert.rejects(onboarding.act({ action: 'onboard', ...request, by: 'alice', ...(refusals ? { refusals } : {}) }), (err) => {
        assert.ok(!(err instanceof Refusal), `${problem}: a failure`);
        assert.equal(err.message, `cannot onboard ${s.id}: ${preview.problems.join('; ')}`);
        return true;
      });
    }
    assert.deepEqual(k8sWrites(s.k8s), []);
    assert.equal(await s.a.store.getConfig(s.id), null);
  }
  // A finding alone: declined, as an answer.
  const s = setup();
  s.k8s.state.owners = [];
  assert.deepEqual(await s.onboarding.act({ action: 'onboard', targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice', refusals: true }), {
    refused: { code: 'invalid', message: `cannot onboard ${s.id}: Deployment demo/web not found in cluster eks-demo` },
  });
  // The README says it.
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').replace(/[`*]/g, '').replace(/\s+/g, ' ');
  assert.ok(readme.includes('An error the Kubernetes checks caught (EKS throttled, the cluster\'s API unreachable) is one too: the preview lists it among its problems as before (cluster <name>: <the error>), and an onboarding whose preview has one fails with the words of a refused one (cannot onboard <id>: <the problems>) instead of answering invalid'));
});

test('preview refuses a waker target group already on another load balancer (a Lambda target group serves one, spike ruling 3)', async () => {
  const s = setup();
  const waker = tgArn('dmt-dev-' + s.id, 'aaaaaaaaaaaaaaaa');
  s.a.state.targetGroups.set(waker, { name: `dmt-dev-${s.id}`, type: 'lambda', lbs: ['arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/app/other/1'], targets: [], tags: { 'dormeto:workload': s.id }, attributes: {} });
  const preview = await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped() });
  assert.ok(preview.problems.includes(`the waker target group dmt-dev-${s.id} is attached to another load balancer: a Lambda target group serves one load balancer`), JSON.stringify(preview.problems));
});

test('onboarding a grouped Ingress workload writes its configuration and Dormeto\'s Ingress, never a rule of the controller', async () => {
  const s = setup();
  const { steps } = await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' });
  assert.deepEqual(steps.filter((x) => x.status === 'done').map((x) => x.name), ['waker target group', 'register waker', 'workload configuration', 'Dormeto Ingress']);
  const cfg = await s.a.store.getConfig(s.id);
  assert.deepEqual(cfg.kubernetes, grouped());
  assert.equal(cfg.wakeTimeoutSeconds, 300, 'a Kubernetes workload waits 5 minutes for its pods (Karpenter launches nodes)');
  assert.deepEqual(cfg.instanceIds, []);
  const ours = s.k8s.state.ingresses.find((i) => i.metadata.name === `dormeto-${s.id}`);
  assert.equal(ours.metadata.annotations[`${ALB}group.order`], '-100');
  assert.equal(JSON.parse(ours.metadata.annotations[`${ALB}actions.dormeto`]).forwardConfig.targetGroups[1].targetGroupARN, cfg.wakerTargetGroupArn);
  assert.ok(!s.a.state.calls.some((c) => ['modifyRule', 'createRule', 'addTags'].includes(c)), s.a.state.calls.join(', '));
});

test('onboarding a lone Ingress workload patches it and keeps what it replaced, to give it back', async () => {
  const lone = k8sCustomerIngress();
  delete lone.metadata.annotations[`${ALB}group.name`];
  const s = setup({ ingress: lone });
  const kube = { ...grouped(), switch: 'patched-ingress', ingress: { name: 'web', ruleIndex: 1, service: { name: 'web', port: { number: 80 } } } };
  const { steps } = await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: kube, by: 'alice' });
  assert.ok(steps.some((x) => x.name === 'patch Ingress' && x.status === 'done'));
  const cfg = await s.a.store.getConfig(s.id);
  assert.deepEqual(cfg.kubernetes.ingress.original, [{ rule: 1, path: 0, backend: { service: { name: 'web', port: { number: 80 } } } }]);
  const web = s.k8s.state.ingresses[0];
  assert.deepEqual(web.spec.rules[1].http.paths[0].backend, { service: { name: 'dormeto', port: { name: 'use-annotation' } } });
});

test('onboarding a workload behind a TargetGroupBinding instruments its rules as today; nothing is tagged in AWS for its owner', async () => {
  const s = setup();
  const kube = { cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, switch: 'rule' };
  const { steps } = await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: kube, by: 'alice' });
  assert.ok(steps.some((x) => x.name === 'instrument rules' && x.status === 'done'));
  assert.ok(steps.some((x) => x.name === 'tag backends' && x.status === 'skipped'));
  assert.deepEqual((await s.a.store.getConfig(s.id)).kubernetes, kube);
  assert.deepEqual(k8sWrites(s.k8s), [], 'no Kubernetes object changed');
});

test('a grouped Ingress the controller does not apply undoes the onboarding', async () => {
  const s = setup({ stuck: true });
  await assert.rejects(s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' }), /did not apply the switch to the app within 120 s.*undone/);
  assert.equal(await s.a.store.getConfig(s.id), null);
  assert.ok(!s.k8s.state.ingresses.some((i) => i.metadata.name.startsWith('dormeto-')), 'Dormeto\'s Ingress removed');
});

const DORMETO_RULE = `${LISTENER.replace(':listener/', ':listener-rule/')}/dormeto`;
const writesSince = (s, from) => s.a.state.calls.slice(from).filter((c) => !c.startsWith('describe') && !c.startsWith('list'));

test('repair applies Dormeto\'s Ingress again, for the run\'s state, and never shadows a rule of the controller', async () => {
  const s = setup();
  await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' });
  s.k8s.state.ingresses = s.k8s.state.ingresses.filter((i) => !i.metadata.name.startsWith('dormeto-'));
  s.a.state.rules.delete(DORMETO_RULE);
  const from = s.a.state.calls.length;
  const { repaired } = await s.onboarding.repair({ workloadId: s.id, by: 'check' });
  assert.deepEqual(repaired.map((r) => [r.kind, r.detail]), [['Dormeto Ingress re-applied', `Dormeto's Ingress demo/dormeto-${s.id} is missing`]]);
  const ours = s.k8s.state.ingresses.find((i) => i.metadata.name === `dormeto-${s.id}`);
  assert.equal(JSON.parse(ours.metadata.annotations[`${ALB}actions.dormeto`]).forwardConfig.targetGroups[0].weight, 1);
  assert.deepEqual(writesSince(s, from), ['putDrift'], 'no rule created or changed');
  assert.deepEqual((await s.onboarding.repair({ workloadId: s.id, by: 'check' })).repaired, [], 'nothing left');
});

for (const state of ['NAPPING', 'WAKING']) {
  test(`repair leaves the Ingress switch alone while the workload is ${state}`, async () => {
    const s = setup();
    await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' });
    s.a.items.get(`${s.id}/RUN`).state = state;
    const before = JSON.stringify(s.k8s.state.ingresses);
    const from = s.a.state.calls.length;
    const result = await s.onboarding.repair({ workloadId: s.id, by: 'event:ModifyRule' });
    assert.deepEqual(result.repaired, []);
    assert.match(result.skipped, new RegExp(state));
    assert.equal(JSON.stringify(s.k8s.state.ingresses), before, 'the Ingress as the controller left it');
    assert.deepEqual(writesSince(s, from), []);
  });
}

// Puts an onboarded workload to sleep as a nap leaves it: the owner at 0, KEDA paused, the switch on the waker.
async function asleep(s, kube) {
  await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: kube, by: 'alice' });
  s.k8s.state.owners[0].spec.replicas = 0;
  if (s.k8s.state.scaledObjects.length) s.k8s.state.scaledObjects[0].metadata.annotations = { 'autoscaling.keda.sh/paused-replicas': '0' };
  const napBackends = JSON.stringify([{ kind: 'k8s', id: 'eks-demo/demo/Deployment/web', cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 2, keda: s.k8s.state.scaledObjects.length ? { name: 'web-scaler', paused: null } : null }]);
  s.a.items.set(`${s.id}/RUN`, { state: 'ASLEEP', version: 3, holders: 0, napBackends });
  s.k8s.state.calls.length = 0;
}

test('offboarding an asleep grouped Ingress workload gives its replicas back and unpauses KEDA first, then removes Dormeto\'s Ingress (review focus 5)', async () => {
  const s = setup({ scaledObjects: [{ metadata: { name: 'web-scaler', namespace: 'demo' }, spec: { scaleTargetRef: { name: 'web' }, minReplicaCount: 1 } }] });
  await asleep(s, grouped());
  const { steps } = await s.onboarding.offboard({ workloadId: s.id, by: 'alice' });
  assert.deepEqual(steps.slice(0, 2).map((x) => [x.name, x.status]), [['restore replicas', 'done'], ['Kubernetes switch', 'done']]);
  assert.equal(s.k8s.state.owners[0].spec.replicas, 2);
  assert.deepEqual(s.k8s.state.scaledObjects[0].metadata.annotations, {});
  const order = s.k8s.state.calls.map(([method, path]) => `${method} ${path.split('/').slice(-2).join('/')}`);
  assert.ok(order.indexOf('PATCH web/scale') < order.indexOf(`DELETE ingresses/dormeto-${s.id}`), order.join(', '));
  assert.ok(!s.k8s.state.ingresses.some((i) => i.metadata.name.startsWith('dormeto-')));
  assert.equal(await s.a.store.getConfig(s.id), null);
});

test('offboarding an asleep lone Ingress workload gives the Ingress back exactly as it was, and never changes the controller\'s rule', async () => {
  const lone = k8sCustomerIngress();
  delete lone.metadata.annotations[`${ALB}group.name`];
  const s = setup({ ingress: structuredClone(lone) });
  await asleep(s, { ...grouped(), switch: 'patched-ingress', ingress: { name: 'web', ruleIndex: 1, service: { name: 'web', port: { number: 80 } } } });
  const before = s.a.state.calls.length;
  await s.onboarding.offboard({ workloadId: s.id, by: 'alice' });
  // The rule is the controller's (decision 4): the restored Ingress is the whole restore, the controller follows it.
  assert.deepEqual(s.a.state.calls.slice(before).filter((c) => ['modifyRule', 'removeTags', 'deleteRule'].includes(c)), []);
  const { resourceVersion, ...metadata } = s.k8s.state.ingresses[0].metadata;
  assert.deepEqual({ ...s.k8s.state.ingresses[0], metadata }, lone);
  assert.equal(s.k8s.state.owners[0].spec.replicas, 2);
});

test('an asleep Kubernetes workload whose replicas cannot be given back is not offboarded (its switch stays)', async () => {
  const s = setup();
  await asleep(s, grouped());
  s.k8s.state.owners = [];
  await assert.rejects(s.onboarding.offboard({ workloadId: s.id, by: 'alice' }), /restore replicas: .*not found/);
  assert.ok(s.k8s.state.ingresses.some((i) => i.metadata.name.startsWith('dormeto-')));
  assert.ok(await s.a.store.getConfig(s.id));
});

// --- With force (lib/forced-offboard.mjs): the replicas are given back where the cluster answers, nothing waited for, nothing stopping it ---

test('with force, an asleep Kubernetes workload gets its replicas back with no wait for a healthy pod, its switch goes, and its stopped database is named as left', async () => {
  const s = setup({ scaledObjects: [{ metadata: { name: 'web-scaler', namespace: 'demo' }, spec: { scaleTargetRef: { name: 'web' }, minReplicaCount: 1 } }] });
  await asleep(s, grouped());
  const run = s.a.items.get(`${s.id}/RUN`);
  run.napBackends = JSON.stringify([...JSON.parse(run.napBackends), { kind: 'rds-instance', id: 'web-db' }]);
  // No healthy target yet: without force, the offboarding waits for one before the switch goes.
  s.a.state.targetGroups.get(s.tg).targets = [];
  s.a.state.calls.length = 0;
  const answer = await s.onboarding.offboard({ workloadId: s.id, by: 'alice', force: true });
  assert.deepEqual(answer.steps.slice(0, 2).map((x) => [x.name, x.status, x.detail]), [['restore replicas', 'done', 'Deployment demo/web: 2 replicas'], ['Kubernetes switch', 'done', `Ingress demo/dormeto-${s.id} removed`]]);
  assert.deepEqual(answer.steps.filter((x) => x.status === 'failed'), []);
  assert.deepEqual([answer.left, answer.notGivenBack], [[{ kind: 'rds-instance', id: 'web-db' }], ['RDS instance web-db is stopped: start it']]);
  assert.equal(s.k8s.state.owners[0].spec.replicas, 2);
  assert.deepEqual(s.k8s.state.scaledObjects[0].metadata.annotations, {});
  assert.ok(s.a.state.calls.filter((c) => c === 'describeTargetHealth').length <= 2, 'no wait on the target group');
  assert.ok(!s.k8s.state.ingresses.some((i) => i.metadata.name.startsWith('dormeto-')));
  assert.deepEqual([...s.a.items.keys()], []);
});

test('with force, a Kubernetes workload whose replicas cannot be given back is offboarded all the same: its owner is named as left, with what to put back', async () => {
  const s = setup();
  await asleep(s, grouped());
  s.k8s.state.owners = [];
  const answer = await s.onboarding.offboard({ workloadId: s.id, by: 'alice', force: true });
  const [replicas, ...others] = answer.steps;
  assert.deepEqual([replicas.name, replicas.status], ['restore replicas', 'failed']);
  assert.match(replicas.detail, /^Deployment demo\/web: .*not found/);
  assert.deepEqual(others.filter((x) => x.status === 'failed'), []);
  assert.deepEqual(answer.left, [{ kind: 'k8s', id: 'eks-demo/demo/Deployment/web', cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 2 }]);
  assert.deepEqual(answer.notGivenBack, ['Deployment demo/web is at 0 replicas: scale it back to 2']);
  assert.ok(!s.k8s.state.ingresses.some((i) => i.metadata.name.startsWith('dormeto-')));
  assert.deepEqual([...s.a.items.keys()], []);
});

test('with force, a failed lone Ingress workload gets its Ingress back exactly as it was; a waking one is refused, nothing written in the cluster', async () => {
  const lone = k8sCustomerIngress();
  delete lone.metadata.annotations[`${ALB}group.name`];
  const s = setup({ ingress: structuredClone(lone) });
  await asleep(s, { ...grouped(), switch: 'patched-ingress', ingress: { name: 'web', ruleIndex: 1, service: { name: 'web', port: { number: 80 } } } });
  s.a.items.get(`${s.id}/RUN`).state = 'WAKING';
  await assert.rejects(s.onboarding.offboard({ workloadId: s.id, by: 'alice', force: true }), { message: `cannot offboard ${s.id}: it is WAKING, try again once it is done` });
  assert.deepEqual(k8sWrites(s.k8s), []);
  s.a.items.get(`${s.id}/RUN`).state = 'FAILED';
  const answer = await s.onboarding.offboard({ workloadId: s.id, by: 'alice', force: true });
  assert.deepEqual([answer.left, answer.notGivenBack], [[], undefined]);
  const { resourceVersion, ...metadata } = s.k8s.state.ingresses[0].metadata;
  assert.deepEqual({ ...s.k8s.state.ingresses[0], metadata }, lone);
  assert.equal(s.k8s.state.owners[0].spec.replicas, 2);
});

// A KEDA ScaledObject that scales the owner to zero itself (Google Cloud's F13, the same sentence on both clouds).
const KEDA_TO_ZERO = 'KEDA scales Deployment demo/web to zero itself (minReplicaCount: 0): set it to 1 or more for Dormeto to nap it';
const scaler = (minReplicaCount, target = { name: 'web' }) => ({ metadata: { name: 'web-scaler', namespace: 'demo' }, spec: { scaleTargetRef: target, ...(minReplicaCount === undefined ? {} : { minReplicaCount }) } });

for (const [name, minReplicaCount] of [['has minReplicaCount 0', 0], ['leaves minReplicaCount unset, KEDA\'s default being 0', undefined]]) {
  test(`a Kubernetes workload whose KEDA ScaledObject ${name} is refused at preview and at onboard, in GKE's words, before anything is changed`, async () => {
    const s = setup({ scaledObjects: [scaler(minReplicaCount)] });
    const preview = await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped() });
    assert.equal(preview.ok, false);
    assert.deepEqual(preview.problems, [KEDA_TO_ZERO]);
    await assert.rejects(s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' }), { message: `cannot onboard ${s.id}: ${KEDA_TO_ZERO}` });
    assert.ok(s.a.state.calls.every((c) => c.startsWith('describe') || c.startsWith('list')), s.a.state.calls.join(', '));
    assert.deepEqual(k8sWrites(s.k8s), []);
    assert.equal(await s.a.store.getConfig(s.id), null);
  });
}

for (const [name, cluster] of [
  ['is at 1', { scaledObjects: [scaler(1)] }],
  ['is absent', {}],
  ['is another owner\'s', { scaledObjects: [scaler(0, { name: 'admin' })] }],
  ['is a StatefulSet\'s of the same name', { scaledObjects: [scaler(0, { name: 'web', kind: 'StatefulSet' })] }],
]) {
  test(`a Kubernetes workload whose KEDA ScaledObject ${name} is not refused`, async () => {
    const s = setup(cluster);
    const preview = await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped() });
    assert.deepEqual(preview.problems, []);
  });
}

test('a Kubernetes workload on a cluster with no KEDA is not refused', async () => {
  const s = setup({ scaledObjects: [scaler(0)], keda: false });
  assert.deepEqual((await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped() })).problems, []);
});

test('a Kubernetes workload already onboarded is not refused for a ScaledObject at 0: its preview and its onboarding run again as before', async () => {
  const s = setup({ scaledObjects: [scaler(1)] });
  await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' });
  s.k8s.state.scaledObjects[0].spec.minReplicaCount = 0;
  assert.deepEqual((await s.onboarding.preview({ targetGroupArn: s.tg, kubernetes: grouped() })).problems, []);
  await s.onboarding.onboard({ targetGroupArn: s.tg, kubernetes: grouped(), by: 'alice' });
  assert.ok(await s.a.store.getConfig(s.id));
});
