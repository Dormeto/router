// A forced offboarding (README, "A forced offboarding"): the onboarder's `offboard` with `force: true` takes a workload that is
// down (ASLEEP, FAILED) as it is. Its role starts nothing (no instance, no database, no size of a group or a service), so the
// backends stay down and the answer names them, from what the run recorded of its nap: `left`, the records, and `notGivenBack`, one
// sentence each in the owner's words, saying what to put back. Google Cloud's field names (gcp/src/onboarding.mjs's forceOff).
import { SCALING_PROCESSES, wakeSizeOf } from './backends.mjs';
import { KEDA_PAUSE } from './kubernetes.mjs';
import { fallbacksOf } from './summary.mjs';

// A wake or a nap in flight: its transition would run over the offboarding (the route written after the rules were given back,
// backends started or stopped after the answer named them), so it is refused even with force, to be asked again once it ended. The
// check ends one whose invocation stopped (NapStuck, WakeStuck).
export const BUSY_STATES = ['WAKING', 'NAPPING'];
export const busyText = (workloadId, state) => `cannot offboard ${workloadId}: it is ${state}, try again once it is done`;
// A transition the forced offboarding sees only once it has changed the account (a wake a request started while the rules went): its
// stored items are kept, and its last step says so, in an offboarding left incomplete (a failure, never a refusal). `done`: its steps done.
export const keptText = (state, done) => `kept, it is ${state}: a ${state === 'NAPPING' ? 'nap' : 'wake'} started while it was offboarded; done already: ${done.join(', ')}; offboard it again once it is done, which finishes it`;

// The claim a forced offboarding puts on the run, `offboardingAt`: while it holds, the check leaves the workload alone (no wake for
// its rules, which are no longer instrumented, no route repaired, no state inferred from its backends). It holds twice the onboarder's
// time, then the check goes on as before for an offboarding nothing finished. An offboarding that ends having changed nothing removes
// its own claim (the store's releaseOffboarding).
export const OFFBOARD_HOLD_MS = 600_000;
export const beingOffboarded = (run, now) => (run?.offboardingAt ?? 0) > now - OFFBOARD_HOLD_MS;

const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);
const parsed = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

// What the run recorded of its nap (napBackends; napInstances from earlier versions): null when it recorded nothing, `unread` when
// its record is no list of backends.
export function napRecords(run) {
  if (run?.napBackends) {
    const records = parsed(run.napBackends, null);
    return Array.isArray(records) && records.every((r) => r && typeof r === 'object') ? { records } : { records: null, unread: true };
  }
  const ids = parsed(run?.napInstances ?? 'null', null);
  return { records: Array.isArray(ids) ? ids.map((id) => ({ kind: 'instance', id })) : null };
}

// A backend left down, as its record names it: its kind and its id (a group's is its name), and what the nap recorded of it. A field
// that does not apply is absent (the AWS and Google Cloud review's rule 1).
function itemOf(record, hibernated) {
  const { kind, id: own, ...rest } = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined));
  const id = own ?? rest.name;
  return { kind, ...(id === undefined ? {} : { id }), ...rest, ...(kind === 'instance' && hibernated.has(id) ? { hibernated: true } : {}) };
}

// A backend left down, as people name it.
export function nameOf(item) {
  if (item.kind === 'instance') return `instance ${item.id}`;
  if (item.kind === 'asg') return `Auto Scaling group ${item.id}`;
  if (item.kind === 'ecs') return `ECS service ${String(item.id).split(':service/').at(-1)}`;
  if (item.kind === 'rds-instance' || item.kind === 'rds-cluster') return `RDS ${item.kind === 'rds-cluster' ? 'cluster' : 'instance'} ${item.id}`;
  if (item.kind === 'k8s') return `${item.owner?.kind} ${item.namespace}/${item.owner?.name}`;
  return `${item.kind} ${item.id}`;
}

// What the owner puts back of a backend left down: the onboarder's role cannot. A group or a service recorded at 0 (a failed workload's
// release records the sizes it reads then) is never told to go back to 0: its size before the nap is not recorded, and the sentence
// names what a wake would set (backends.mjs's wakeSizeOf). A minimum recorded at 0 is the one it has: nothing to set back.
export function putBack(item) {
  const name = nameOf(item);
  const sized = item.desired > 0;
  if (item.kind === 'instance') return `${name} is stopped${item.hibernated ? ', hibernated' : ''}: start it`;
  if (item.kind === 'asg') {
    const sizes = !sized ? `its size before the nap is not recorded (a wake would set it to ${wakeSizeOf(item)}), so set the minimum size and the desired capacity the application needs`
      : item.min > 0 ? `set its minimum size back to ${item.min} and its desired capacity to ${item.desired}` : `set its desired capacity back to ${item.desired}`;
    return `${name} is at 0 instances, its processes ${listed(SCALING_PROCESSES)} suspended: ${sizes}, and resume these processes`;
  }
  if (item.kind === 'ecs') {
    const count = sized ? `set its desired count back to ${item.desired}` : `its desired count before the nap is not recorded (a wake would set it to ${wakeSizeOf(item)}), so set the count the application needs`;
    if (!item.scalable) return `${name} is at 0 tasks: ${count}`;
    const minimum = item.scalable.min > 0 ? ` and the target's minimum to ${item.scalable.min}` : '';
    return `${name} is at 0 tasks, its scalable target at a minimum of 0 with its scaling suspended: ${count}${minimum}, and resume its scaling`;
  }
  if (item.kind === 'rds-instance' || item.kind === 'rds-cluster') return `${name} is stopped: start it`;
  if (item.kind === 'k8s') {
    // What a wake scales it to (lib/kubernetes.mjs's wakeK8s).
    const replicas = Math.max(1, item.replicas ?? 0);
    if (!item.keda) return `${name} is at 0 replicas: scale it back to ${replicas}`;
    const undo = item.keda.paused === null || item.keda.paused === undefined ? `remove the annotation ${KEDA_PAUSE} of the ScaledObject` : `set the annotation ${KEDA_PAUSE} of the ScaledObject back to ${item.keda.paused}`;
    return `${name} is at 0 replicas, its ScaledObject ${item.namespace}/${item.keda.name} paused at 0: ${undo}, then scale the ${item.owner?.kind} back to ${replicas}`;
  }
  return `${name} is down: start it`;
}

// What a forced offboarding leaves down, from the run: `left`, each backend its nap recorded, but the Kubernetes owners the offboarding
// gave their replicas back (`given`, their ids); `notGivenBack`, a sentence for each; `fallbacks`, the instances still on a fallback
// type. A run without a readable record names nothing: `notGivenBack` then says so.
export function leftDown(run, { workloadId, given = [] } = {}) {
  const { records, unread } = napRecords(run);
  const fallbacks = fallbacksOf(run);
  if (!records) {
    const why = unread ? ' (its record cannot be read)' : '';
    return { left: [], notGivenBack: [`what the nap of ${workloadId} stopped is not recorded${why}: see which of its backends and databases run, and at which size`], fallbacks };
  }
  const hibernated = new Set(parsed(run.hibernated ?? 'null', null)?.ids ?? []);
  const left = records.filter((r) => !(r.kind === 'k8s' && given.includes(r.id))).map((r) => itemOf(r, hibernated));
  return { left, notGivenBack: left.map(putBack), fallbacks };
}
