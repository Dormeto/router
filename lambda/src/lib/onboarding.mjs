// Onboarding (R4a): preview, onboard and offboard a workload from its application target group, in the router's account
// and region. Every step finds what exists before changing anything, so an action can run again; offboarding removes only
// what onboarding added (tags carry the dormeto:tagged marker), never what the customer set.
import { createHash } from 'node:crypto';
import { checkName } from './names.mjs';
import { tagsProblem } from './tags.mjs';
import { cleanConditions, forwardTargetGroups, listRules, passable, ruleTags, sameConditions, shadowGap, unshadowable } from './rules.mjs';
import { conditionsOf } from './route.mjs';
import { k8sBackend, kedaToZero, wakeK8s } from './kubernetes.mjs';
import {
  applyIngressRoute, dormetoIngress, dormetoIngressName, ingressDrift, ingressPath, patchCustomerIngress, patchedPaths, restoreCustomerIngress, waitRoute, weightsOf,
} from './kube-route.mjs';
import { healthyCount } from './instances.mjs';
import { checkRights } from './kube-access.mjs';
import { IDLE_KEYS, SCALAR_KEYS, STANDALONE_KEYS, defaultsProblems, notForKind, resourceKindOf } from './settings-levels.mjs';
import { isResourceOf, isStandalone } from './backends.mjs';
import { fallbackTypesProblems } from './hibernation.mjs';
import { BUSY_STATES, busyText, keptText, leftDown, nameOf, napRecords } from './forced-offboard.mjs';
import { Refusal, refused } from './refusal.mjs';

const WORKLOAD_TAG = 'dormeto:workload';
// Target groups per Application Load Balancer: not adjustable (the waker target group counts once its rule uses it).
const TARGET_GROUPS_PER_ALB = 100;
// A Dormeto rule just before a customer rule, with its conditions and the weighted forward: the customer's rule and its
// infrastructure as code stay untouched (R4c).
const SHADOWS_TAG = 'dormeto:shadows';
const ROUTER_TAG = 'dormeto:router';
const MARKER_TAG = 'dormeto:tagged';
const MARKER = 'onboarder';
const GROUP_TAG = 'aws:autoscaling:groupName';
const ID = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const NAME_MAX = 32;

// The router's invoke permission (design section 7): the load balancers invoke the waker from its target groups. Named
// outside the alb-<workload id> statements of routers before 0.20.0, which offboarding removes.
export const ROUTER_PERMISSION = 'dormeto-alb';

// The workload id of a target group (design section 7): 16 hexadecimal characters of the SHA-256 of its ARN. Unique per
// router, as required, and across accounts in practice (the ARN carries the partition, region, account, name and id).
export const workloadIdOf = (targetGroupArn) => createHash('sha256').update(targetGroupArn).digest('hex').slice(0, 16);
// The workload module's defaults; a workload with databases waits longer for them to start.
const DEFAULTS = { waitSeconds: 60, idleMinutes: 15, drainSeconds: 30, wakeTimeoutSeconds: 600, failedRetrySeconds: 60, maxHolders: 50, pollSeconds: 3, wakeMode: 'any' };
const DATABASE_WAKE_TIMEOUT = 1800;
const SETTINGS = {
  waitSeconds: [5, 120], idleMinutes: [5, 1440], drainSeconds: [0, 300], wakeTimeoutSeconds: [60, 3600], maxHolders: [1, 500],
  // Between failed wakes (R7a: doubled after each consecutive failure, at most 30 minutes).
  failedRetrySeconds: [10, 600],
};
const KIND_TEXT = { instance: 'instance', asg: 'Auto Scaling group', ecs: 'ECS service', 'rds-instance': 'RDS instance', 'rds-cluster': 'RDS cluster' };
// Kubernetes workloads (vision docs/specs/2026-10-11-kubernetes-design.md): how the waker is switched in, what scales, and
// how long a wake waits (pods may wait for a node: Karpenter launches one in 1 to 2 minutes).
const SWITCHES = ['rule', 'ingress', 'patched-ingress'];
const OWNER_KINDS = ['Deployment', 'StatefulSet'];
const KUBERNETES_WAKE_TIMEOUT = 300;
const CLUSTER_ROLE = 'apply the ClusterRole Dormeto publishes (kubernetes/dormeto-router.yaml) and its binding to the group dormeto:router';
// A Lambda target group leaves a load balancer once no rule forwards to it: how long offboarding waits for the controller
// to remove Dormeto's rule.
const RELEASE_MS = 120_000;

// The configuration's kubernetes object, from a candidate: only what the router reads.
const kubernetesConfig = (k) => ({
  cluster: k.cluster, namespace: k.namespace, owner: { kind: k.owner.kind, name: k.owner.name }, switch: k.switch,
  ...(k.ingress ? {
    ingress: {
      name: k.ingress.name, ruleIndex: k.ingress.ruleIndex, ...(k.ingress.groupOrder === undefined ? {} : { groupOrder: k.ingress.groupOrder }),
      service: { name: k.ingress.service.name, port: k.ingress.service.port },
    },
  } : {}),
  ...(k.autoscaler ? { autoscaler: k.autoscaler } : {}),
});

// A standalone workload's resource (vision standalone workloads design §2).
const RESOURCES_TEXT = 'an EC2 instance, an Auto Scaling group, an ECS service, an RDS instance or an Aurora cluster';
// Tags that say an Auto Scaling group holds the nodes of an EKS cluster (managed node groups, eksctl, Karpenter's, the autoscaler's).
const EKS_NODE_TAG = /^(eks:cluster-name|eks:nodegroup-name|alpha\.eksctl\.io\/cluster-name|karpenter\.sh\/|kubernetes\.io\/cluster\/|k8s\.io\/cluster-autoscaler\/)/;
const targetGroupName = (arn) => arn.split(':').at(-1).split('/')[1] ?? arn;
// A workload as the problems name it: its name and id, or its id alone.
const named = (cfg, id) => (cfg?.name ? `${cfg.name} (${id})` : id);

// A companion database is named: its kind (an instance unless rds-cluster) and its identifier. Without one, RDS answers every
// instance of the region and the onboarder would take the first: refused, as Google Cloud's `databases` entry without an id.
const DATABASES_LIST = 'databases: must be a list of { kind, id } entries';
const DATABASE_ID = 'databases: an entry needs an id: the RDS instance or cluster identifier';
function checkDatabases(databases) {
  if (!Array.isArray(databases)) throw new Refusal('invalid', DATABASES_LIST);
  if (databases.some((d) => typeof d?.id !== 'string' || !d.id)) throw new Refusal('invalid', DATABASE_ID);
}

const tagsOf = (list = [], key = 'Key', value = 'Value') => Object.fromEntries(list.map((t) => [t[key], t[value]]));
const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const notFound = (err, ...names) => names.includes(err?.name);

async function pages(call, key, token = { in: 'NextToken', out: 'NextToken' }) {
  const items = [];
  let next;
  do {
    const page = await call(next ? { [token.in]: next } : {});
    items.push(...(page[key] ?? []));
    next = page[token.out];
  } while (next);
  return items;
}

// A rule's forward action sent to the application only: plain, or weighted with the waker.
function instrumentedActions(actions, app, waker, weights) {
  return actions.map((action) => {
    const copy = structuredClone(action);
    if (copy.Type === 'forward' && forwardTargetGroups({ Actions: [copy] }).includes(app)) {
      copy.ForwardConfig = {
        TargetGroups: waker ? [{ TargetGroupArn: app, Weight: weights.app }, { TargetGroupArn: waker, Weight: weights.waker }] : [{ TargetGroupArn: app, Weight: 1 }],
        TargetGroupStickinessConfig: copy.ForwardConfig?.TargetGroupStickinessConfig ?? { Enabled: false },
      };
      // ModifyRule rejects TargetGroupArn together with a multi target group ForwardConfig.
      delete copy.TargetGroupArn;
    }
    // DescribeRules never returns the OIDC client secret: keep the stored one.
    if (copy.AuthenticateOidcConfig && !copy.AuthenticateOidcConfig.ClientSecret) copy.AuthenticateOidcConfig.UseExistingClientSecret = true;
    return copy;
  });
}

// ELB changes a rule that authenticates with Amazon Cognito only for a caller that may read its user pool client: the
// router's roles may since 0.23.1, and the account's DmtRouterBoundary once the access module or script of a release that
// installs it is applied again there.
const COGNITO_REFUSED = /not authorized to perform 'describeUserPoolClient'/i;
const cognitoText = (rule) => `rule ${rule.Priority} authenticates with Amazon Cognito: ELB changes it only for whoever may read its user pool `
  + 'client (cognito-idp:DescribeUserPoolClient), which this account\'s DmtRouterBoundary does not allow yet; apply the access module or the AWS '
  + 'CLI script of the manager\'s release again in this account, then onboard again';

// For each customer rule forwarding to the target group (default rules aside), per listener: shadowed already, a shadow
// to create, mirror or move, instrumented in place (with why), or refused; and the shadows to remove. A shadow passes over
// only what `passable` allows (rules.mjs): anything else between it and its rule would see its requests taken.
export function planRules(rows, { targetGroupArn, wakerArn, workloadId }) {
  const options = { appArn: targetGroupArn, wakerArn, workloadId };
  const priority = (row) => Number(row.rule.Priority);
  const isShadow = (row) => Boolean(row.tags?.[SHADOWS_TAG]) && row.tags?.[WORKLOAD_TAG] === workloadId;
  const plans = [];
  const planned = new Set();
  const orphan = (shadow, reason) => {
    plans.push({ row: shadow, action: 'orphan', reason });
    planned.add(shadow.rule.RuleArn);
  };
  for (const listenerArn of new Set(rows.map((r) => r.listener.ListenerArn))) {
    const here = rows.filter((r) => r.listener.ListenerArn === listenerArn && !r.rule.IsDefault);
    const taken = new Map(here.map((r) => [priority(r), r]));
    // The first free priority before a rule, passing over only what its shadow may pass over.
    const slotBefore = (row) => {
      for (let q = priority(row) - 1; q >= 1; q -= 1) {
        const occupant = taken.get(q);
        if (!occupant) return q;
        if (occupant !== 'planned' && !passable(occupant, row.rule, options)) return null;
      }
      return null;
    };
    const create = (row) => {
      const slot = slotBefore(row);
      if (slot === null) return plans.push({ row, action: 'in place', reason: 'no free priority before it' });
      taken.set(slot, 'planned');
      return plans.push({ row, action: 'shadow', priority: slot });
    };
    const customers = here.filter((r) => !r.tags?.[SHADOWS_TAG] && forwardTargetGroups(r.rule).includes(targetGroupArn)).sort((a, b) => priority(a) - priority(b));
    for (const row of customers) {
      // Two repairs at once may each create a shadow: the closest one before the rule stays.
      const distance = (r) => (priority(r) < priority(row) ? priority(row) - priority(r) : 100000 + priority(r));
      let [shadow, ...duplicates] = rows.filter((r) => isShadow(r) && r.tags[SHADOWS_TAG] === row.rule.RuleArn).sort((a, b) => distance(a) - distance(b));
      for (const d of duplicates) orphan(d, 'a second shadow of its rule');
      const why = unshadowable(row.rule, options);
      if (why === 'forwards to other target groups') {
        if (shadow) orphan(shadow, `its rule ${why}`);
        plans.push({ row, action: 'refused' });
        continue;
      }
      if (wakerArn && forwardTargetGroups(row.rule).includes(wakerArn)) {
        if (shadow) orphan(shadow, 'its rule is instrumented in place');
        plans.push({ row, action: 'instrumented' });
        continue;
      }
      // Instrumented in place before its shadow goes (while the shadow exists, the rule is never reached).
      if (why) {
        plans.push({ row, action: 'in place', reason: why === 'has transforms' ? 'transforms' : 'actions before the forward' });
        if (shadow) orphan(shadow, `its rule ${why}`);
        continue;
      }
      const gap = shadow ? shadowGap(shadow, row, here, options) : null;
      if (gap === 'on another listener') {
        orphan(shadow, 'on another listener than its rule');
        shadow = null;
      }
      if (!shadow) create(row);
      else if (!gap) plans.push({ row, shadow, action: 'shadowed' });
      else if (gap === 'with other conditions') plans.push({ row, shadow, action: 'mirror' });
      else {
        const slot = slotBefore(row);
        if (slot !== null) {
          taken.set(slot, 'planned');
          plans.push({ row, shadow, action: 'move', priority: slot, mirror: !sameConditions(shadow.rule.Conditions, row.rule.Conditions) });
        } else {
          plans.push({ row, action: 'in place', reason: 'no free priority before it' });
          orphan(shadow, 'no free priority before its rule');
        }
      }
    }
  }
  // Shadows of rules gone (deleted, or no longer forwarding to the target group).
  const customerArns = new Set(rows.filter((r) => !r.rule.IsDefault && !r.tags?.[SHADOWS_TAG] && forwardTargetGroups(r.rule).includes(targetGroupArn)).map((r) => r.rule.RuleArn));
  for (const row of rows.filter((r) => isShadow(r) && !planned.has(r.rule.RuleArn) && !customerArns.has(r.tags[SHADOWS_TAG]))) orphan(row, 'its rule is gone');
  return plans;
}

const planText = (p) => ({
  shadowed: 'shadowed', instrumented: 'instrumented', mirror: 'shadowed (conditions to mirror)', move: 'shadowed (shadow to move before it)', shadow: `shadow at ${p.priority}`,
  refused: 'refused (forwards to other target groups)',
})[p.action] ?? `instrument in place (${p.reason})`;

export function createOnboarding({ elbv2, ec2, autoscaling, ecs, rds, lambda, store, router, kubernetesOf, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log }) {
  const wakerName = (workloadId) => `${router.name}-${workloadId}`;

  async function targetGroup(arn) {
    try {
      return (await elbv2.describeTargetGroups({ TargetGroupArns: [arn] })).TargetGroups?.[0] ?? null;
    } catch (err) {
      if (notFound(err, 'TargetGroupNotFoundException')) return null;
      throw err;
    }
  }

  // The waker target group of the workload, with whether it is tagged as such (a group of the same name that is not is
  // never touched).
  async function wakerGroup(workloadId) {
    let group;
    try {
      group = (await elbv2.describeTargetGroups({ Names: [wakerName(workloadId)] })).TargetGroups?.[0] ?? null;
    } catch (err) {
      if (notFound(err, 'TargetGroupNotFoundException')) return null;
      throw err;
    }
    if (!group) return null;
    const { TagDescriptions: [d] = [] } = await elbv2.describeTags({ ResourceArns: [group.TargetGroupArn] });
    return { ...group, ours: tagsOf(d?.Tags)[WORKLOAD_TAG] === workloadId };
  }

  // Every rule of the target group's load balancers, with the tags of those forwarding to it (shadows included).
  async function listenerRows(group) {
    const rows = [];
    for (const lb of group.LoadBalancerArns ?? []) rows.push(...(await listRules(elbv2, lb)));
    const tags = await ruleTags(elbv2, rows.filter(({ rule }) => forwardTargetGroups(rule).includes(group.TargetGroupArn)).map(({ rule }) => rule));
    return rows.map((row) => ({ ...row, tags: tags.get(row.rule.RuleArn) ?? {} }));
  }

  // Rules forwarding to the target group, on its load balancers, with their tags.
  async function rulesTo(group) {
    return (await listenerRows(group)).filter(({ rule }) => forwardTargetGroups(rule).includes(group.TargetGroupArn));
  }

  // Backends feeding the target group, whatever their tags: Auto Scaling groups attached to it, ECS services registered with
  // it, instances among its targets that no group owns.
  async function backendsOf(group) {
    const backends = [];
    for (const g of await pages((i) => autoscaling.describeAutoScalingGroups(i), 'AutoScalingGroups')) {
      if ((g.TargetGroupARNs ?? []).includes(group.TargetGroupArn)) backends.push({ kind: 'asg', id: g.AutoScalingGroupName, tags: tagsOf(g.Tags) });
    }
    for (const cluster of await pages((i) => ecs.listClusters(i), 'clusterArns', { in: 'nextToken', out: 'nextToken' })) {
      // 100 per page (ECS gives 10 by default): a cluster may run hundreds of services.
      const arns = await pages((i) => ecs.listServices({ ...i, cluster, maxResults: 100 }), 'serviceArns', { in: 'nextToken', out: 'nextToken' });
      for (const batch of chunks(arns, 10)) {
        const { services = [] } = await ecs.describeServices({ cluster, services: batch, include: ['TAGS'] });
        for (const service of services) {
          if ((service.loadBalancers ?? []).some((l) => l.targetGroupArn === group.TargetGroupArn)) backends.push({ kind: 'ecs', id: service.serviceArn, tags: tagsOf(service.tags, 'key', 'value') });
        }
      }
    }
    if (group.TargetType === 'instance') {
      const { TargetHealthDescriptions = [] } = await elbv2.describeTargetHealth({ TargetGroupArn: group.TargetGroupArn });
      const ids = TargetHealthDescriptions.map((d) => d.Target?.Id).filter((id) => id?.startsWith('i-'));
      if (ids.length) {
        const { Reservations = [] } = await ec2.describeInstances({ InstanceIds: ids });
        for (const instance of Reservations.flatMap((r) => r.Instances ?? [])) {
          const tags = tagsOf(instance.Tags);
          if (!tags[GROUP_TAG]) backends.push({ kind: 'instance', id: instance.InstanceId, tags });
        }
      }
    }
    return backends;
  }

  // Companion databases; with `skipMissing`, a database deleted since is left out (offboarding). One a request names that does not
  // exist is refused in RDS's words.
  async function databasesOf(list = [], { skipMissing = false } = {}) {
    const found = [];
    for (const { kind, id } of list) {
      try {
        if (kind === 'rds-cluster') {
          const { DBClusters: [db] = [] } = await rds.describeDBClusters({ DBClusterIdentifier: id });
          found.push({ kind, id, arn: db.DBClusterArn, tags: tagsOf(db.TagList) });
        } else {
          const { DBInstances: [db] = [] } = await rds.describeDBInstances({ DBInstanceIdentifier: id });
          found.push({ kind: 'rds-instance', id, arn: db.DBInstanceArn, tags: tagsOf(db.TagList) });
        }
      } catch (err) {
        if (!notFound(err, 'DBInstanceNotFoundFault', 'DBClusterNotFoundFault')) throw err;
        if (!skipMissing) throw new Refusal('invalid', err.message);
      }
    }
    return found;
  }

  function settingsProblems(settings = {}) {
    const problems = [];
    for (const [key, value] of Object.entries(settings)) {
      if (key === 'wakeMode') {
        if (!['any', 'browser'].includes(value)) problems.push('settings: wakeMode: must be any or browser');
      } else if (key === 'fallbackInstanceTypes') problems.push(...fallbackTypesProblems(value));
      else if (key === 'hibernate') {
        if (typeof value !== 'boolean') problems.push('settings: hibernate must be true or false');
      } else if (SETTINGS[key]) {
        const [min, max] = SETTINGS[key];
        if (!Number.isInteger(value) || value < min || value > max) problems.push(`settings: ${key}: must be a whole number from ${min} to ${max}`);
      } else if (IDLE_KEYS.includes(key)) problems.push(`settings: ${notForKind(key, 'http')}`);
      else problems.push(`settings: unknown setting ${key}`);
    }
    return problems;
  }

  // Quotas (scale design §6): room on the load balancer for the waker target group (100 target groups, not adjustable) and
  // the shadow rules (its rules quota), and in the region for the waker target group.
  async function quotaProblems(loadBalancerArn, { wakerExists, shadows, rules }) {
    const problems = [];
    const limits = Object.fromEntries(((await elbv2.describeAccountLimits({})).Limits ?? []).map((l) => [l.Name, Number(l.Max)]));
    const elb = { in: 'Marker', out: 'NextMarker' };
    if (!wakerExists) {
      const onBalancer = await pages((i) => elbv2.describeTargetGroups({ ...i, LoadBalancerArn: loadBalancerArn }), 'TargetGroups', elb);
      if (onBalancer.length >= TARGET_GROUPS_PER_ALB) problems.push(`the load balancer has ${onBalancer.length} target groups, its maximum (not adjustable): no room for the waker target group`);
    }
    const ruleMax = limits['rules-per-application-load-balancer'];
    if (ruleMax && shadows && rules + shadows > ruleMax) {
      problems.push(`the load balancer has ${rules} rules of the ${ruleMax} it may have: no room for ${shadows} shadow rule${shadows === 1 ? '' : 's'} (rules per Application Load Balancer, adjustable in Service Quotas)`);
    }
    const groupMax = limits['target-groups'];
    if (!wakerExists && groupMax) {
      const inRegion = await pages((i) => elbv2.describeTargetGroups(i), 'TargetGroups', elb);
      if (inRegion.length >= groupMax) problems.push(`the region has ${inRegion.length} target groups of the ${groupMax} it may have: no room for the waker target group (target groups per region, adjustable in Service Quotas)`);
    }
    return problems;
  }

  // A Kubernetes candidate: its owner behind the target group (never pods of another owner), the router's rights in its
  // namespace, and the Ingress the switch goes through. paths: the rules Dormeto's Ingress adds to the load balancer.
  // A new workload whose KEDA scales its owner to zero itself is refused, as on GKE; one already onboarded is left as it is.
  // `errors`: the problems that are an error the checks caught (EKS throttled, the API unreachable, a right AWS refuses), no finding
  // about the workload: the preview lists them as it always did, and an onboarding fails on them instead of refusing (refusedOnboarding).
  async function kubernetesChecks(kube, targetGroupArn, workloadId, { onboarded = false } = {}) {
    const refused = (problem) => ({ problems: [problem], errors: [], backends: [], paths: 0 });
    if (!SWITCHES.includes(kube.switch)) return refused(`kubernetes: switch must be ${SWITCHES.slice(0, -1).join(', ')} or ${SWITCHES.at(-1)}`);
    if (!kube.cluster || !kube.namespace || !OWNER_KINDS.includes(kube.owner?.kind) || !kube.owner?.name) return refused('kubernetes: cluster, namespace and an owner (Deployment or StatefulSet) are required');
    if (kube.switch !== 'rule' && !(kube.ingress?.name && Number.isInteger(kube.ingress.ruleIndex) && kube.ingress.service?.name)) return refused('kubernetes: this switch needs the Ingress (its name, rule index and Service)');
    const problems = [];
    const errors = [];
    const backends = [];
    let paths = 0;
    const cfg = { workloadId, appTargetGroupArn: targetGroupArn, wakerTargetGroupArn: '', kubernetes: kube };
    try {
      const k8s = await kubernetesOf(kube.cluster);
      const found = await k8sBackend({ elbv2, kubernetesOf: async () => k8s }, cfg);
      problems.push(...found.ignored.map((i) => i.reason));
      backends.push(...found.backends.map((b) => ({ kind: 'k8s', id: b.id, tagged: null })));
      // GKE's words (gcp/src/gke.mjs), pinned by both clouds' tests.
      if (found.backends.length && !onboarded && await kedaToZero(k8s, kube)) {
        problems.push(`KEDA scales ${kube.owner.kind} ${kube.namespace}/${kube.owner.name} to zero itself (minReplicaCount: 0): set it to 1 or more for Dormeto to nap it`);
      }
      const missing = await checkRights(k8s, kube.namespace);
      if (missing.length) problems.push(`the router may not ${missing.join('; ')} in namespace ${kube.namespace}: ${CLUSTER_ROLE}`);
      if (kube.switch !== 'rule') {
        const ref = `Ingress ${kube.namespace}/${kube.ingress.name}`;
        const customer = await k8s.get(ingressPath(kube.namespace, kube.ingress.name)).catch((err) => {
          if (err?.status === 404) return null;
          throw err;
        });
        if (!customer) problems.push(`${ref} not found in cluster ${kube.cluster}`);
        else {
          const group = customer.metadata?.annotations?.['alb.ingress.kubernetes.io/group.name'];
          if (kube.switch === 'patched-ingress' && group) problems.push(`${ref} is in IngressGroup ${group}: Dormeto adds its own Ingress to the group (switch ingress)`);
          try {
            if (kube.switch === 'ingress') paths = dormetoIngress(cfg, { app: 1, waker: 0 }, customer).spec.rules[0].http.paths.length;
            else patchedPaths(cfg, customer);
          } catch (err) {
            problems.push(err.message);
          }
        }
      }
    } catch (err) {
      errors.push(`cluster ${kube.cluster}: ${err.message}`);
      problems.push(...errors);
    }
    return { problems, errors, backends, paths };
  }

  // What onboarding would do, and why it cannot. `found` (onboard) receives the backends and databases it listed.
  // Without an id, the one of the target group (an explicit id: workloads named before 0.20.0, direct use).
  async function preview(event, found = {}) {
    // By resource: a standalone workload (vision standalone workloads design §5).
    if (event?.resourceArn !== undefined) return previewResource(event, found);
    return previewTargetGroup(event, found);
  }

  async function previewTargetGroup({ targetGroupArn, workloadId = targetGroupArn ? workloadIdOf(targetGroupArn) : undefined, name: wanted, settings, databases = [], kubernetes, tags = {} }, found = {}) {
    checkDatabases(databases);
    const problems = [];
    const name = wakerName(workloadId ?? '');
    const named = checkName(wanted);
    if (named.problem) problems.push(named.problem);
    // Dormeto's own labels (tags design, section 3), checked like the workload module's.
    // The result's tags are {} when invalid (ok is false then).
    const tagsFault = tagsProblem(tags);
    if (tagsFault) problems.push(tagsFault);
    if (!ID.test(workloadId ?? '')) problems.push('workload id: lowercase letters, digits and hyphens, not starting or ending with a hyphen');
    else if (name.length > NAME_MAX) problems.push(`workload id too long: ${name} exceeds the ${NAME_MAX} characters of a target group name`);
    problems.push(...settingsProblems(settings));
    const configs = await store.listConfigs();
    const existing = configs.find((c) => c.workloadId === workloadId);
    if (existing && existing.appTargetGroupArn !== targetGroupArn) problems.push(`workload ${workloadId} already exists with another target group`);
    const owner = configs.find((c) => c.appTargetGroupArn === targetGroupArn && c.workloadId !== workloadId);
    if (owner) problems.push(`the target group is already workload ${owner.workloadId}`);
    // Another workload has the id or the target group: the onboarding's refusal is a conflict (refusedOnboarding).
    if ((existing && existing.appTargetGroupArn !== targetGroupArn) || owner) found.exists = true;

    const group = await targetGroup(targetGroupArn);
    // The name people see: the one asked for, else the target group's.
    const result = { workloadId, name: named.name || (group?.TargetGroupName ?? ''), tags: tagsFault ? {} : tags, targetGroupArn, wakerTargetGroupName: name, loadBalancerArn: null, rules: [], backends: [], databases: [] };
    if (!group) return { ...result, ok: false, problems: [...problems, 'target group not found'] };
    if (!['instance', 'ip'].includes(group.TargetType)) problems.push(`target type ${group.TargetType} is not supported`);
    const lbs = group.LoadBalancerArns ?? [];
    if (!lbs.length) problems.push('the target group is not attached to a load balancer');
    if (lbs.length > 1) problems.push('the target group is attached to several load balancers');
    result.loadBalancerArn = lbs[0] ?? null;

    const waker = await wakerGroup(workloadId);
    if (waker && !waker.ours) problems.push(`target group ${waker.TargetGroupName} exists and is not the waker of ${workloadId}`);
    // ELB refuses a Lambda target group on a second load balancer (TargetGroupAssociationLimit, the EKS spike).
    if (waker?.ours && (waker.LoadBalancerArns ?? []).some((lb) => lb !== result.loadBalancerArn)) {
      problems.push(`the waker target group ${waker.TargetGroupName} is attached to another load balancer: a Lambda target group serves one load balancer`);
    }
    const kube = kubernetes ? await kubernetesChecks(kubernetes, targetGroupArn, workloadId, { onboarded: existing?.appTargetGroupArn === targetGroupArn }) : null;
    // The customer's rules of a workload switched by an Ingress are never changed (the controller owns them).
    const switchedBy = kube && kubernetes.switch === 'ingress' ? `covered by Dormeto's Ingress ${kubernetes.namespace}/${dormetoIngressName({ workloadId })}`
      : kube && kubernetes.switch === 'patched-ingress' ? `patched: the actions annotation of Ingress ${kubernetes.namespace}/${kubernetes.ingress?.name}` : null;
    const rows = await listenerRows(group);
    const plans = planRules(rows, { targetGroupArn, wakerArn: waker?.ours ? waker.TargetGroupArn : null, workloadId });
    for (const { rule, listener, tags } of rows.filter((r) => forwardTargetGroups(r.rule).includes(targetGroupArn) && !r.tags[SHADOWS_TAG])) {
      const groups = forwardTargetGroups(rule);
      const entry = { arn: rule.RuleArn, priority: rule.Priority, conditions: conditionsOf(rule) };
      if (rule.IsDefault) problems.push(`the listener default action of ${listener.Protocol}:${listener.Port} forwards to the target group (not supported yet)`);
      else if (groups.some((g) => g !== targetGroupArn && g !== waker?.TargetGroupArn)) problems.push(`rule ${rule.Priority} also forwards to other target groups`);
      else entry.action = switchedBy ?? planText(plans.find((p) => p.row.rule.RuleArn === rule.RuleArn && p.action !== 'orphan'));
      result.rules.push(entry);
    }
    // By priority, listener default rules last (DescribeRules gives no order across listeners).
    const rank = (r) => (r.priority === 'default' ? Infinity : Number(r.priority));
    result.rules.sort((a, b) => rank(a) - rank(b));
    if (lbs.length && !result.rules.length) problems.push('no rule forwards to the target group');
    if (result.loadBalancerArn) {
      // Rules Dormeto adds: shadows, or the rules of Dormeto's Ingress; none for a patched Ingress.
      const added = !kube || kubernetes.switch === 'rule' ? plans.filter((p) => p.action === 'shadow').length : kube.paths;
      problems.push(...await quotaProblems(result.loadBalancerArn, { wakerExists: Boolean(waker?.ours), shadows: added, rules: rows.filter((r) => !r.rule.IsDefault).length }));
    }

    if (kube) {
      // Its owner scales: nothing is tagged in AWS for it.
      found.backends = [];
      if (kube.errors.length) found.errors = kube.errors;
      problems.push(...kube.problems);
      result.backends.push(...kube.backends);
    } else {
      const backends = await backendsOf(group);
      found.backends = backends;
      if (!backends.length) problems.push('no backend: no instance, Auto Scaling group or ECS service feeds the target group');
      for (const b of backends) {
        const tagged = b.tags[WORKLOAD_TAG] ?? null;
        const standalone = standaloneOwner(configs, b);
        if (standalone) problems.push(standalone);
        else if (tagged && tagged !== workloadId) problems.push(`${KIND_TEXT[b.kind]} ${b.id} belongs to workload ${tagged}`);
        result.backends.push({ kind: b.kind, id: b.id, tagged });
      }
    }
    found.databases = await databasesOf(databases);
    for (const db of found.databases) {
      const tagged = db.tags[WORKLOAD_TAG] ?? null;
      const standalone = standaloneOwner(configs, db);
      if (standalone) problems.push(standalone);
      else if (tagged && tagged !== workloadId) problems.push(`${KIND_TEXT[db.kind]} ${db.id} belongs to workload ${tagged}`);
      result.databases.push({ kind: db.kind, id: db.id, tagged });
    }
    return { ...result, ok: problems.length === 0, problems };
  }

  // A resource is in one workload (design §2): a backend of a target group that is a standalone workload, or its companion, is named.
  function standaloneOwner(configs, b) {
    const backend = b.kind === 'asg' ? { kind: 'asg', name: b.id } : b;
    const owner = configs.find((c) => isStandalone(c) && (isResourceOf(c, backend) || b.tags?.[WORKLOAD_TAG] === c.workloadId));
    if (!owner) return null;
    const what = isResourceOf(owner, backend) ? 'is the standalone workload' : 'is a companion of the standalone workload';
    return `${KIND_TEXT[b.kind]} ${b.id} ${what} ${named(owner, owner.workloadId)}: offboard it first`;
  }

  // --- A standalone workload: onboarding by resource (vision standalone workloads design §2, §5) ---------------------------

  // Its settings: hibernate, the fallback instance types, and the settings of the levels a standalone workload has.
  function standaloneSettingsProblems(settings = {}) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return ['settings must be an object'];
    const problems = [];
    for (const [key, value] of Object.entries(settings)) {
      if (key === 'hibernate') {
        if (typeof value !== 'boolean') problems.push('settings: hibernate must be true or false');
      } else if (key === 'fallbackInstanceTypes') problems.push(...fallbackTypesProblems(value));
      else problems.push(...defaultsProblems({ [key]: value }, { workload: true, kind: 'standalone' }).map((p) => `settings: ${p}`));
    }
    return problems;
  }

  // Every target group of the region with its targets' ids (instance targets only): whether an instance feeds one.
  async function instanceTargetGroups() {
    const groups = (await pages((i) => elbv2.describeTargetGroups(i), 'TargetGroups', { in: 'Marker', out: 'NextMarker' })).filter((g) => g.TargetType === 'instance');
    const found = [];
    for (const g of groups) {
      const { TargetHealthDescriptions = [] } = await elbv2.describeTargetHealth({ TargetGroupArn: g.TargetGroupArn });
      found.push({ name: g.TargetGroupName, ids: TargetHealthDescriptions.map((d) => d.Target?.Id) });
    }
    return found;
  }

  // The resource as a backend ({ kind, id, arn?, tags }: what tag() and untag() take), its label and its default name, with the
  // reasons it cannot be a standalone workload: the backend modules' own (what they cannot stop) and "it belongs to an HTTP workload".
  // `eligibility: false` (offboarding): the resource and its tags only, no target group read.
  async function resourceOf(resourceArn, { eligibility = true } = {}) {
    const resource = resourceKindOf(resourceArn);
    if (!resource) return { problems: [`the resource must be the ARN of ${RESOURCES_TEXT}`] };
    const label = `${KIND_TEXT[resource.kind]} ${resource.id}`;
    const problems = [];
    const feeds = (arn) => problems.push(`${label} feeds target group ${targetGroupName(arn)}: it belongs to an HTTP workload (onboard its target group)`);
    const gone = { label, problems: [`${label} not found`] };
    if (resource.kind === 'instance') {
      let instance;
      try {
        const { Reservations = [] } = await ec2.describeInstances({ InstanceIds: [resource.id] });
        instance = Reservations.flatMap((r) => r.Instances ?? []).find((i) => i.InstanceId === resource.id);
      } catch (err) {
        if (!notFound(err, 'InvalidInstanceID.NotFound', 'InvalidInstanceID.Malformed')) throw err;
      }
      if (!instance) return gone;
      if (['terminated', 'shutting-down'].includes(instance.State?.Name)) return { label, problems: [`${label} is terminated`] };
      const tags = tagsOf(instance.Tags);
      if (tags[GROUP_TAG]) problems.push(`${label} is in Auto Scaling group ${tags[GROUP_TAG]}: onboard the group (it would replace a stopped instance)`);
      if (instance.RootDeviceType === 'instance-store') problems.push(`${label} has an instance store root volume: it cannot be stopped`);
      if (instance.InstanceLifecycle === 'spot') problems.push(`${label} is a Spot instance: Dormeto stops On-Demand instances only`);
      if (eligibility && !tags[GROUP_TAG]) for (const g of await instanceTargetGroups()) if (g.ids.includes(resource.id)) problems.push(`${label} feeds target group ${g.name}: it belongs to an HTTP workload (onboard its target group)`);
      return { backend: { kind: 'instance', id: resource.id, tags }, label, name: tags.Name || resource.id, problems };
    }
    if (resource.kind === 'asg') {
      const { AutoScalingGroups: [group] = [] } = await autoscaling.describeAutoScalingGroups({ AutoScalingGroupNames: [resource.id] });
      if (!group) return gone;
      const tags = tagsOf(group.Tags);
      for (const arn of group.TargetGroupARNs ?? []) feeds(arn);
      if (Object.keys(tags).some((key) => EKS_NODE_TAG.test(key))) problems.push(`${label} holds EKS nodes: onboard the Kubernetes workloads that run on them`);
      return { backend: { kind: 'asg', id: resource.id, tags }, label, name: resource.id, problems };
    }
    if (resource.kind === 'ecs') {
      const cluster = resource.id.includes('/') ? resource.id.split('/')[0] : 'default';
      let service;
      try {
        ({ services: [service] = [] } = await ecs.describeServices({ cluster, services: [resourceArn], include: ['TAGS'] }));
      } catch (err) {
        if (!notFound(err, 'ClusterNotFoundException', 'ServiceNotFoundException')) throw err;
      }
      if (!service || service.status === 'INACTIVE') return gone;
      for (const lb of service.loadBalancers ?? []) if (lb.targetGroupArn) feeds(lb.targetGroupArn);
      if (service.schedulingStrategy === 'DAEMON') problems.push(`${label} uses the daemon scheduling strategy: it has no desired count to set to 0`);
      return { backend: { kind: 'ecs', id: resourceArn, tags: tagsOf(service.tags, 'key', 'value') }, label, name: resource.id.split('/').at(-1), problems };
    }
    let db;
    try {
      if (resource.kind === 'rds-cluster') ({ DBClusters: [db] = [] } = await rds.describeDBClusters({ DBClusterIdentifier: resource.id }));
      else ({ DBInstances: [db] = [] } = await rds.describeDBInstances({ DBInstanceIdentifier: resource.id }));
    } catch (err) {
      if (!notFound(err, 'DBInstanceNotFoundFault', 'DBClusterNotFoundFault')) throw err;
    }
    if (!db) return gone;
    // The reasons of rds.mjs's discovery: what RDS cannot stop, or stops through its cluster.
    if (db.DBClusterIdentifier && resource.kind === 'rds-instance') problems.push(`${label} is a member of Aurora cluster ${db.DBClusterIdentifier}: onboard the cluster`);
    if (db.ReadReplicaSourceDBInstanceIdentifier) problems.push(`${label} is a read replica: it cannot be stopped`);
    if (db.EngineMode === 'serverless') problems.push(`${label} is Aurora Serverless v1: it cannot be stopped`);
    return { backend: { kind: resource.kind, id: resource.id, arn: resourceArn, tags: tagsOf(db.TagList) }, label, name: resource.id, problems };
  }

  // What onboarding the resource would do, and why it cannot (design §2): `{ ok, problems, workloadId, kind, name, tags, resourceArn,
  // resource, databases }`. `found` (onboard) receives the resource and the databases read.
  async function previewResource({ resourceArn, name: wanted, settings, databases: asked, tags = {} }, found = {}) {
    // None, as before, when the request sends null.
    const databases = asked ?? [];
    checkDatabases(databases);
    const workloadId = workloadIdOf(String(resourceArn));
    const problems = [];
    const checkedName = checkName(wanted);
    if (checkedName.problem) problems.push(checkedName.problem);
    const tagsFault = tagsProblem(tags);
    if (tagsFault) problems.push(tagsFault);
    problems.push(...standaloneSettingsProblems(settings));
    const result = { workloadId, kind: 'standalone', name: checkedName.name || '', tags: tagsFault ? {} : tags, resourceArn, resource: null, databases: [] };
    const read = await resourceOf(resourceArn);
    problems.push(...read.problems);
    if (!read.backend) return { ...result, ok: false, problems };
    const { backend, label } = read;
    found.resource = backend;
    result.name ||= read.name;
    const configs = await store.listConfigs();
    const byId = (id) => configs.find((c) => c.workloadId === id);
    const tagged = backend.tags[WORKLOAD_TAG] ?? null;
    result.resource = { kind: backend.kind, id: backend.id, tagged };
    if (byId(workloadId)) {
      problems.push(`${label} is already onboarded: workload ${named(byId(workloadId), workloadId)}`);
      found.exists = true;
    } else if (tagged && tagged !== workloadId) problems.push(`${label} belongs to workload ${named(byId(tagged), tagged)}`);
    const companionOf = configs.find((c) => c.workloadId !== workloadId && (c.databases ?? []).some((d) => d.kind === backend.kind && d.id === backend.id));
    // Its tag already said whose it is.
    if (companionOf && tagged !== companionOf.workloadId) problems.push(`${label} is a companion of workload ${named(companionOf, companionOf.workloadId)}`);
    found.databases = await databasesOf(databases);
    for (const db of found.databases) {
      const dbLabel = `${KIND_TEXT[db.kind]} ${db.id}`;
      const dbTagged = db.tags[WORKLOAD_TAG] ?? null;
      if (db.kind === backend.kind && db.id === backend.id) problems.push(`${dbLabel} is the workload's resource, not its companion`);
      else if (dbTagged && dbTagged !== workloadId) problems.push(`${dbLabel} belongs to workload ${named(byId(dbTagged), dbTagged)}`);
      result.databases.push({ kind: db.kind, id: db.id, tagged: dbTagged });
    }
    return { ...result, ok: problems.length === 0, problems };
  }

  // An onboarding its preview refuses, with every problem: a conflict when the workload, its target group or its resource is another
  // workload already (`found.exists`, the preview's), else invalid, as Google Cloud's onboarding refuses (exists, not-eligible). With a
  // problem that is an error a check caught (`found.errors`), it is a failure, in the same words: nothing was declined.
  function refusedOnboarding(workloadId, checked, found) {
    const message = `cannot onboard ${workloadId}: ${checked.problems.join('; ')}`;
    return found.errors?.length ? new Error(message) : new Refusal(found.exists ? 'conflict' : 'invalid', message);
  }

  // An onboarding that stopped part-way, with what its undo did. A refusal stays one once everything is undone; with something left
  // behind it is a failure, as any other cause is (AWS's own error, a right the role lacks).
  function undoneError(workloadId, err, failed) {
    const message = `cannot onboard ${workloadId}: ${err.message} (${failed.length ? `undo incomplete: ${failed.map((s) => `${s.name}: ${s.detail}`).join('; ')}` : 'undone'})`;
    return err instanceof Refusal && !failed.length ? new Refusal(err.code, message) : new Error(message);
  }

  // Tag the resource and its databases, write the record and the run (design §5): no waker target group, no rule. Undone when it fails.
  async function onboardResource({ resourceArn, name, settings = {}, databases = [], tags = {}, by }) {
    const found = {};
    const checked = await previewResource({ resourceArn, name, settings, databases, tags }, found);
    const { workloadId } = checked;
    if (!checked.ok) throw refusedOnboarding(workloadId, checked, found);
    const steps = [];
    const step = (stepName, done, detail) => steps.push({ name: stepName, status: done ? 'done' : 'skipped', ...(detail ? { detail } : {}) });
    const tagged = [];
    try {
      const untagged = [found.resource, ...found.databases].filter((b) => !b.tags[WORKLOAD_TAG]);
      for (const b of untagged) {
        await tag(b, workloadId);
        tagged.push({ kind: b.kind, id: b.id, ...(b.arn ? { arn: b.arn } : {}) });
      }
      step('tag resource and databases', untagged.length > 0, untagged.map((b) => `${KIND_TEXT[b.kind]} ${b.id}`).join(', '));
      // Another onboarding may have tagged one at once (the preview read them before): read again, and give way, naming it.
      const configs = await store.listConfigs();
      for (const b of untagged) {
        const owner = (await currentTags(b))?.[WORKLOAD_TAG];
        if (owner && owner !== workloadId) {
          // Its tag is the other workload's now: not ours to remove.
          tagged.splice(tagged.findIndex((t) => t.kind === b.kind && t.id === b.id), 1);
          throw new Refusal('invalid', `${KIND_TEXT[b.kind]} ${b.kind === 'ecs' ? resourceKindOf(b.id)?.id ?? b.id : b.id} belongs to workload ${named(configs.find((c) => c.workloadId === owner), owner)}`);
        }
      }
      // A setting sent null is left to the levels, as one not sent.
      const own = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null));
      await store.putConfig(workloadId, {
        workloadId, kind: 'standalone', resourceArn, name: checked.name, tags: checked.tags, databases, ...own,
        inherits: STANDALONE_KEYS.filter((key) => !Object.hasOwn(own, key)),
        source: 'manager', onboardedBy: by ?? 'unknown', onboardedAt: new Date(now()).toISOString(), tagged,
      });
      await store.initRun(workloadId, now());
      step('workload configuration', true);
      log.info('Onboarded', { workloadId, resourceArn, by, steps: steps.filter((x) => x.status === 'done').map((x) => x.name) });
      return { steps, workload: { workloadId, name: checked.name } };
    } catch (err) {
      const undo = await cleanStandalone(workloadId, { resourceArn, databases, tagged });
      const failed = undo.filter((x) => x.status === 'failed');
      log.warn('OnboardUndone', { workloadId, error: err.message, failed: failed.map((x) => x.name) });
      throw undoneError(workloadId, err, failed);
    }
  }

  // Offboarding a standalone workload: the tags this onboarding added (recorded, or still carrying its marker on the resource and the
  // databases), then the record. Nothing else was added.
  async function cleanStandalone(workloadId, { resourceArn, databases = [], tagged = [] }, last = async () => {}) {
    const steps = [];
    // A work answers false (skipped), a detail (done), or { skipped: true, detail } (skipped, with what it skipped).
    const run = async (stepName, work) => {
      try {
        const answer = await work();
        const skipped = answer === false || answer?.skipped === true;
        const detail = typeof answer === 'string' ? answer : answer?.detail;
        steps.push({ name: stepName, status: skipped ? 'skipped' : 'done', ...(detail ? { detail } : {}) });
      } catch (err) {
        steps.push({ name: stepName, status: 'failed', detail: err.message });
      }
    };
    await run('untag resource and databases', async () => {
      const read = resourceArn ? await resourceOf(resourceArn, { eligibility: false }).catch(() => ({})) : {};
      const marked = [...(read.backend ? [read.backend] : []), ...(await databasesOf(databases, { skipMissing: true }))]
        .filter((b) => b.tags[WORKLOAD_TAG] === workloadId && b.tags[MARKER_TAG] === MARKER);
      const all = [...tagged, ...marked.filter((b) => !tagged.some((t) => t.kind === b.kind && t.id === b.id))];
      const done = [];
      const missing = [];
      for (const b of all) {
        try {
          await untag(b);
          done.push(`${KIND_TEXT[b.kind]} ${b.id}`);
        } catch (err) {
          // Deleted since onboarding: nothing to untag, said in the step.
          if (!notFound(err, 'InvalidInstanceID.NotFound', 'ValidationError', 'ResourceNotFoundException', 'ServiceNotFoundException', 'DBInstanceNotFoundFault', 'DBClusterNotFoundFault')) throw err;
          missing.push(`${KIND_TEXT[b.kind]} ${b.id}`);
        }
      }
      const detail = [done.join(', '), missing.length ? `gone, skipped: ${missing.join(', ')}` : ''].filter(Boolean).join('; ');
      return done.length ? detail : { skipped: true, detail };
    });
    await run('workload configuration', async () => {
      if (steps.some((x) => x.status === 'failed')) return false;
      if (!(await store.getConfig(workloadId)) && !(await store.getRun(workloadId))) return false;
      await last();
      await store.deleteWorkload(workloadId);
      return true;
    });
    return steps;
  }

  // Tag a backend with the workload and the marker (only if it has no dormeto:workload tag yet).
  async function tag(b, workloadId) {
    const tags = { [WORKLOAD_TAG]: workloadId, [MARKER_TAG]: MARKER };
    if (b.kind === 'instance') await ec2.createTags({ Resources: [b.id], Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) });
    else if (b.kind === 'asg') await autoscaling.createOrUpdateTags({ Tags: Object.entries(tags).map(([Key, Value]) => ({ ResourceId: b.id, ResourceType: 'auto-scaling-group', Key, Value, PropagateAtLaunch: false })) });
    else if (b.kind === 'ecs') await ecs.tagResource({ resourceArn: b.id, tags: Object.entries(tags).map(([key, value]) => ({ key, value })) });
    else await rds.addTagsToResource({ ResourceName: b.arn, Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) });
  }

  async function untag(b) {
    const keys = [WORKLOAD_TAG, MARKER_TAG];
    if (b.kind === 'instance') await ec2.deleteTags({ Resources: [b.id], Tags: keys.map((Key) => ({ Key })) });
    else if (b.kind === 'asg') await autoscaling.deleteTags({ Tags: keys.map((Key) => ({ ResourceId: b.id, ResourceType: 'auto-scaling-group', Key })) });
    else if (b.kind === 'ecs') await ecs.untagResource({ resourceArn: b.id, tagKeys: keys });
    else await rds.removeTagsFromResource({ ResourceName: b.arn, TagKeys: keys });
  }

  async function onboard(event) {
    if (event?.resourceArn !== undefined) return onboardResource(event);
    return onboardTargetGroup(event);
  }

  async function onboardTargetGroup({ targetGroupArn, workloadId = targetGroupArn ? workloadIdOf(targetGroupArn) : undefined, name, settings = {}, databases = [], kubernetes, tags = {}, by }) {
    // The backends and databases its preview listed: listed once per onboarding.
    const found = {};
    const checked = await previewTargetGroup({ workloadId, targetGroupArn, name, settings, databases, kubernetes, tags }, found);
    if (!checked.ok) throw refusedOnboarding(workloadId, checked, found);
    const steps = [];
    const step = (name, done, detail) => steps.push({ name, status: done ? 'done' : 'skipped', ...(detail ? { detail } : {}) });
    // Only a new workload is undone on a failure, and only once something changed: a failing run on an existing workload
    // leaves it as it was (run it again).
    const fresh = !(await store.getConfig(workloadId));
    let changed = false;
    // What this onboarding tagged: recorded in the configuration, removed by offboarding (and by an undo).
    const tagged = [];
    try {
      const group = await targetGroup(targetGroupArn);
      const untagged = [...found.backends, ...found.databases].filter((b) => !b.tags[WORKLOAD_TAG]);
      for (const b of untagged) {
        changed = true;
        await tag(b, workloadId);
        tagged.push({ kind: b.kind, id: b.id, ...(b.arn ? { arn: b.arn } : {}) });
      }
      step('tag backends', untagged.length > 0, untagged.map((b) => `${KIND_TEXT[b.kind]} ${b.id}`).join(', '));

      let waker = await wakerGroup(workloadId);
      if (!waker) {
        changed = true;
        waker = (await elbv2.createTargetGroup({
          Name: wakerName(workloadId), TargetType: 'lambda', Tags: [{ Key: WORKLOAD_TAG, Value: workloadId }, { Key: ROUTER_TAG, Value: router.name }],
        })).TargetGroups[0];
        await elbv2.modifyTargetGroupAttributes({ TargetGroupArn: waker.TargetGroupArn, Attributes: [{ Key: 'lambda.multi_value_headers.enabled', Value: 'true' }] });
        step('waker target group', true, waker.TargetGroupName);
      } else step('waker target group', false, waker.TargetGroupName);

      // The router's own permission (dormeto-alb) lets the load balancers invoke the waker from its target groups.
      const { TargetHealthDescriptions = [] } = await elbv2.describeTargetHealth({ TargetGroupArn: waker.TargetGroupArn });
      const registered = TargetHealthDescriptions.some((d) => d.Target?.Id === router.wakerFunctionArn);
      // A permission just created (a router just installed) takes seconds to be seen by the load balancer: retry meanwhile.
      for (let attempt = 1; !registered; attempt += 1) {
        try {
          await elbv2.registerTargets({ TargetGroupArn: waker.TargetGroupArn, Targets: [{ Id: router.wakerFunctionArn }] });
          break;
        } catch (err) {
          if (attempt >= 10 || !/does not have permission to invoke/.test(err.message ?? '')) throw err;
          await sleep(3000);
        }
      }
      step('register waker', !registered);

      if (!(await store.getConfig(workloadId))) {
        const lb = checked.loadBalancerArn;
        await store.putConfig(workloadId, {
          workloadId, name: checked.name, tags: checked.tags, appTargetGroupArn: targetGroupArn, wakerTargetGroupArn: waker.TargetGroupArn,
          loadBalancerDimension: lb.slice(lb.indexOf('loadbalancer/') + 'loadbalancer/'.length), appTargetGroupDimension: targetGroupArn.split(':').at(-1),
          instanceIds: [], ...DEFAULTS, ...(kubernetes ? { wakeTimeoutSeconds: KUBERNETES_WAKE_TIMEOUT } : {}), ...(databases.length ? { wakeTimeoutSeconds: DATABASE_WAKE_TIMEOUT } : {}), ...settings,
          // What the onboarding did not send is the levels' (settings at scale design §7): its value above stays for an older router.
          inherits: SCALAR_KEYS.filter((key) => !Object.hasOwn(settings, key)),
          noWakeRules: [], wakeRules: [], admin: { enabled: false, secretHash: '', secretParameter: '' },
          source: 'manager', onboardedBy: by ?? 'unknown', onboardedAt: new Date(now()).toISOString(), databases, tagged,
          ...(kubernetes ? { kubernetes: kubernetesConfig(kubernetes) } : {}),
        });
        await store.initRun(workloadId, now());
        step('workload configuration', true);
      } else step('workload configuration', false);

      const cfg = await store.getConfig(workloadId);
      if (cfg.kubernetes?.switch === 'ingress') {
        // Dormeto's Ingress in the customer's group, applied once the load balancer shows it (else undone).
        const written = await applyIngressRoute({ elbv2, kubernetesOf }, cfg, 'app', { sleep, now });
        step('Dormeto Ingress', written.length > 0, written.map((n) => `Ingress ${cfg.kubernetes.namespace}/${n}`).join(', '));
      } else if (cfg.kubernetes?.switch === 'patched-ingress') {
        // The customer's lone Ingress patched; what it replaced is kept for offboarding.
        const { namespace, ingress } = cfg.kubernetes;
        const patched = await patchCustomerIngress({ kubernetesOf }, cfg, { app: 1, waker: 0 });
        if (!ingress.original) await store.putConfig(workloadId, { ...cfg, kubernetes: { ...cfg.kubernetes, ingress: { ...ingress, original: patched.original } } });
        await waitRoute({ elbv2, kubernetesOf }, cfg, 'app', { ingress: { namespace, name: ingress.name }, sleep, now });
        step('patch Ingress', patched.changed, `Ingress ${namespace}/${ingress.name}`);
      } else {
        const applied = await applyRules({ ...group, LoadBalancerArns: [checked.loadBalancerArn] }, workloadId, waker.TargetGroupArn, { app: 1, waker: 0 });
        step('instrument rules', applied.length > 0, applied.map((a) => a.detail).join(', '));
      }
      log.info('Onboarded', { workloadId, targetGroupArn, by, steps: steps.filter((s) => s.status === 'done').map((s) => s.name) });
      return { steps, workload: { workloadId, name: checked.name, wakerTargetGroupArn: waker.TargetGroupArn } };
    } catch (err) {
      if (!fresh || !changed) throw err;
      // Undo: whatever was done is removed, step by step, going on after a failed step.
      const undo = await clean(workloadId, targetGroupArn, databases, tagged, kubernetes ? kubernetesConfig(kubernetes) : null);
      const failed = undo.filter((s) => s.status === 'failed');
      log.warn('OnboardUndone', { workloadId, error: err.message, failed: failed.map((s) => s.name) });
      throw undoneError(workloadId, err, failed);
    }
  }

  // Shadows to create, mirror, move or remove, rules to instrument in place: what changed, as { kind, detail }. `weights`
  // follow the workload's state (a shadow created while it sleeps sends to the waker).
  async function applyRules(group, workloadId, wakerArn, weights) {
    const changed = [];
    const change = (kind, detail) => changed.push({ kind, detail });
    const rows = await listenerRows(group);
    for (const plan of planRules(rows, { targetGroupArn: group.TargetGroupArn, wakerArn, workloadId })) {
      const { rule } = plan.row;
      if (plan.action === 'shadow') {
        change('shadow created', `shadow of rule ${rule.Priority} at ${plan.priority}`);
        await elbv2.createRule({
          ListenerArn: plan.row.listener.ListenerArn, Priority: plan.priority, Conditions: cleanConditions(rule.Conditions),
          Actions: [{ Type: 'forward', ForwardConfig: {
            TargetGroups: [{ TargetGroupArn: group.TargetGroupArn, Weight: weights.app }, { TargetGroupArn: wakerArn, Weight: weights.waker }],
            TargetGroupStickinessConfig: rule.Actions[0].ForwardConfig?.TargetGroupStickinessConfig ?? { Enabled: false },
          } }],
          Tags: [{ Key: WORKLOAD_TAG, Value: workloadId }, { Key: SHADOWS_TAG, Value: rule.RuleArn }],
        });
      } else if (plan.action === 'mirror' || (plan.action === 'move' && plan.mirror)) {
        change('shadow conditions mirrored', `shadow of rule ${rule.Priority}: ${conditionsOf(rule)}`);
        await elbv2.modifyRule({ RuleArn: plan.shadow.rule.RuleArn, Conditions: cleanConditions(rule.Conditions) });
      }
      if (plan.action === 'move') {
        change('shadow moved', `shadow of rule ${rule.Priority} from ${plan.shadow.rule.Priority} to ${plan.priority}`);
        await elbv2.setRulePriorities({ RulePriorities: [{ RuleArn: plan.shadow.rule.RuleArn, Priority: plan.priority }] });
      } else if (plan.action === 'orphan') {
        change('shadow removed', `shadow at ${rule.Priority}: ${plan.reason}`);
        await elbv2.deleteRule({ RuleArn: rule.RuleArn });
      } else if (plan.action === 'in place') {
        change('rule instrumented in place', `rule ${rule.Priority} (${plan.reason})`);
        await elbv2.modifyRule({ RuleArn: rule.RuleArn, Actions: instrumentedActions(rule.Actions, group.TargetGroupArn, wakerArn, weights) }).catch((err) => {
          throw COGNITO_REFUSED.test(err.message ?? '') ? new Error(cognitoText(rule)) : err;
        });
        await elbv2.addTags({ ResourceArns: [rule.RuleArn], Tags: [{ Key: WORKLOAD_TAG, Value: workloadId }] });
      } else if (plan.action === 'instrumented' && plan.row.tags[WORKLOAD_TAG] !== workloadId) {
        change('rule tag restored', `rule ${rule.Priority}`);
        await elbv2.addTags({ ResourceArns: [rule.RuleArn], Tags: [{ Key: WORKLOAD_TAG, Value: workloadId }] });
      }
    }
    return changed;
  }

  // Current tags of a backend recorded at onboarding, null when it is gone.
  async function currentTags(b) {
    try {
      if (b.kind === 'instance') {
        const { Reservations = [] } = await ec2.describeInstances({ InstanceIds: [b.id] });
        const instance = Reservations.flatMap((r) => r.Instances ?? [])[0];
        return instance ? tagsOf(instance.Tags) : null;
      }
      if (b.kind === 'asg') {
        const { AutoScalingGroups: [g] = [] } = await autoscaling.describeAutoScalingGroups({ AutoScalingGroupNames: [b.id] });
        return g ? tagsOf(g.Tags) : null;
      }
      if (b.kind === 'ecs') {
        const cluster = b.id.split(':service/')[1]?.split('/')[0];
        const { services: [svc] = [] } = await ecs.describeServices({ cluster, services: [b.id], include: ['TAGS'] });
        return svc ? tagsOf(svc.tags, 'key', 'value') : null;
      }
      const [db] = await databasesOf([{ kind: b.kind, id: b.id }], { skipMissing: true });
      return db ? db.tags : null;
    } catch (err) {
      if (notFound(err, 'InvalidInstanceID.NotFound', 'ServiceNotFoundException', 'ClusterNotFoundException')) return null;
      throw err;
    }
  }

  // Re-apply what drifted (R4c): rules and shadows, backend tags, the waker target group; each repair is a drift event.
  async function repair({ workloadId, by = 'check' }) {
    const cfg = await store.getConfig(workloadId);
    if (!cfg?.source) return { repaired: [], skipped: 'not onboarded by the manager' };
    // No rule, no waker target group: nothing drifts that the onboarder repairs (vision standalone workloads design §5).
    if (isStandalone(cfg)) return { repaired: [], skipped: 'a standalone workload has no route to repair' };
    if ((await store.getPauses(workloadId)).some((p) => p.reason === 'offboarding')) return { repaired: [], skipped: 'being offboarded' };
    const run = await store.getRun(workloadId);
    const repairs = [];
    for (const b of cfg.tagged ?? []) {
      const tags = await currentTags(b);
      if (tags && tags[WORKLOAD_TAG] !== workloadId) {
        await tag(b, workloadId);
        repairs.push({ kind: 'backend tag restored', detail: `${KIND_TEXT[b.kind]} ${b.id}` });
      }
    }
    // During a nap or a wake the controller owns the route and switches it both ways (an aborted nap sends it back to
    // the application while the state is still NAPPING): a repair then would undo its switch. Like the controller's
    // check, nothing is expected of the route then; a real drift waits for the next check, at most 5 minutes.
    const transition = run?.state === 'NAPPING' || run?.state === 'WAKING';
    const waker = transition ? null : await wakerGroup(workloadId);
    const group = transition ? null : await targetGroup(cfg.appTargetGroupArn);
    // Asleep or failed: the instrumentation sends to the waker; awake, to the application.
    const target = run?.state === 'AWAKE' ? 'app' : 'waker';
    if (transition) {
      // Nothing of the route is read or written.
    } else if (cfg.kubernetes && cfg.kubernetes.switch !== 'rule') {
      // The controller owns the rules of an Ingress switch: the Ingress is applied again, never a rule.
      const [reason] = await ingressDrift({ elbv2, kubernetesOf }, cfg, target);
      const ingress = cfg.kubernetes.switch === 'ingress';
      const written = ingress ? (await applyIngressRoute({ elbv2, kubernetesOf }, cfg, target, { wait: false })).length > 0
        : (await patchCustomerIngress({ kubernetesOf }, cfg, weightsOf(target))).changed;
      if (written) repairs.push({ kind: ingress ? 'Dormeto Ingress re-applied' : 'Ingress patch re-applied', detail: reason ?? `the weights for the ${target}` });
    } else if (waker?.ours && group) {
      repairs.push(...await applyRules(group, workloadId, waker.TargetGroupArn, weightsOf(target)));
    }
    const at = new Date(now()).toISOString();
    for (const e of repairs) await store.putDrift(workloadId, { at, by, ...e });
    if (repairs.length) log.warn('DriftRepaired', { workloadId, by, repaired: repairs.map((e) => `${e.kind}: ${e.detail}`) });
    return transition ? { repaired: repairs, skipped: `the route is left alone while the workload is ${run.state}: the next check repairs it` } : { repaired: repairs };
  }

  // Remove the instrumentation, step by step, each step going on whatever the others did: rules first (traffic stays on
  // the application), then the waker target group (in use by rules until then), the permission, the tags, the workload.
  async function clean(workloadId, targetGroupArn, databases = [], tagged = [], kubernetes = null, last = async () => {}) {
    const steps = [];
    const run = async (name, work) => {
      try {
        const detail = await work();
        steps.push({ name, status: detail === false ? 'skipped' : 'done', ...(typeof detail === 'string' && detail ? { detail } : {}) });
      } catch (err) {
        steps.push({ name, status: 'failed', detail: err.message });
      }
    };
    const group = targetGroupArn ? await targetGroup(targetGroupArn) : null;
    const found = await wakerGroup(workloadId);
    const waker = found?.ours ? found : null;
    // A Kubernetes switch goes first, the customer's own Ingress then taking the requests again.
    const ingressSwitched = kubernetes && kubernetes.switch !== 'rule';
    if (ingressSwitched) {
      await run('Kubernetes switch', async () => {
        const { namespace, ingress } = kubernetes;
        if (kubernetes.switch === 'patched-ingress') {
          const { changed } = await restoreCustomerIngress({ kubernetesOf }, { workloadId, kubernetes }, ingress.original);
          return changed ? `Ingress ${namespace}/${ingress.name} restored` : false;
        }
        const name = dormetoIngressName({ workloadId });
        try {
          await (await kubernetesOf(kubernetes.cluster)).remove(ingressPath(namespace, name));
        } catch (err) {
          if (err?.status === 404) return false;
          throw err;
        }
        return `Ingress ${namespace}/${name} removed`;
      });
    }
    await run('restore rules', async () => {
      // An Ingress switch's rules are the controller's (never changed: decision 4); restoring the Ingress was the restore.
      if (!group || ingressSwitched) return false;
      let restored = 0;
      for (const { rule, tags } of await rulesTo(group)) {
        // Shadows go first: traffic falls back to the customer's rules, which forward to the application.
        if (tags[SHADOWS_TAG] && tags[WORKLOAD_TAG] === workloadId) {
          await elbv2.deleteRule({ RuleArn: rule.RuleArn });
          restored += 1;
          continue;
        }
        if (waker && forwardTargetGroups(rule).includes(waker.TargetGroupArn)) {
          await elbv2.modifyRule({ RuleArn: rule.RuleArn, Actions: instrumentedActions(rule.Actions, targetGroupArn, null) });
          restored += 1;
        }
        if (tags[WORKLOAD_TAG] === workloadId) {
          await elbv2.removeTags({ ResourceArns: [rule.RuleArn], TagKeys: [WORKLOAD_TAG] });
          restored += 1;
        }
      }
      return restored > 0;
    });
    await run('waker target group', async () => {
      if (!waker) return false;
      // The controller removes the rules of an Ingress switch on its own: the waker target group is in use until then.
      for (const deadline = now() + RELEASE_MS; ingressSwitched && (await targetGroup(waker.TargetGroupArn))?.LoadBalancerArns?.length && now() < deadline;) await sleep(3000);
      await elbv2.deregisterTargets({ TargetGroupArn: waker.TargetGroupArn, Targets: [{ Id: router.wakerFunctionArn }] });
      await elbv2.deleteTargetGroup({ TargetGroupArn: waker.TargetGroupArn });
      return waker.TargetGroupName;
    });
    await run('invoke permission', async () => {
      try {
        await lambda.removePermission({ FunctionName: router.wakerFunctionName, StatementId: `alb-${workloadId}` });
        return true;
      } catch (err) {
        if (notFound(err, 'ResourceNotFoundException')) return false;
        throw err;
      }
    });
    await run('untag backends', async () => {
      // What onboarding recorded, and what still carries its marker among the backends of the target group.
      const marked = [...(group ? await backendsOf(group) : []), ...(await databasesOf(databases, { skipMissing: true }))]
        .filter((b) => b.tags[WORKLOAD_TAG] === workloadId && b.tags[MARKER_TAG] === MARKER);
      const found = [...tagged, ...marked.filter((b) => !tagged.some((t) => t.kind === b.kind && t.id === b.id))];
      const done = [];
      for (const b of found) {
        try {
          await untag(b);
          done.push(`${KIND_TEXT[b.kind]} ${b.id}`);
        } catch (err) {
          // Deleted since onboarding: nothing to untag.
          if (!notFound(err, 'InvalidInstanceID.NotFound', 'ValidationError', 'ResourceNotFoundException', 'ServiceNotFoundException', 'DBInstanceNotFoundFault', 'DBClusterNotFoundFault')) throw err;
        }
      }
      return done.length ? done.join(', ') : false;
    });
    await run('workload configuration', async () => {
      // An incomplete offboarding keeps what it needs to finish when run again.
      if (steps.some((x) => x.status === 'failed')) return false;
      if (!(await store.getConfig(workloadId)) && !(await store.getRun(workloadId))) return false;
      await last();
      await store.deleteWorkload(workloadId);
      return true;
    });
    return steps;
  }

  // An asleep Kubernetes workload gets its replicas back (KEDA unpaused) before its switch goes, so the customer's own rule
  // then sends the requests to running pods (vision docs/specs/2026-10-11-kubernetes-design.md, section 8).
  async function restoreReplicas(cfg, run) {
    const records = JSON.parse(run.napBackends ?? '[]').filter((r) => r.kind === 'k8s');
    if (!records.length) return { name: 'restore replicas', status: 'skipped' };
    try {
      for (const record of records) await wakeK8s({ kubernetesOf }, record);
      for (const deadline = now() + KUBERNETES_WAKE_TIMEOUT * 1000; (await healthyCount(elbv2, cfg.appTargetGroupArn)) < 1 && now() < deadline;) await sleep(3000);
      return { name: 'restore replicas', status: 'done', detail: records.map((r) => `${r.owner.kind} ${r.namespace}/${r.owner.name}: ${Math.max(1, r.replicas)} replicas`).join(', ') };
    } catch (err) {
      return { name: 'restore replicas', status: 'failed', detail: err.message };
    }
  }

  // `last`: a look at the run before the stored items go (clean's and cleanStandalone's).
  const cleaned = (workloadId, cfg, last) => (isStandalone(cfg)
    ? cleanStandalone(workloadId, cfg, last)
    : clean(workloadId, cfg?.appTargetGroupArn, cfg?.databases, cfg?.tagged, cfg?.kubernetes, last));
  const incomplete = (workloadId, failed) => new Error(`offboard of ${workloadId} incomplete: ${failed.map((s) => `${s.name}: ${s.detail}`).join('; ')}`);

  // With force, each Kubernetes owner the nap scaled to 0 gets its replicas back (KEDA unpaused), as without it, but with no wait for a
  // healthy pod, and one that cannot be given back (the cluster no longer answers, the owner is gone) is named and stops nothing.
  // `given`: the ids of those given back.
  async function giveBackReplicas(run) {
    const records = (napRecords(run).records ?? []).filter((r) => r.kind === 'k8s');
    const given = [];
    const kept = [];
    for (const record of records) await wakeK8s({ kubernetesOf }, record).then(() => given.push(record), (err) => kept.push(`${nameOf(record)}: ${err.message}`));
    const detail = [given.map((r) => `${nameOf(r)}: ${Math.max(1, r.replicas ?? 0)} replicas`).join(', '), kept.join('; ')].filter(Boolean).join('; ');
    return { step: { name: 'restore replicas', status: kept.length ? 'failed' : given.length ? 'done' : 'skipped', ...(detail ? { detail } : {}) }, given: given.map((r) => r.id) };
  }

  // A forced offboarding (lib/forced-offboard.mjs): a workload that is down, ASLEEP or FAILED, is offboarded as it is. Everything
  // the onboarding added goes, as for an awake one; its backends stay down (the role starts nothing), named in the answer from the
  // run's record with what their owner puts back. Only a Kubernetes owner's replicas are given back: the role reaches the cluster.
  async function offboardForced(workloadId, cfg, run, by) {
    if (BUSY_STATES.includes(run.state)) throw new Refusal('conflict', busyText(workloadId, run.state));
    // Claimed on its run, for the state read: the check then leaves it alone, and a wake or a nap that started since the read is seen.
    const claim = now();
    if (!(await store.transition(workloadId, { cond: { state: run.state }, set: { offboardingAt: claim } }))) {
      const moved = (await store.getRun(workloadId))?.state;
      throw new Refusal('conflict', BUSY_STATES.includes(moved) ? busyText(workloadId, moved) : `cannot offboard ${workloadId}: it is no longer ${run.state} but ${moved ?? 'gone'}, try again`);
    }
    // The claim goes with an offboarding that ends having changed nothing (its own claim only; at best: one left lapses by itself), so
    // the check has the intact workload again. One that ends half done keeps it.
    const unclaim = () => store.releaseOffboarding(workloadId, claim).catch((err) => log.warn('OffboardClaimKept', { workloadId, error: err.message }));
    const replicas = cfg?.kubernetes ? await giveBackReplicas(run) : null;
    // A wake still starts at a request until the switch is given back, and at the manager's word: the run is read again once the
    // instrumentation is gone, before the stored items go. A wake in flight keeps them; a workload it brought up has nothing left down.
    let state = run.state;
    const steps = [...(replicas ? [replicas.step] : []), ...await cleaned(workloadId, cfg, async () => {
      state = (await store.getRun(workloadId))?.state ?? state;
      if (BUSY_STATES.includes(state)) throw new Error(`it is ${state}`);
    }).catch(async (err) => {
      // The cleaning's reads before its first step (AWS throttling them): nothing removed yet.
      if (!replicas || replicas.step.status === 'skipped') await unclaim();
      throw err;
    })];
    const said = () => steps.map((s) => `${s.name} ${s.status}`);
    if (BUSY_STATES.includes(state)) {
      // What this offboarding did before it saw the transition. Nothing: a refusal, which changes nothing. Else the offboarding is left
      // incomplete, a failure for every caller, saying what is done and that asking again finishes it (the stored items name the rest).
      const done = [...(replicas?.step.status === 'failed' ? [`${replicas.step.name} (in part)`] : []), ...steps.filter((s) => s.status === 'done').map((s) => s.name)];
      if (!done.length) {
        await unclaim();
        throw new Refusal('conflict', busyText(workloadId, state));
      }
      steps.at(-1).detail = keptText(state, done);
      log.info('Offboarded', { workloadId, by, steps: said() });
      throw incomplete(workloadId, [steps.at(-1)]);
    }
    // Replicas not given back stop nothing: the answer names their owner.
    const failed = steps.filter((s) => s.status === 'failed' && s !== replicas?.step);
    if (failed.length || state === 'AWAKE') {
      log.info('Offboarded', { workloadId, by, steps: said() });
      if (failed.length) throw incomplete(workloadId, failed);
      return { steps };
    }
    const { left, notGivenBack, fallbacks } = leftDown(run, { workloadId, given: replicas?.given });
    log.warn('Offboarded', { workloadId, by, force: true, steps: said(), left: left.map(nameOf) });
    return { steps, left, ...(notGivenBack.length ? { notGivenBack } : {}), ...(fallbacks.length ? { fallbacks } : {}) };
  }

  async function offboard({ workloadId, by, force }) {
    const cfg = await store.getConfig(workloadId);
    if (cfg && !cfg.source) throw new Refusal('conflict', `cannot offboard ${workloadId}: written by Terraform, remove its workload module instead`);
    const run = await store.getRun(workloadId);
    // Paused first: no nap starts, and a nap already draining aborts at its commit point, while the instrumentation goes.
    if (cfg || run) await store.putPause(workloadId, { by: by ?? 'unknown', at: now(), reason: 'offboarding', keepAsleep: true });
    // A Kubernetes workload asleep (or failed) is given its replicas back here; any other must be woken first. A standalone workload
    // whose resource is gone (the check's mark) cannot be woken: it is offboarded in any state (findings-final-2.md).
    const restore = cfg?.kubernetes && ['ASLEEP', 'FAILED'].includes(run?.state);
    const gone = isStandalone(cfg) && run?.resourceMissing === true;
    // `force: true`, the boolean: a workload that is down goes as it is. An awake one, and one whose resource is gone, as without it.
    if (force === true && run && run.state !== 'AWAKE' && !gone) return offboardForced(workloadId, cfg, run, by);
    if (run && run.state !== 'AWAKE' && !restore && !gone) throw new Refusal('conflict', `cannot offboard ${workloadId}: it is ${run.state}, wake it first`);
    const first = restore ? [await restoreReplicas(cfg, run)] : [];
    // Replicas not given back: the switch stays, so requests keep reaching the waker (run it again).
    const steps = first.some((x) => x.status === 'failed') ? first : [...first, ...await cleaned(workloadId, cfg)];
    const failed = steps.filter((s) => s.status === 'failed');
    log.info('Offboarded', { workloadId, by, steps: steps.map((s) => `${s.name} ${s.status}`) });
    if (failed.length) throw incomplete(workloadId, failed);
    return { steps };
  }

  // A CloudTrail event (EventBridge) on rules, target groups or tags: repair every workload the manager onboarded.
  // Whether a CloudTrail event may concern a workload: its parameters name the workload's load balancer (rule and listener
  // ARNs), its target group, its waker's, or a backend it tagged. Without an event (a manual run), every workload.
  function concerns(cfg, detail) {
    if (!detail) return true;
    const text = JSON.stringify([detail.requestParameters, detail.responseElements]);
    const marks = [cfg.loadBalancerDimension, cfg.appTargetGroupDimension ?? cfg.appTargetGroupArn, `targetgroup/${router.name}-${cfg.workloadId}/`, ...(cfg.tagged ?? []).map((b) => b.id)];
    return marks.filter(Boolean).some((mark) => text.includes(mark));
  }

  // Repair the workloads an event concerns, each on its own: one failing never stops the others.
  async function repairAll({ by, detail = null }) {
    const workloads = [];
    for (const cfg of (await store.listConfigs()).filter((c) => c.source && !isStandalone(c) && concerns(c, detail))) {
      try {
        const { repaired } = await repair({ workloadId: cfg.workloadId, by });
        workloads.push({ workloadId: cfg.workloadId, repaired: repaired.map((e) => e.kind) });
      } catch (err) {
        log.error('RepairFailed', { workloadId: cfg.workloadId, by, error: err.message });
        workloads.push({ workloadId: cfg.workloadId, error: err.message });
      }
    }
    return { workloads };
  }

  // Drift events read from the router's queue in a batch (scale design §6): each workload they concern repaired once,
  // however many events name it; a workload offboarded since has no configuration left, so nothing is repaired.
  // requested: the workloads the idle check asked to repair (by: check), each repaired once with those the events concern.
  async function repairEvents(details, requested = []) {
    const names = [...new Set(details.map((d) => d?.eventName ?? 'unknown'))].join(',');
    const workloads = [];
    for (const cfg of (await store.listConfigs()).filter((c) => c.source && !isStandalone(c) && (requested.includes(c.workloadId) || details.some((d) => concerns(c, d))))) {
      const by = details.some((d) => concerns(cfg, d)) ? `event:${names}` : 'check';
      try {
        const { repaired } = await repair({ workloadId: cfg.workloadId, by });
        workloads.push({ workloadId: cfg.workloadId, repaired: repaired.map((e) => e.kind) });
      } catch (err) {
        log.error('RepairFailed', { workloadId: cfg.workloadId, by, error: err.message });
        workloads.push({ workloadId: cfg.workloadId, error: err.message });
      }
    }
    return { workloads };
  }

  // A batch of the drift queue: CloudTrail events of the router's drift rule and the idle check's repair requests, each
  // workload repaired once; a failing repair is retried by the next check, never by the queue (no message comes back).
  async function repairBatch(records) {
    const bodies = records.map((r) => { try { return JSON.parse(r.body); } catch { return null; } }).filter(Boolean);
    const details = bodies.filter((b) => b.action !== 'repair' && b.detail).map((b) => b.detail);
    const requested = [...new Set(bodies.filter((b) => b.action === 'repair' && b.workloadId).map((b) => b.workloadId))];
    const { workloads } = details.length || requested.length ? await repairEvents(details, requested) : { workloads: [] };
    return { batchItemFailures: [], workloads };
  }

  // The actions the manager invokes. A refusal (a request understood and declined: refusal.mjs) is an answer for a caller that reads
  // them (`refusals: true`, the manager's), as the controller's are (vision refusals design §1); else it is thrown as before, the
  // Lambda error an older manager and a person's invocation read. A failure is thrown either way.
  async function act(event) {
    try {
      switch (event?.action) {
        case 'preview': return await preview(event);
        case 'onboard': return await onboard(event);
        case 'offboard': return await offboard(event);
        case 'repair': return await repair(event);
        default: throw new Refusal('unsupported', `unknown action: ${event?.action}`);
      }
    } catch (err) {
      if (!(err instanceof Refusal) || event?.refusals !== true) throw err;
      log.info('Refused', { action: event?.action ?? null, workloadId: event?.workloadId ?? null, code: err.code, message: err.message });
      return refused(err);
    }
  }

  return { preview, onboard, offboard, repair, repairAll, repairEvents, repairBatch, act };
}
