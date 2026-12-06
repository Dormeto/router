// The router's upgrade of itself, asked by the manager (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, createRegistry, createUpgrade, imageOf } from '../src/upgrade.mjs';

const NEW = `sha256:${'a'.repeat(64)}`;
const US = `sha256:${'b'.repeat(64)}`;
const OLD = `sha256:${'0'.repeat(64)}`;
const REPO = 'europe-docker.pkg.dev/dormeto-releases/router/router';
const ASK = { version: '0.45.0', digests: { europe: NEW, us: US, asia: NEW }, access: 'same', by: 'ann@example.com' };
const INSTALL = { image: `${REPO}:0.44.0`, routerVersion: '0.44.0', digest: OLD, features: ['gke', 'upgrades'], cli: '0.17.0' };
const WAKER = 'dmtr-europe-west2-waker';
const CONTROLLER = 'dmtr-europe-west2-controller';

// `unready`: services whose template's revision does not serve; `deploy`, `ready`: hooks that may throw.
function setup({ install = INSTALL, upgrade = null, images = {}, unready = [], deploy = null, ready = null, health = ['0.45.0'], running = '0.44.0', published = { '0.45.0': NEW, '0.100.0': NEW }, enqueue = null } = {}) {
  const s = { install: install && structuredClone(install), upgrade, t: 1_000_000, calls: [], tasks: [], logs: [], unready: new Set(unready) };
  s.images = { [WAKER]: `${REPO}@${OLD}`, [CONTROLLER]: `${REPO}@${OLD}`, ...images };
  const answers = [...health];
  const said = (event, detail) => s.logs.push([event, detail]);
  s.upgrades = createUpgrade({
    store: {
      getInstall: async () => s.install && structuredClone(s.install),
      putInstall: async (patch) => { s.install = { ...s.install, ...patch }; },
      getUpgrade: async () => s.upgrade && structuredClone(s.upgrade),
      putUpgrade: async (state, from) => {
        if (JSON.stringify(s.upgrade ?? null) !== JSON.stringify(from ?? null)) return false;
        s.upgrade = structuredClone(state);
        return true;
      },
    },
    run: {
      get: async (service) => {
        s.calls.push(`get ${service}`);
        const serves = !s.unready.has(service);
        return {
          template: { containers: [{ image: s.images[service] }] }, reconciling: false,
          terminalCondition: serves ? { state: 'CONDITION_SUCCEEDED' } : { state: 'CONDITION_FAILED', message: 'image not found' },
          latestCreatedRevision: 'r2', latestReadyRevision: serves ? 'r2' : 'r1',
        };
      },
      deploy: async (service, to) => {
        s.calls.push(`deploy ${service} ${to.version}`);
        if (deploy) await deploy(service, to);
        s.images[service] = to.image;
      },
      ready: async (service, image) => {
        s.calls.push(`ready ${service}`);
        assert.equal(image, `${REPO}@${NEW}`);
        if (ready) await ready(service);
        if (s.unready.has(service)) throw new Error(`Cloud Run: ${service} does not serve its new revision: image not found`);
      },
    },
    tasks: { enqueue: async (task) => { if (enqueue) await enqueue(); s.tasks.push(task); } },
    config: { project: 'p', region: 'europe-west2', version: running, controllerUrl: 'https://controller.example' },
    accessDigest: 'same',
    health: async () => { s.calls.push('health'); return answers.length > 1 ? answers.shift() : answers[0]; },
    digestOf: async (repository, version) => { assert.equal(repository, REPO); if (published instanceof Error) throw published; return published[version] ?? null; },
    sleep: async () => {},
    now: () => s.t,
    log: { info: said, warn: said, error: said },
  });
  return s;
}

const refused = async (promise, status, reason) => {
  await assert.rejects(promise, (err) => {
    assert.deepEqual([err.name, err.status, err.reason], ['Refusal', status, reason], err.message);
    return true;
  });
};
const RUNNING = { version: '0.45.0', from: '0.44.0', digest: NEW, state: 'running', step: 'queued', by: 'ann@example.com', startedAt: 1_000_000 };

test('imageOf: Dormeto\'s public image in the multi-region of the router\'s region, by digest', () => {
  const digests = { europe: NEW, us: US, asia: NEW };
  assert.equal(imageOf('europe-west2', digests), `${REPO}@${NEW}`);
  for (const region of ['us-central1', 'northamerica-northeast1', 'southamerica-east1']) assert.equal(imageOf(region, digests), `us-docker.pkg.dev/dormeto-releases/router/router@${US}`);
  assert.equal(imageOf('australia-southeast1', digests), `asia-docker.pkg.dev/dormeto-releases/router/router@${NEW}`);
});

test('compareVersions: by numbers, a pre-release before its release', () => {
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);
  assert.equal(compareVersions('0.45.0', '0.45.0'), 0);
  assert.equal(compareVersions('0.44.9', '0.45.0'), -1);
  assert.equal(compareVersions('0.45.0', '0.45.0-dev.1'), 1);
  assert.equal(compareVersions('0.45.0-dev.1', '0.45.0'), -1);
  assert.equal(compareVersions('0.45.1', '0.45.0-dev.1'), 1);
  assert.equal(compareVersions('0.44.0', '0.45.0-dev.1'), -1);
});

test('the registry gives a release\'s digest from the tag\'s manifest, without a token; none for a tag it does not have', async () => {
  const asked = [];
  const fetch = async (url, init) => {
    asked.push([url, init.method, init.headers.authorization]);
    return url.endsWith('/0.45.0') ? { ok: true, status: 200, headers: new Headers({ 'docker-content-digest': NEW }) } : { ok: false, status: url.endsWith('/9.9.9') ? 404 : 503, headers: new Headers() };
  };
  const digestOf = createRegistry({ fetch });
  assert.equal(await digestOf(REPO, '0.45.0'), NEW);
  assert.equal(await digestOf(REPO, '9.9.9'), null);
  await assert.rejects(digestOf(REPO, '0.46.0'), /HTTP 503/);
  assert.deepEqual(asked[0], ['https://europe-docker.pkg.dev/v2/dormeto-releases/router/router/manifests/0.45.0', 'HEAD', undefined]);
});

test('a request records the upgrade as running and queues its work', async () => {
  const s = setup();
  assert.deepEqual(await s.upgrades.request(ASK), { operation: 'upgrade', state: 'running', version: '0.45.0', from: '0.44.0' });
  assert.deepEqual(s.upgrade, RUNNING);
  assert.deepEqual(s.tasks, [{ url: 'https://controller.example/v1/tasks', body: { action: 'upgrade' } }]);
  assert.deepEqual(s.calls, [], 'nothing is deployed in the request');
  assert.deepEqual(await s.upgrades.get(), { version: '0.45.0', from: '0.44.0', state: 'running', step: 'queued', by: 'ann@example.com', startedAt: 1_000_000 }, 'the digest is not shown');
});

test('a malformed request is refused 400', async () => {
  const s = setup();
  for (const ask of [
    { ...ASK, version: '0.45' }, { ...ASK, version: '0.45.0-dev.1' }, { ...ASK, digests: undefined }, { ...ASK, digests: { us: US } },
    { ...ASK, digests: { ...ASK.digests, europe: 'latest' } }, { ...ASK, digests: { ...ASK.digests, europe: `${NEW}\n` } }, { ...ASK, access: '' },
  ]) await refused(s.upgrades.request(ask), 400, 'bad-request');
  assert.equal(s.upgrade, null);
});

test('a digest that is not the release\'s in Dormeto\'s registry is refused: no other image goes under a version\'s name', async () => {
  const s = setup();
  await refused(s.upgrades.request({ ...ASK, digests: { ...ASK.digests, europe: OLD } }), 400, 'bad-request');
  await refused(s.upgrades.request({ ...ASK, version: '9.9.9' }), 400, 'bad-request');
  await refused(setup({ published: new Error('HTTP 503') }).upgrades.request(ASK), 409, 'registry-unreadable');
  assert.deepEqual([s.upgrade, s.tasks], [null, []]);
});

test('refusals: what the design leaves to the CLI, and what makes no sense', async () => {
  await refused(setup({ install: { ...INSTALL, features: ['gke'] } }).upgrades.request(ASK), 409, 'upgrade-not-granted');
  await refused(setup({ install: null }).upgrades.request(ASK), 409, 'upgrade-not-granted');
  await refused(setup({ install: { image: 'europe-west1-docker.pkg.dev/mine/dormeto/router:0.44.0', features: ['upgrades'] } }).upgrades.request(ASK), 409, 'own-image');
  await refused(setup({ install: { image: 'europe-west1-docker.pkg.dev/mine/dormeto/router:0.44.0', digest: OLD, features: ['upgrades'] } }).upgrades.request(ASK), 409, 'own-image');
  await refused(setup().upgrades.request({ ...ASK, access: 'other' }), 409, 'access-change');
  await refused(setup().upgrades.request({ ...ASK, version: '0.44.0' }), 409, 'not-newer');
  await refused(setup().upgrades.request({ ...ASK, version: '0.9.9' }), 409, 'not-newer');
  await refused(setup({ upgrade: { ...RUNNING, startedAt: 1_000_000 - 14 * 60_000 } }).upgrades.request(ASK), 409, 'upgrade-running');
});

test('an upgrade left running for 15 minutes reads as failed and, like one that ended, does not hold the next', async () => {
  const stale = { ...RUNNING, step: 'health', startedAt: 1_000_000 - 16 * 60_000 };
  const s = setup({ upgrade: stale });
  assert.deepEqual([(await s.upgrades.get()).state, (await s.upgrades.get()).error], ['failed', 'the upgrade did not end: ask again']);
  assert.deepEqual((await s.upgrades.work()).state, 'failed', 'its late task does nothing');
  assert.deepEqual(s.calls, []);
  for (const upgrade of [stale, { ...RUNNING, state: 'failed', endedAt: 5 }, { ...RUNNING, state: 'done', endedAt: 5 }]) {
    assert.equal((await setup({ upgrade }).upgrades.request(ASK)).state, 'running');
  }
});

test('a dev router takes its release; 0.100.0 is newer than 0.44.0', async () => {
  assert.equal((await setup({ running: '0.45.0-dev.1' }).upgrades.request(ASK)).state, 'running');
  assert.equal((await setup().upgrades.request({ ...ASK, version: '0.100.0' })).state, 'running');
});

test('two requests at once: one is taken, the other refused', async () => {
  const s = setup();
  const settledAll = await Promise.allSettled([s.upgrades.request(ASK), s.upgrades.request(ASK)]);
  assert.deepEqual(settledAll.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(settledAll.find((r) => r.status === 'rejected').reason.reason, 'upgrade-running');
  assert.equal(s.tasks.length, 1);
});

test('a work that cannot be queued fails the upgrade at once, and the next request is taken', async () => {
  let down = true;
  const s = setup({ enqueue: async () => { if (down) throw new Error('Cloud Tasks: 503'); } });
  await assert.rejects(s.upgrades.request(ASK), /Cloud Tasks: 503/);
  assert.deepEqual([s.upgrade.state, s.upgrade.error], ['failed', 'the work could not be queued: Cloud Tasks: 503']);
  down = false;
  assert.equal((await s.upgrades.request(ASK)).state, 'running');
});

test('the work: both read, the waker, then the controller, the health, the record, done', async () => {
  const s = setup();
  await s.upgrades.request(ASK);
  s.t += 5000;
  const state = await s.upgrades.work();
  assert.deepEqual(s.calls, [
    `get ${WAKER}`, `get ${CONTROLLER}`,
    `deploy ${WAKER} 0.45.0`, `ready ${WAKER}`,
    `deploy ${CONTROLLER} 0.45.0`, `ready ${CONTROLLER}`,
    'health',
  ]);
  assert.deepEqual(s.images, { [WAKER]: `${REPO}@${NEW}`, [CONTROLLER]: `${REPO}@${NEW}` });
  assert.deepEqual(state, { version: '0.45.0', from: '0.44.0', state: 'done', step: 'done', by: 'ann@example.com', startedAt: 1_000_000, endedAt: 1_005_000 });
  assert.deepEqual(s.install, { ...INSTALL, image: `${REPO}:0.45.0`, routerVersion: '0.45.0', digest: NEW, updatedAt: '1970-01-01T00:16:45Z' });
  assert.deepEqual(await s.upgrades.get(), state);
  assert.deepEqual(s.logs.at(-1), ['RouterUpgraded', { from: '0.44.0', to: '0.45.0', by: 'ann@example.com' }]);
});

test('the work run again by the new controller (the task retried): services serving the target are left, the rest goes on', async () => {
  const s = setup({ images: { [WAKER]: `${REPO}@${NEW}`, [CONTROLLER]: `${REPO}@${NEW}` }, running: '0.45.0' });
  s.upgrade = { ...RUNNING, step: 'controller' };
  assert.equal((await s.upgrades.work()).state, 'done');
  assert.deepEqual(s.calls, [`get ${WAKER}`, `get ${CONTROLLER}`, 'health']);
  assert.equal(s.install.routerVersion, '0.45.0');
});

test('a service that runs another image than Dormeto\'s fails the upgrade before any deploy', async () => {
  const s = setup({ images: { [CONTROLLER]: 'europe-west1-docker.pkg.dev/mine/x/router:1' } });
  await s.upgrades.request(ASK);
  const state = await s.upgrades.work();
  assert.deepEqual([state.state, state.step], ['failed', 'read']);
  assert.match(state.error, /dmtr-europe-west2-controller runs europe-west1-docker\.pkg\.dev\/mine\/x\/router:1, not Dormeto's image: dormeto gcp routers install/);
  assert.deepEqual(s.calls, [`get ${WAKER}`, `get ${CONTROLLER}`]);
  assert.equal(s.install.routerVersion, '0.44.0');
});

test('a revision that does not start: the template goes back to the image that serves, the upgrade fails, and asked again it deploys again', async () => {
  const s = setup({ unready: [WAKER] });
  await s.upgrades.request(ASK);
  s.t += 9000;
  const state = await s.upgrades.work();
  assert.deepEqual([state.state, state.step, state.error, state.endedAt], ['failed', 'waker', `Cloud Run: ${WAKER} does not serve its new revision: image not found`, 1_009_000]);
  assert.deepEqual(s.calls, [`get ${WAKER}`, `get ${CONTROLLER}`, `deploy ${WAKER} 0.45.0`, `ready ${WAKER}`, `deploy ${WAKER} 0.44.0`]);
  assert.deepEqual(s.images, { [WAKER]: `${REPO}@${OLD}`, [CONTROLLER]: `${REPO}@${OLD}` }, 'no service is left on a template that does not serve');
  assert.equal(s.install.routerVersion, '0.44.0');
  assert.equal(s.logs.at(-1)[0], 'RouterUpgradeFailed');
  // Asked again once the cause is gone: the waker is not taken for done.
  s.unready.clear();
  s.calls.length = 0;
  await s.upgrades.request(ASK);
  assert.equal((await s.upgrades.work()).state, 'done');
  assert.ok(s.calls.includes(`deploy ${WAKER} 0.45.0`));
});

test('a template already on the target whose revision does not serve is not taken for done', async () => {
  const s = setup({ images: { [WAKER]: `${REPO}@${NEW}` }, unready: [WAKER] });
  await s.upgrades.request(ASK);
  const state = await s.upgrades.work();
  assert.deepEqual([state.state, state.step], ['failed', 'waker']);
  assert.match(state.error, /does not serve its new revision: image not found: dormeto gcp routers install/);
  assert.ok(!s.calls.some((c) => c.startsWith(`deploy ${CONTROLLER}`)), 'the controller is not touched');
});

test('a deploy Google refuses fails the upgrade at its step, the record untouched', async () => {
  const s = setup({ deploy: async (service, to) => { if (service === CONTROLLER && to.version === '0.45.0') throw new Error('Google: 403 permission denied'); } });
  await s.upgrades.request(ASK);
  const state = await s.upgrades.work();
  assert.deepEqual([state.state, state.step, state.error], ['failed', 'controller', 'Google: 403 permission denied']);
  assert.equal(s.images[CONTROLLER], `${REPO}@${OLD}`);
  assert.equal(s.install.routerVersion, '0.44.0');
});

test('the health is asked until the new controller answers the target version', async () => {
  const s = setup({ health: ['0.44.0', '0.44.0', '0.45.0'] });
  await s.upgrades.request(ASK);
  assert.equal((await s.upgrades.work()).state, 'done');
  assert.equal(s.calls.filter((c) => c === 'health').length, 3);
});

test('a failure after the controller was replaced is thrown, so the queue runs the task again, and the upgrade can still end', async () => {
  const s = setup({ health: ['0.44.0'] });
  await s.upgrades.request(ASK);
  await assert.rejects(s.upgrades.work(), /the controller answers version 0\.44\.0, not 0\.45\.0/);
  assert.deepEqual([s.upgrade.state, s.upgrade.step, s.upgrade.error], ['running', 'health', 'the controller answers version 0.44.0, not 0.45.0']);
  assert.equal(s.install.routerVersion, '0.44.0');
  assert.equal(s.logs.at(-1)[0], 'RouterUpgradeRetried');
  // The retried task, on the new controller.
  const next = setup({ upgrade: s.upgrade, images: s.images, running: '0.45.0' });
  assert.equal((await next.upgrades.work()).state, 'done');
  assert.equal(next.install.routerVersion, '0.45.0');
});

test('the queue\'s tries run out after the controller was replaced: the same version asked again ends the upgrade', async () => {
  const s = setup({ upgrade: { ...RUNNING, step: 'record', startedAt: 1_000_000 - 20 * 60_000 }, images: { [WAKER]: `${REPO}@${NEW}`, [CONTROLLER]: `${REPO}@${NEW}` }, running: '0.45.0' });
  assert.deepEqual(await s.upgrades.request(ASK), { operation: 'upgrade', state: 'running', version: '0.45.0', from: '0.44.0' });
  assert.equal((await s.upgrades.work()).state, 'done');
  assert.deepEqual([s.install.routerVersion, s.install.digest], ['0.45.0', NEW]);
  await refused(s.upgrades.request(ASK), 409, 'not-newer');
});

test('two works at once: the one that lost the state stops without writing over the other', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const s = setup({ ready: async (service) => { if (service === WAKER) await held; } });
  await s.upgrades.request(ASK);
  const first = s.upgrades.work();
  await new Promise((resolve) => { setImmediate(resolve); });
  // Another work takes the upgrade over while the first waits on the waker.
  s.upgrade = { ...s.upgrade, step: 'controller' };
  release();
  assert.deepEqual((await first).step, 'controller', 'it answers the state as it is, and wrote nothing');
  assert.equal(s.upgrade.state, 'running');
  assert.ok(!s.calls.includes('health'));
});

test('a stored upgrade that names no release or digest is failed, never deployed', async () => {
  for (const broken of [{ ...RUNNING, digest: 'sha256:zz' }, { ...RUNNING, version: 'latest' }]) {
    const s = setup({ upgrade: broken });
    assert.equal((await s.upgrades.work()).state, 'failed');
    assert.deepEqual(s.calls, []);
  }
});

test('the work without a running upgrade does nothing; get without any says none', async () => {
  const s = setup();
  assert.deepEqual(await s.upgrades.get(), { state: 'none' });
  assert.deepEqual(await s.upgrades.work(), { state: 'none' });
  const done = setup({ upgrade: { ...RUNNING, state: 'done' } });
  assert.equal((await done.upgrades.work()).state, 'done');
  assert.deepEqual([s.calls, done.calls], [[], []]);
});

test('info: whether the manager may ask, on which image, the version its install record names, this image\'s access and the last upgrade', async () => {
  assert.deepEqual(await setup().upgrades.info(), { allowed: true, image: 'dormeto', recorded: '0.44.0', access: 'same', last: { state: 'none' } });
  assert.deepEqual(await setup({ install: null }).upgrades.info(), { allowed: false, image: null, access: 'same', last: { state: 'none' } });
  // A record without a version (one a CLI before the field wrote): absent, not null.
  assert.deepEqual(await setup({ install: { image: 'x/y:1', features: [] } }).upgrades.info(), { allowed: false, image: 'own', access: 'same', last: { state: 'none' } });
});

test('info: recorded stays the version before while an upgrade has not ended, and is the release once it has', async () => {
  const s = setup({ health: ['0.44.0'] });
  await s.upgrades.request(ASK);
  await assert.rejects(s.upgrades.work(), /the controller answers version 0\.44\.0, not 0\.45\.0/);
  assert.equal((await s.upgrades.info()).recorded, '0.44.0');
  const next = setup({ upgrade: s.upgrade, images: s.images, running: '0.45.0' });
  await next.upgrades.work();
  const info = await next.upgrades.info();
  assert.deepEqual([info.recorded, info.last.state], ['0.45.0', 'done']);
});

// A record or a state that cannot be read is no answer: said absent, it would read as a router with nothing to finish, and
// the manager would drop its mark of an unfinished upgrade (the review, 2026-12-06).
test('info: an install record or an upgrade state that cannot be read fails the answer, never read as none', async () => {
  for (const broken of ['install', 'upgrade']) {
    const s = setup();
    Object.defineProperty(s, broken, { get() { throw new Error('firestore: 503'); } });
    await assert.rejects(s.upgrades.info(), /firestore: 503/, broken);
  }
});
