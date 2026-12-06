// The router's upgrade of itself, asked by the manager (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5):
// its waker service, then its controller, to Dormeto's public image of a newer release, by digest. Only between two
// versions installed the same way (the access digest, access-digest.mjs), only for a router installed `--with upgrades`
// on Dormeto's image (the install record, written by the CLI); every other case is the CLI's (dormeto gcp routers install).
// The request records the upgrade and queues its work: the task runs in the controller's old revision, which Cloud Run
// keeps until the request ends, and a task retried reaches the new controller, which goes on from what is done.
import { Refusal } from './onboarding.mjs';
import { settled } from './run.mjs';

const REPOSITORY = 'docker.pkg.dev/dormeto-releases/router/router';
const VERSION = /^\d+\.\d+\.\d+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
// A running upgrade older than this was lost (its task gave up): it reads as failed, and another may start. The work's
// own waits end before it: 5 minutes a service (run.mjs), then the health.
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

// -1, 0 or 1. A pre-release (0.45.0-dev.1, a dev router's) comes before its release and after the release before it.
export function compareVersions(a, b) {
  const parts = (v) => {
    const [base, pre] = String(v).split('-', 2);
    return { numbers: base.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre !== undefined };
  };
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) if ((x.numbers[i] ?? 0) !== (y.numbers[i] ?? 0)) return (x.numbers[i] ?? 0) > (y.numbers[i] ?? 0) ? 1 : -1;
  if (x.pre === y.pre) return 0;
  return x.pre ? -1 : 1;
}

// The digest Dormeto's registry gives a release's tag, read without a token (the image is public), as the CLI reads it.
export function createRegistry({ fetch = globalThis.fetch } = {}) {
  return async function digestOf(repository, version) {
    const [host, ...path] = repository.split('/');
    const res = await fetch(`https://${host}/v2/${path.join('/')}/manifests/${version}`, {
      method: 'HEAD',
      headers: { accept: 'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.headers.get('docker-content-digest');
  };
}

// `accessDigest`: this image's (access-digest.mjs over its access.json); `health()`: the version the controller's URL
// answers; `digestOf(repository, version)`: the registry's digest of a release, null when it has none.
export function createUpgrade({ store, run, tasks, config, accessDigest, health, digestOf, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now, log }) {
  const repository = repositoryOf(config.region);
  const multiRegion = multiRegionOf(config.region);
  const services = { waker: `dmtr-${config.region}-waker`, controller: `dmtr-${config.region}-controller` };
  const lost = (state) => state?.state === 'running' && now() - state.startedAt >= RUNNING_MS;

  async function request({ version, digests, access, by } = {}) {
    if (typeof version !== 'string' || !VERSION.test(version)) throw bad('version must be a release, x.y.z');
    const digest = digests?.[multiRegion];
    if (typeof digest !== 'string' || !DIGEST.test(digest)) throw bad(`digests.${multiRegion} must be the image's digest, sha256:<64 hex>`);
    if (typeof access !== 'string' || !access) throw bad('access must be the target version\'s access digest');
    const install = await store.getInstall();
    if (!install?.features?.includes('upgrades')) {
      throw refuse('upgrade-not-granted', `this router's project has not allowed upgrades from the manager: ${INSTALL} --with upgrades`);
    }
    if (!install.digest || !String(install.image).startsWith(`${repository}:`)) {
      throw refuse('own-image', `this router runs an image of its project's own: push ${version} there, then ${INSTALL} --image`);
    }
    if (access !== accessDigest) throw refuse('access-change', `router ${version} needs access this router does not have: ${INSTALL}`);
    // Newer than what runs; or what runs already while the record still names the version before (an upgrade that
    // replaced the controller and did not end): asked again, it ends.
    const order = compareVersions(version, config.version);
    if (order < 0 || (order === 0 && install.routerVersion === version)) throw refuse('not-newer', `this router runs ${config.version}: ${version} is not newer`);
    const last = await store.getUpgrade();
    if (last?.state === 'running' && !lost(last)) throw refuse('upgrade-running', `an upgrade to ${last.version} is running`);
    // The digest is the release's own in Dormeto's registry: no other image of the repository goes under a version's name.
    let published;
    try {
      published = await digestOf(repository, version);
    } catch (err) {
      throw refuse('registry-unreadable', `Dormeto's registry did not answer for router ${version} (${err.message}): ask again, or ${INSTALL}`);
    }
    if (published !== digest) throw bad(`digests.${multiRegion} is not router ${version}'s in ${repository}`);
    const state = { version, from: install.routerVersion ?? config.version, digest, state: 'running', step: 'queued', by: by ?? null, startedAt: now() };
    if (!(await store.putUpgrade(state, last))) throw refuse('upgrade-running', 'another upgrade has just started');
    try {
      await tasks.enqueue({ url: `${config.controllerUrl}/v1/tasks`, body: { action: 'upgrade' } });
    } catch (err) {
      await store.putUpgrade({ ...state, state: 'failed', error: `the work could not be queued: ${err.message}`, endedAt: now() }, state);
      throw err;
    }
    log.info('RouterUpgradeRequested', { from: state.from, to: version, by: state.by });
    return { operation: 'upgrade', state: 'running', version, from: state.from };
  }

  // The last upgrade, without its digest; one left running past its time reads as failed.
  const shown = (state) => {
    if (!state) return { state: 'none' };
    const { digest: _kept, ...rest } = state;
    return lost(state) ? { ...rest, state: 'failed', error: 'the upgrade did not end: ask again' } : rest;
  };
  const get = async () => shown(await store.getUpgrade());

  // The task's work. A failure that asking again cannot mend ends the upgrade `failed`; one after the controller was
  // replaced (the health, the record) is thrown, the state still running: the queue runs the task again, and when its
  // tries run out the same request, asked again, ends it.
  async function work() {
    let state = await store.getUpgrade();
    if (state?.state !== 'running' || lost(state)) return shown(state);
    // Each step is written from the state this work holds: another work that took the upgrade over stops this one.
    const write = async (next) => {
      if (!(await store.putUpgrade(next, state))) throw Object.assign(new Error('another work took this upgrade over'), { superseded: true });
      state = next;
    };
    const fail = async (message) => {
      await write({ ...state, state: 'failed', error: message, endedAt: now() });
      log.error('RouterUpgradeFailed', { from: state.from, to: state.version, step: state.step, error: message });
      return shown(state);
    };
    try {
      // What is stored is what gets deployed: read as strictly as the request was.
      if (!VERSION.test(String(state.version)) || !DIGEST.test(String(state.digest))) return await fail('the stored upgrade names no release and digest');
      const image = `${repository}@${state.digest}`;
      // Both read before any deploy: a service on another image is the CLI's to repair, with nothing changed here.
      await write({ ...state, step: 'read' });
      const before = {};
      for (const [part, service] of Object.entries(services)) {
        before[part] = settled(await run.get(service));
        if (!before[part].image.startsWith(`${repository}@sha256:`)) return await fail(`${service} runs ${before[part].image || 'no image'}, not Dormeto's image: ${INSTALL}`);
      }
      for (const [part, service] of Object.entries(services)) {
        if (before[part].image === image && before[part].ready) continue;
        await write({ ...state, step: part });
        try {
          if (before[part].image !== image) await run.deploy(service, { image, version: state.version });
          await run.ready(service, image);
        } catch (err) {
          // The template back on the image that serves, so the service says what it runs; the upgrade failed.
          const back = before[part].image !== image
            ? await run.deploy(service, { image: before[part].image, version: state.from }).then(() => '', (e) => `; its template could not be put back (${e.message}): ${INSTALL}`)
            : `: ${INSTALL}`;
          return await fail(`${err.message}${back}`);
        }
      }
      await write({ ...state, step: 'health' });
      let answered;
      for (let attempt = 1; ; attempt += 1) {
        answered = await health().catch((err) => `no answer (${err.message})`);
        if (answered === state.version) break;
        if (attempt >= HEALTH_TRIES) throw new Error(`the controller answers version ${answered}, not ${state.version}`);
        await sleep(HEALTH_PAUSE_MS);
      }
      await write({ ...state, step: 'record' });
      await store.putInstall({ image: `${repository}:${state.version}`, routerVersion: state.version, digest: state.digest, updatedAt: new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z') });
      await write({ ...state, state: 'done', step: 'done', endedAt: now() });
      log.info('RouterUpgraded', { from: state.from, to: state.version, by: state.by });
      return shown(state);
    } catch (err) {
      if (err.superseded) return shown(await store.getUpgrade());
      log.warn('RouterUpgradeRetried', { from: state.from, to: state.version, step: state.step, error: err.message });
      await store.putUpgrade({ ...state, error: err.message }, state).catch(() => {});
      throw err;
    }
  }

  // What the manager reads before it offers the upgrade: whether this router may, on which image, and this image's access.
  // `recorded`: the version the install record names, absent when it names none. It stays the version before while an
  // upgrade that replaced the controller has not ended, which is how the manager tells that one from a router the CLI
  // installed at the same version after a failed upgrade.
  // A record or a state that cannot be read fails the answer: said absent, it would read as a router with nothing to finish.
  async function info() {
    const install = await store.getInstall();
    const image = !install?.image ? null : install.digest && String(install.image).startsWith(`${repository}:`) ? 'dormeto' : 'own';
    const recorded = typeof install?.routerVersion === 'string' && install.routerVersion ? { recorded: install.routerVersion } : {};
    return { allowed: Boolean(install?.features?.includes('upgrades')), image, ...recorded, access: accessDigest, last: shown(await store.getUpgrade()) };
  }

  return { request, work, get, info };
}
