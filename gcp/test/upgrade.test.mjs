// The router's upgrade of itself, asked by the manager (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUpgrade, imageOf } from '../src/upgrade.mjs';

const NEW = `sha256:${'a'.repeat(64)}`;
const US = `sha256:${'b'.repeat(64)}`;
const OLD = `sha256:${'0'.repeat(64)}`;
const REPO = 'europe-docker.pkg.dev/dormeto-releases/router/router';
const ASK = { version: '0.45.0', digests: { europe: NEW, us: US, asia: NEW }, access: 'same', by: 'ann@example.com' };

function setup({ install = { image: `${REPO}:0.44.0`, routerVersion: '0.44.0', digest: OLD, features: ['gke', 'upgrades'], cli: '0.17.0' }, upgrade = null, images = {}, deploy = null, health = ['0.45.0'], region = 'europe-west2' } = {}) {
  const s = { install: install && structuredClone(install), upgrade, t: 1_000_000, calls: [], tasks: [], logs: [] };
  const image = { [`dmtr-${region}-waker`]: `${REPO}@${OLD}`, [`dmtr-${region}-controller`]: `${REPO}@${OLD}`, ...images };
  const answers = [...health];
  s.upgrades = createUpgrade({
    store: {
      getInstall: async () => s.install && structuredClone(s.install),
      putInstall: async (patch) => { s.install = { ...s.install, ...patch }; },
      getUpgrade: async () => s.upgrade && structuredClone(s.upgrade),
      putUpgrade: async (state) => { s.upgrade = structuredClone(state); },
    },
    run: {
      get: async (service) => { s.calls.push(`get ${service}`); return { template: { containers: [{ image: image[service] }] } }; },
      deploy: async (service, to) => {
        s.calls.push(`deploy ${service}`);
        if (deploy) await deploy(service, to);
        image[service] = to.image;
        return { name: `op-${service}`, done: false, version: to.version };
      },
      wait: async (op) => { s.calls.push(`wait ${op.name}`); },
    },
    tasks: { enqueue: async (task) => { s.tasks.push(task); } },
    config: { project: 'p', region, version: '0.44.0', controllerUrl: 'https://controller.example' },
    accessDigest: 'same',
    health: async () => { s.calls.push('health'); return answers.length > 1 ? answers.shift() : answers[0]; },
    sleep: async () => {},
    now: () => s.t,
    log: { info: (event, detail) => s.logs.push([event, detail]), warn: (event, detail) => s.logs.push([event, detail]), error: (event, detail) => s.logs.push([event, detail]) },
  });
  s.images = image;
  return s;
}

const refused = async (promise, status, reason) => {
  await assert.rejects(promise, (err) => {
    assert.deepEqual([err.name, err.status, err.reason], ['Refusal', status, reason], err.message);
    return true;
  });
};

test('imageOf: Dormeto\'s public image in the multi-region of the router\'s region, by digest', () => {
  assert.equal(imageOf('europe-west2', { europe: NEW, us: US, asia: NEW }), `${REPO}@${NEW}`);
  assert.equal(imageOf('us-central1', { europe: NEW, us: US, asia: NEW }), `us-docker.pkg.dev/dormeto-releases/router/router@${US}`);
  assert.equal(imageOf('northamerica-northeast1', { europe: NEW, us: US, asia: NEW }), `us-docker.pkg.dev/dormeto-releases/router/router@${US}`);
  assert.equal(imageOf('southamerica-east1', { europe: NEW, us: US, asia: NEW }), `us-docker.pkg.dev/dormeto-releases/router/router@${US}`);
  assert.equal(imageOf('australia-southeast1', { europe: NEW, us: US, asia: NEW }), `asia-docker.pkg.dev/dormeto-releases/router/router@${NEW}`);
});

test('a request records the upgrade as running and queues its work', async () => {
  const s = setup();
  const answer = await s.upgrades.request(ASK);
  assert.deepEqual(answer, { operation: 'upgrade', state: 'running', version: '0.45.0', from: '0.44.0' });
  assert.deepEqual(s.upgrade, { version: '0.45.0', from: '0.44.0', digest: NEW, state: 'running', step: 'queued', by: 'ann@example.com', startedAt: 1_000_000 });
  assert.deepEqual(s.tasks, [{ url: 'https://controller.example/v1/tasks', body: { action: 'upgrade' } }]);
  assert.deepEqual(s.calls, [], 'nothing is deployed in the request');
});

test('a malformed request is refused 400', async () => {
  const s = setup();
  for (const ask of [
    { ...ASK, version: '0.45' }, { ...ASK, version: '0.45.0-dev.1' }, { ...ASK, digests: undefined }, { ...ASK, digests: { us: US } },
    { ...ASK, digests: { ...ASK.digests, europe: 'latest' } }, { ...ASK, digests: { ...ASK.digests, europe: `${NEW} x` } }, { ...ASK, access: '' },
  ]) await refused(s.upgrades.request(ask), 400, 'bad-request');
  assert.equal(s.upgrade, null);
});

test('refusals: what the design leaves to the CLI, and what makes no sense', async () => {
  await refused(setup({ install: { image: `${REPO}:0.44.0`, digest: OLD, features: ['gke'] } }).upgrades.request(ASK), 409, 'upgrade-not-granted');
  await refused(setup({ install: null }).upgrades.request(ASK), 409, 'upgrade-not-granted');
  await refused(setup({ install: { image: 'europe-west1-docker.pkg.dev/mine/dormeto/router:0.44.0', features: ['upgrades'] } }).upgrades.request(ASK), 409, 'own-image');
  await refused(setup({ install: { image: 'europe-west1-docker.pkg.dev/mine/dormeto/router:0.44.0', digest: OLD, features: ['upgrades'] } }).upgrades.request(ASK), 409, 'own-image');
  await refused(setup().upgrades.request({ ...ASK, access: 'other' }), 409, 'access-change');
  await refused(setup().upgrades.request({ ...ASK, version: '0.44.0' }), 409, 'not-newer');
  await refused(setup().upgrades.request({ ...ASK, version: '0.9.9' }), 409, 'not-newer');
  await refused(setup({ upgrade: { state: 'running', startedAt: 1_000_000 - 14 * 60_000 } }).upgrades.request(ASK), 409, 'upgrade-running');
});

test('an upgrade that stayed running for 15 minutes, or one that ended, does not hold the next', async () => {
  for (const upgrade of [{ state: 'running', startedAt: 1_000_000 - 16 * 60_000 }, { state: 'failed', startedAt: 999_000 }, { state: 'done', startedAt: 999_000 }]) {
    const s = setup({ upgrade });
    assert.equal((await s.upgrades.request(ASK)).state, 'running');
  }
});

test('0.10.0 is newer than 0.9.0', async () => {
  const s = setup();
  assert.equal((await s.upgrades.request({ ...ASK, version: '0.100.0' })).state, 'running');
});

test('the work: the waker, then the controller, the health, the record, done', async () => {
  const s = setup();
  await s.upgrades.request(ASK);
  s.t += 5000;
  const state = await s.upgrades.work();
  assert.deepEqual(s.calls, [
    'get dmtr-europe-west2-waker', 'get dmtr-europe-west2-controller',
    'deploy dmtr-europe-west2-waker', 'wait op-dmtr-europe-west2-waker',
    'deploy dmtr-europe-west2-controller', 'wait op-dmtr-europe-west2-controller',
    'health',
  ]);
  assert.deepEqual(s.images, { 'dmtr-europe-west2-waker': `${REPO}@${NEW}`, 'dmtr-europe-west2-controller': `${REPO}@${NEW}` });
  assert.deepEqual(state, { version: '0.45.0', from: '0.44.0', digest: NEW, state: 'done', step: 'done', by: 'ann@example.com', startedAt: 1_000_000, endedAt: 1_005_000 });
  assert.deepEqual(s.install, {
    image: `${REPO}:0.45.0`, routerVersion: '0.45.0', digest: NEW, features: ['gke', 'upgrades'], cli: '0.17.0', updatedAt: new Date(1_005_000).toISOString().replace('.000Z', 'Z'),
  });
  assert.deepEqual(await s.upgrades.get(), state);
  assert.deepEqual(s.logs.at(-1), ['RouterUpgraded', { from: '0.44.0', to: '0.45.0', by: 'ann@example.com' }]);
});

test('the work run again (the task retried by the new controller): services already on the target are left, the rest goes on', async () => {
  const s = setup({ images: { 'dmtr-europe-west2-waker': `${REPO}@${NEW}`, 'dmtr-europe-west2-controller': `${REPO}@${NEW}` } });
  await s.upgrades.request(ASK);
  assert.equal((await s.upgrades.work()).state, 'done');
  assert.deepEqual(s.calls, ['get dmtr-europe-west2-waker', 'get dmtr-europe-west2-controller', 'health']);
  assert.equal(s.install.routerVersion, '0.45.0');
});

test('a service that runs another image than Dormeto\'s fails the upgrade before any deploy', async () => {
  const s = setup({ images: { 'dmtr-europe-west2-controller': 'europe-west1-docker.pkg.dev/mine/x/router:1' } });
  await s.upgrades.request(ASK);
  const state = await s.upgrades.work();
  assert.deepEqual([state.state, state.step], ['failed', 'read']);
  assert.match(state.error, /dmtr-europe-west2-controller runs europe-west1-docker\.pkg\.dev\/mine\/x\/router:1, not Dormeto's image: dormeto gcp routers install/);
  assert.deepEqual(s.calls, ['get dmtr-europe-west2-waker', 'get dmtr-europe-west2-controller']);
  assert.equal(s.install.routerVersion, '0.44.0');
});

test('a deploy Google refuses fails the upgrade at its step, the record untouched, and the next request is taken', async () => {
  const s = setup({ deploy: async (service) => { if (service.endsWith('controller')) throw new Error('Cloud Run: Revision is not ready: image not found'); } });
  await s.upgrades.request(ASK);
  s.t += 9000;
  const state = await s.upgrades.work();
  assert.deepEqual([state.state, state.step, state.error, state.endedAt], ['failed', 'controller', 'Cloud Run: Revision is not ready: image not found', 1_009_000]);
  assert.equal(s.install.routerVersion, '0.44.0');
  assert.deepEqual(s.logs.at(-1)[0], 'RouterUpgradeFailed');
  assert.equal((await s.upgrades.request(ASK)).state, 'running');
});

test('the health is asked until the new controller answers the target version; another version fails the upgrade', async () => {
  const s = setup({ health: ['0.44.0', '0.44.0', '0.45.0'] });
  await s.upgrades.request(ASK);
  assert.equal((await s.upgrades.work()).state, 'done');
  assert.equal(s.calls.filter((c) => c === 'health').length, 3);
  const stuck = setup({ health: ['0.44.0'] });
  await stuck.upgrades.request(ASK);
  const state = await stuck.upgrades.work();
  assert.deepEqual([state.state, state.step], ['failed', 'health']);
  assert.match(state.error, /the controller answers version 0\.44\.0, not 0\.45\.0/);
  assert.equal(stuck.install.routerVersion, '0.44.0');
});

test('the work without a running upgrade does nothing; get without any says none', async () => {
  const s = setup();
  assert.deepEqual(await s.upgrades.get(), { state: 'none' });
  assert.deepEqual(await s.upgrades.work(), { state: 'none' });
  const done = setup({ upgrade: { state: 'done', version: '0.44.0' } });
  assert.deepEqual(await done.upgrades.work(), { state: 'done', version: '0.44.0' });
  assert.deepEqual([s.calls, done.calls], [[], []]);
});
