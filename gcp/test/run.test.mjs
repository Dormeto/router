// The router's own Cloud Run services, read and updated by the router for an upgrade the manager asks
// (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRun, settled, CALLS } from '../src/run.mjs';

const BASE = 'https://run.googleapis.com/v2/projects/p/locations/europe-west2';
const SERVICE = {
  name: 'projects/p/locations/europe-west2/services/dmtr-europe-west2-waker',
  ingress: 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER',
  template: {
    revision: 'dmtr-europe-west2-waker-00007-abc',
    serviceAccount: 'dmtr-europe-west2@p.iam.gserviceaccount.com',
    timeout: '60s',
    containers: [{
      image: 'europe-docker.pkg.dev/dormeto-releases/router/router@sha256:old',
      env: [{ name: 'DMT_ROLE', value: 'waker' }, { name: 'DMT_VERSION', value: '0.44.0' }, { name: 'DMT_PROJECT', value: 'p' }],
      resources: { limits: { memory: '256Mi' } },
    }],
  },
};

function fake(answers = {}) {
  const calls = [];
  const google = {
    request: async (method, url, body) => {
      calls.push({ method, url, ...(body ? { body } : {}) });
      const answer = answers[`${method} ${url}`];
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer() : answer ?? structuredClone(SERVICE);
    },
  };
  return { calls, run: createRun({ google, project: 'p', region: 'europe-west2', sleep: async () => {} }) };
}

test('get reads a service of the router\'s region by its name', async () => {
  const { calls, run } = fake();
  const service = await run.get('dmtr-europe-west2-waker');
  assert.equal(service.template.containers[0].image, SERVICE.template.containers[0].image);
  assert.deepEqual(calls, [{ method: 'GET', url: `${BASE}/services/dmtr-europe-west2-waker` }]);
});

test('deploy changes the image and DMT_VERSION of the template it read, and nothing else', async () => {
  const { calls, run } = fake({ [`PATCH ${BASE}/services/dmtr-europe-west2-waker?updateMask=template`]: { name: 'projects/p/locations/europe-west2/operations/op1', done: false } });
  await run.deploy('dmtr-europe-west2-waker', { image: 'europe-docker.pkg.dev/dormeto-releases/router/router@sha256:new', version: '0.45.0' });
  const [, patch] = calls;
  assert.equal(patch.method, 'PATCH');
  assert.deepEqual(Object.keys(patch.body), ['template'], 'only the template is sent: the mask names it alone');
  const { revision, ...kept } = SERVICE.template;
  assert.ok(revision);
  assert.equal(patch.body.template.revision, undefined, 'Cloud Run names the new revision');
  assert.deepEqual(patch.body.template, {
    ...kept,
    containers: [{
      ...kept.containers[0],
      image: 'europe-docker.pkg.dev/dormeto-releases/router/router@sha256:new',
      env: [{ name: 'DMT_ROLE', value: 'waker' }, { name: 'DMT_VERSION', value: '0.45.0' }, { name: 'DMT_PROJECT', value: 'p' }],
    }],
  });
});

test('deploy adds DMT_VERSION to a service that has none', async () => {
  const bare = structuredClone(SERVICE);
  bare.template.containers[0].env = [{ name: 'DMT_ROLE', value: 'waker' }];
  const { calls, run } = fake({ [`GET ${BASE}/services/dmtr-europe-west2-waker`]: bare });
  await run.deploy('dmtr-europe-west2-waker', { image: 'i@sha256:new', version: '0.45.0' });
  assert.deepEqual(calls[1].body.template.containers[0].env, [{ name: 'DMT_ROLE', value: 'waker' }, { name: 'DMT_VERSION', value: '0.45.0' }]);
});

const READY = { reconciling: false, terminalCondition: { state: 'CONDITION_SUCCEEDED' }, latestReadyRevision: 'r8', latestCreatedRevision: 'r8' };
const withImage = (image, more) => ({ ...structuredClone(SERVICE), template: { containers: [{ image }] }, ...more });

test('settled: ready only when the terminal condition succeeded, nothing reconciles and the latest revision is the one serving', () => {
  assert.deepEqual(settled(withImage('i', READY)), { image: 'i', ready: true, reconciling: false, why: 'CONDITION_SUCCEEDED' });
  assert.equal(settled(withImage('i', { ...READY, reconciling: true })).ready, false);
  assert.equal(settled(withImage('i', { ...READY, latestReadyRevision: 'r7' })).ready, false, 'the old revision still serves');
  assert.equal(settled(withImage('i', { ...READY, latestReadyRevision: undefined, latestCreatedRevision: undefined })).ready, false);
  assert.deepEqual(settled(withImage('i', { reconciling: false, terminalCondition: { state: 'CONDITION_FAILED', message: 'image not found' }, latestReadyRevision: 'r7', latestCreatedRevision: 'r8' })),
    { image: 'i', ready: false, reconciling: false, why: 'image not found' });
  assert.deepEqual(settled({}), { image: '', ready: false, reconciling: false, why: 'no condition' });
});

test('ready polls the service until the revision of the image serves', async () => {
  const answers = [withImage('new', { reconciling: true }), withImage('new', { reconciling: true, terminalCondition: { state: 'CONDITION_RECONCILING' } }), withImage('new', READY)];
  const { calls, run } = fake({ [`GET ${BASE}/services/dmtr-europe-west2-waker`]: () => answers.shift() });
  await run.ready('dmtr-europe-west2-waker', 'new');
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'GET', 'GET'], 'the service only: no operation is read');
});

test('ready throws Cloud Run\'s reason when the revision does not start, and after 5 minutes when nothing settles', async () => {
  const failed = withImage('new', { reconciling: false, terminalCondition: { state: 'CONDITION_FAILED', message: 'Revision r8 is not ready: image not found' }, latestReadyRevision: 'r7', latestCreatedRevision: 'r8' });
  const { run } = fake({ [`GET ${BASE}/services/dmtr-europe-west2-waker`]: failed });
  await assert.rejects(run.ready('dmtr-europe-west2-waker', 'new'), /dmtr-europe-west2-waker does not serve its new revision: Revision r8 is not ready: image not found/);
  let t = 0;
  const slow = createRun({ google: { request: async () => withImage('new', { reconciling: true }) }, project: 'p', region: 'europe-west2', sleep: async () => {}, now: () => (t += 60_000) });
  await assert.rejects(slow.ready('dmtr-europe-west2-waker', 'new'), /did not serve its new revision within 300 s/);
  // The template not yet the new one (the update is not read back yet): it waits, it does not judge the old revision.
  const stale = [withImage('old', READY), withImage('new', READY)];
  const { run: later } = fake({ [`GET ${BASE}/services/dmtr-europe-west2-waker`]: () => stale.shift() });
  await later.ready('dmtr-europe-west2-waker', 'new');
});

test('CALLS', () => {
  assert.deepEqual(CALLS, { get: ['run.services.get'], deploy: ['run.services.get', 'run.services.update'], ready: ['run.services.get'] });
});
