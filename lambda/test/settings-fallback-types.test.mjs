// A workload's fallback instance types after its onboarding (vision failures and notifications design, R7a): the settings action takes
// `fallbackInstanceTypes`, an ordered list of at most 5 EC2 instance types, an empty one removing them, checked by the function the
// onboarding checks them with, in its words, and written where the wake reads them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOnboarding } from '../src/lib/onboarding.mjs';
import { fallbackTypesProblems, workloadSettingsProblems } from '../src/lib/hibernation.mjs';
import { withSettings } from '../src/lib/settings-writes.mjs';
import { STANDALONE_KEYS } from '../src/lib/settings-levels.mjs';
import { WAKER_ARN, fakeAccount } from './account-fake.mjs';
import { testConfig } from './fakes.mjs';

const TEXT = 'settings: fallbackInstanceTypes: must be a list of at most 5 EC2 instance types, such as t3a.medium';
const INSTANCE = 'arn:aws:ec2:eu-west-1:111122223333:instance/i-0bbb';
const standalone = { workloadId: 'batch', kind: 'standalone', resourceArn: INSTANCE, databases: [], source: 'manager', inherits: STANDALONE_KEYS };

// What is no list of at most 5 EC2 instance types.
const REFUSED = {
  'more than 5 types': ['t3a.medium', 'm5.large', 'm5a.large', 'm6i.large', 'c5.large', 'c6i.large'],
  'a name that is no instance type': ['t3a.medium', 'not a type'],
  'a machine type of Google Cloud': ['e2-medium'],
  'a value that is no name': ['t3a.medium', 5],
  'not a list': 't3a.medium',
  'null, which removes nothing: an empty list does': null,
};
const ACCEPTED = { 'one type': ['t3a.medium'], 'five, in their order': ['t3a.medium', 'm5.large', 'm5a.large', 'm6i.large', 'c5.large'], 'none: an empty list': [] };

function onboarder() {
  const a = fakeAccount();
  const tg = a.customer.targetGroup('shop-app', { targets: [{ Id: 'i-0aaa' }] });
  a.customer.instance('i-0aaa', { tags: { Name: 'shop' } });
  a.customer.instance('i-0bbb', { tags: { Name: 'batch' } });
  a.customer.rule(10, tg, { host: 'shop.example.com' });
  const onboarding = createOnboarding({
    elbv2: a.elbv2, ec2: a.ec2, autoscaling: a.autoscaling, ecs: a.ecs, rds: a.rds, lambda: a.lambda, store: a.store,
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: WAKER_ARN },
    now: () => 1_791_158_400_000, sleep: async () => {}, log: { info() {}, warn() {}, error() {} },
  });
  return { tg, onboarding };
}
const ofSettings = (problems) => problems.filter((p) => p.startsWith('settings'));

for (const [name, value] of Object.entries(REFUSED)) {
  test(`fallback instance types, ${name}: refused by a settings change as by the onboarding of either kind, in the same words`, async () => {
    assert.deepEqual(fallbackTypesProblems(value), [TEXT]);
    assert.deepEqual(workloadSettingsProblems({ fallbackInstanceTypes: value }, testConfig({ source: 'manager' })), [TEXT]);
    assert.deepEqual(workloadSettingsProblems({ fallbackInstanceTypes: value }, standalone), [TEXT]);
    const { tg, onboarding } = onboarder();
    assert.deepEqual(ofSettings((await onboarding.preview({ workloadId: 'shop', targetGroupArn: tg, settings: { fallbackInstanceTypes: value } })).problems), [TEXT]);
    assert.deepEqual(ofSettings((await onboarding.preview({ workloadId: 'batch', resourceArn: INSTANCE, settings: { fallbackInstanceTypes: value } })).problems), [TEXT]);
  });
}

for (const [name, value] of Object.entries(ACCEPTED)) {
  test(`fallback instance types, ${name}: accepted by a settings change as by the onboarding of either kind`, async () => {
    assert.deepEqual(fallbackTypesProblems(value), []);
    assert.deepEqual(workloadSettingsProblems({ fallbackInstanceTypes: value }, testConfig({ source: 'manager' })), []);
    assert.deepEqual(workloadSettingsProblems({ fallbackInstanceTypes: value }, standalone), []);
    const { tg, onboarding } = onboarder();
    assert.deepEqual((await onboarding.preview({ workloadId: 'shop', targetGroupArn: tg, settings: { fallbackInstanceTypes: value } })).problems, []);
    assert.deepEqual((await onboarding.preview({ workloadId: 'batch', resourceArn: INSTANCE, settings: { fallbackInstanceTypes: value } })).problems, []);
  });
}

test('a settings change names every problem, the fallback types\' among the others, in the order sent', () => {
  assert.deepEqual(workloadSettingsProblems({ hibernate: 'x', fallbackInstanceTypes: 'x', idleMinutes: 0 }, testConfig({ source: 'manager' })), [
    'settings: hibernate must be true, false or null', TEXT, 'settings: idleMinutes: must be a whole number from 5 to 1440',
  ]);
});

test('the onboarding and the settings change check the fallback types with one function, the text written once', () => {
  const onboarding = readFileSync(new URL('../src/lib/onboarding.mjs', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/lib/hibernation.mjs', import.meta.url), 'utf8');
  assert.match(onboarding, /key === 'fallbackInstanceTypes'\) problems\.push\(\.\.\.fallbackTypesProblems\(value\)\)/);
  assert.equal(onboarding.includes('EC2 instance types'), false);
  assert.equal(settings.split('EC2 instance types, such as').length, 2);
});

test('withSettings writes the fallback types at the configuration\'s top level, where the wake reads them; an empty list removes the key', () => {
  const cfg = testConfig({ source: 'manager' });
  const set = withSettings(cfg, { fallbackInstanceTypes: ['t3a.medium', 'm5.large'] });
  assert.deepEqual(set.fallbackInstanceTypes, ['t3a.medium', 'm5.large']);
  // No setting of the levels: nothing else of the configuration changes, `inherits` neither.
  assert.deepEqual({ ...set, fallbackInstanceTypes: undefined }, { ...cfg, fallbackInstanceTypes: undefined });
  assert.equal('inherits' in set, 'inherits' in cfg);
  assert.equal('fallbackInstanceTypes' in cfg, false, 'the configuration given is not changed');
  const replaced = withSettings(set, { fallbackInstanceTypes: ['m5.large'] });
  assert.deepEqual(replaced.fallbackInstanceTypes, ['m5.large']);
  assert.equal('fallbackInstanceTypes' in withSettings(set, { fallbackInstanceTypes: [] }), false);
  // Not sent: kept.
  assert.deepEqual(withSettings(set, { hibernate: false }).fallbackInstanceTypes, ['t3a.medium', 'm5.large']);
  assert.deepEqual(withSettings(standalone, { fallbackInstanceTypes: ['t3a.medium'] }).fallbackInstanceTypes, ['t3a.medium']);
});

// The docs say what the code does.
test('the README and the EC2 page say the fallback types\' settings change: the check\'s text, the Terraform refusal with the module\'s variable, the status', () => {
  const flat = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/[`*]/g, '').replace(/\s+/g, ' ');
  const readme = flat('../../README.md');
  assert.ok(readme.includes(`nothing written: ${TEXT} (null is no list)`));
  assert.ok(readme.includes('workload <id> was written by Terraform: set fallback_instance_types in its workload module'));
  assert.match(readFileSync(new URL('../../terraform/modules/workload/variables.tf', import.meta.url), 'utf8'), /^variable "fallback_instance_types" \{$/m);
  assert.ok(readme.includes('status answers fallbackInstanceTypes while the workload has some, beside fallbacks'));
  assert.ok(readme.includes('an empty list removes them'));
  const page = flat('../../docs/scenarios/ec2-instances.md');
  assert.ok(page.includes('takes a new list from the controller\'s settings action (fallbackInstanceTypes, at most 5, in order; an empty list removes them), awake or asleep'));
});

// A wake reads the list, but an instance its nap hibernated starts on its own type whatever the list (capacity.mjs's startHibernated; the
// controller's test "a hibernated instance never falls back to another type"), and so does a suspended VM (gcp/src/controller-core.mjs's
// wakeBackend: a resume, no machine type changed).
test('the docs say a list changed while the workload sleeps is not for an instance the nap hibernated, nor for a suspended VM: it applies after their next plain stop', () => {
  const flat = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/[`*]/g, '').replace(/\s+/g, ' ');
  const said = {
    '../../README.md': 'Its next wake reads it, but for an instance its last nap hibernated: that one never falls back at that wake, it starts on its own type with the retry only, and the list applies after its next plain stop',
    '../../docs/scenarios/ec2-instances.md': 'its next wake reads it, but for an instance the last nap hibernated, which never falls back at that wake: the list applies after its next plain stop',
    '../../docs/scenarios/google-cloud-compute-engine.md': 'its next wake reads the new list, but for a suspended VM, which resumes on its own type and never falls back at that wake: the list applies after its next plain stop',
  };
  for (const [path, text] of Object.entries(said)) assert.ok(flat(path).includes(text), `${path}: ${text}`);
  for (const path of Object.keys(said)) assert.doesNotMatch(flat(path), /where its next wake reads it, whatever its state|awake or asleep: its next wake reads it\.|nothing is changed at Google; its next wake reads the new list\./, path);
});
