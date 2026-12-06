// The router's upgrade of itself, asked by the manager (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5):
// its waker service, then its controller, to Dormeto's public image of a newer release, by digest. Only between two
// versions installed the same way (the access digest, access-digest.mjs), only for a router installed `--with upgrades`
// on Dormeto's image (the install record, written by the CLI); every other case is the CLI's (dormeto gcp routers install).
// The request records the upgrade and queues its work: the task runs in the controller's old revision, which Cloud Run
// keeps until the request ends, and a task retried reaches the new controller, which goes on from what is done.
import { Refusal } from './onboarding.mjs';

const REPOSITORY = 'docker.pkg.dev/dormeto-releases/router/router';
const VERSION = /^\d+\.\d+\.\d+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
// A running upgrade older than this was lost (its task gave up): another may start.
const RUNNING_MS = 15 * 60_000;
// The new controller takes the requests a moment after its revision is ready.
const HEALTH_TRIES = 10;
const HEALTH_PAUSE_MS = 3000;
const INSTALL = 'dormeto gcp routers install';

const bad = (message) => new Refusal(400, 'bad-request', message);
const refuse = (reason, message) => new Refusal(409, reason, message);

// Dormeto's multi-region of a region, as the CLI's install chooses it: europe-* uses europe; us-*, northamerica-* and
// southamerica-* use us; every other region uses asia.
export function multiRegionOf(region) {
  const [prefix] = region.split('-');
  if (prefix === 'europe') return 'europe';
  return ['us', 'northamerica', 'southamerica'].includes(prefix) ? 'us' : 'asia';
}
const repositoryOf = (region) => `${multiRegionOf(region)}-${REPOSITORY}`;
export const imageOf = (region, digests) => `${repositoryOf(region)}@${digests[multiRegionOf(region)]}`;

const numbers = (version) => version.split('.').map(Number);
const newer = (a, b) => {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// `accessDigest`: this image's (access-digest.mjs over its access.json); `health()`: the version the controller's URL answers.
export function createUpgrade({ store, run, tasks, config, accessDigest, health, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now, log }) {
  const repository = repositoryOf(config.region);
  const services = { waker: `dmtr-${config.region}-waker`, controller: `dmtr-${config.region}-controller` };

  async function request({ version, digests, access, by } = {}) {
    if (typeof version !== 'string' || !VERSION.test(version)) throw bad('version must be a release, x.y.z');
    const digest = digests?.[multiRegionOf(config.region)];
    if (typeof digest !== 'string' || !DIGEST.test(digest)) throw bad(`digests.${multiRegionOf(config.region)} must be the image's digest, sha256:<64 hex>`);
    if (typeof access !== 'string' || !access) throw bad('access must be the target version\'s access digest');
    const install = await store.getInstall();
    if (!install?.features?.includes('upgrades')) {
      throw refuse('upgrade-not-granted', `this router's project has not allowed upgrades from the manager: ${INSTALL} --with upgrades`);
    }
    if (!install.digest || !String(install.image).startsWith(`${repository}:`)) {
      throw refuse('own-image', `this router runs an image of its project's own: push ${version} there, then ${INSTALL} --image`);
    }
    if (access !== accessDigest) throw refuse('access-change', `router ${version} needs access this router does not have: ${INSTALL}`);
    if (!newer(version, config.version)) throw refuse('not-newer', `this router runs ${config.version}: ${version} is not newer`);
    const last = await store.getUpgrade();
    if (last?.state === 'running' && now() - last.startedAt < RUNNING_MS) throw refuse('upgrade-running', `an upgrade to ${last.version} is running`);
    const state = { version, from: config.version, digest, state: 'running', step: 'queued', by: by ?? null, startedAt: now() };
    await store.putUpgrade(state);
    await tasks.enqueue({ url: `${config.controllerUrl}/v1/tasks`, body: { action: 'upgrade' } });
    log.info('RouterUpgradeRequested', { from: state.from, to: version, by: state.by });
    return { operation: 'upgrade', state: 'running', version, from: state.from };
  }

  const get = async () => (await store.getUpgrade()) ?? { state: 'none' };

  async function work() {
    let state = await get();
    if (state.state !== 'running') return state;
    const at = async (step) => { state = { ...state, step }; await store.putUpgrade(state); };
    const image = `${repository}@${state.digest}`;
    try {
      // Both read before any deploy: a service on another image is the CLI's to repair, with nothing changed here.
      await at('read');
      const current = {};
      for (const [part, service] of Object.entries(services)) {
        current[part] = (await run.get(service)).template?.containers?.[0]?.image ?? '';
        if (!current[part].startsWith(`${repository}@sha256:`)) throw new Error(`${service} runs ${current[part] || 'no image'}, not Dormeto's image: ${INSTALL}`);
      }
      for (const [part, service] of Object.entries(services)) {
        if (current[part] === image) continue;
        await at(part);
        await run.wait(await run.deploy(service, { image, version: state.version }));
      }
      await at('health');
      let answered;
      for (let attempt = 1; ; attempt += 1) {
        answered = await health().catch((err) => `no answer (${err.message})`);
        if (answered === state.version) break;
        if (attempt >= HEALTH_TRIES) throw new Error(`the controller answers version ${answered}, not ${state.version}`);
        await sleep(HEALTH_PAUSE_MS);
      }
      await at('record');
      await store.putInstall({ image: `${repository}:${state.version}`, routerVersion: state.version, digest: state.digest, updatedAt: new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z') });
      state = { ...state, state: 'done', step: 'done', endedAt: now() };
      await store.putUpgrade(state);
      log.info('RouterUpgraded', { from: state.from, to: state.version, by: state.by });
    } catch (err) {
      state = { ...state, state: 'failed', error: err.message, endedAt: now() };
      await store.putUpgrade(state);
      log.error('RouterUpgradeFailed', { from: state.from, to: state.version, step: state.step, error: err.message });
    }
    return state;
  }

  // What the manager reads before it offers the upgrade: whether this router may, on which image, and this image's access.
  async function info() {
    const install = await store.getInstall().catch(() => null);
    const image = !install?.image ? null : install.digest && String(install.image).startsWith(`${repository}:`) ? 'dormeto' : 'own';
    return { allowed: Boolean(install?.features?.includes('upgrades')), image, access: accessDigest, last: await store.getUpgrade().catch(() => null) };
  }

  return { request, work, get, info };
}
