// The router's own Cloud Run services, read and updated by the router for an upgrade the manager asks
// (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRun, CALLS } from '../src/run.mjs';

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
  const op = await run.deploy('dmtr-europe-west2-waker', { image: 'europe-docker.pkg.dev/dormeto-releases/router/router@sha256:new', version: '0.45.0' });
  assert.equal(op.name, 'projects/p/locations/europe-west2/operations/op1');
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

test('wait polls the operation until it is done, and gives its response', async () => {
  let polls = 0;
  const { calls, run } = fake({ 'GET https://run.googleapis.com/v2/projects/p/locations/europe-west2/operations/op1': () => (++polls < 3 ? { done: false } : { done: true, response: { name: 'svc' } }) });
  assert.deepEqual(await run.wait({ name: 'projects/p/locations/europe-west2/operations/op1', done: false }), { name: 'svc' });
  assert.equal(calls.length, 3);
});

test('wait: an operation already done is not polled; a failed one throws Google\'s message; one that never ends times out', async () => {
  const { calls, run } = fake({ 'GET https://run.googleapis.com/v2/projects/p/locations/europe-west2/operations/op2': { done: false } });
  assert.deepEqual(await run.wait({ name: 'x', done: true, response: { ok: 1 } }), { ok: 1 });
  assert.equal(calls.length, 0);
  await assert.rejects(run.wait({ name: 'x', done: true, error: { code: 9, message: 'Revision is not ready: image not found' } }), /Revision is not ready: image not found/);
  let t = 0;
  const slow = createRun({ google: { request: async () => ({ done: false }) }, project: 'p', region: 'europe-west2', sleep: async () => {}, now: () => (t += 60_000) });
  await assert.rejects(slow.wait({ name: 'projects/p/locations/europe-west2/operations/op2', done: false }), /did not end within 600 s/);
});

test('CALLS', () => {
  assert.deepEqual(CALLS, { get: ['run.services.get'], deploy: ['run.services.get', 'run.services.update'], wait: ['run.operations.get'] });
});
