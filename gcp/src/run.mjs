// Cloud Run: the router's own two services, read and updated by the router when the manager asks for an upgrade
// (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5.2). Only a router installed `--with upgrades`
// holds these permissions, on its controller and waker services alone (access.json, the feature `upgrades`). The
// update's operation is not read (it is no child of the service, so a grant on the service may not reach it): the
// service itself says when its new revision serves.
const RUN = 'https://run.googleapis.com/v2';
const READY = 'CONDITION_SUCCEEDED';
const READY_MS = 300_000;
const POLL_MS = 3_000;

export const CALLS = {
  get: ['run.services.get'],
  deploy: ['run.services.get', 'run.services.update'],
  ready: ['run.services.get'],
};

// A service as the upgrade reads it: its template's image, and whether the revision of that template serves (the
// CLI's own test of a service, its terminal condition, with the revisions' names: a template whose revision never
// started keeps the old revision serving, and is not ready).
export function settled(service) {
  const image = service.template?.containers?.[0]?.image ?? '';
  const condition = service.terminalCondition;
  const ready = !service.reconciling && condition?.state === READY
    && Boolean(service.latestReadyRevision) && service.latestReadyRevision === service.latestCreatedRevision;
  return { image, ready, reconciling: Boolean(service.reconciling), why: condition?.message || condition?.state || 'no condition' };
}

export function createRun({ google, project, region, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now }) {
  const url = (service) => `${RUN}/projects/${project}/locations/${region}/services/${service}`;
  const get = (service) => google.request('GET', url(service));

  // The template as it is, but its first container's image and DMT_VERSION: every other setting of the install stays
  // (the mask names the template alone). Cloud Run names the new revision.
  async function deploy(service, { image, version }) {
    const { template } = await get(service);
    const { revision: _named, containers: [first, ...others], ...kept } = template;
    const env = first.env ?? [];
    const versioned = env.some((e) => e.name === 'DMT_VERSION')
      ? env.map((e) => (e.name === 'DMT_VERSION' ? { name: 'DMT_VERSION', value: version } : e))
      : [...env, { name: 'DMT_VERSION', value: version }];
    await google.request('PATCH', `${url(service)}?updateMask=template`, { template: { ...kept, containers: [{ ...first, image, env: versioned }, ...others] } });
  }

  // Until the service serves the revision of `image`; throws with Cloud Run's reason when that revision does not start, or
  // after 5 minutes.
  async function ready(service, image) {
    const deadline = now() + READY_MS;
    for (;;) {
      const state = settled(await get(service));
      if (state.image === image && state.ready) return;
      if (state.image === image && !state.reconciling && state.why !== 'no condition') throw new Error(`Cloud Run: ${service} does not serve its new revision: ${state.why}`);
      if (now() > deadline) throw new Error(`Cloud Run: ${service} did not serve its new revision within ${READY_MS / 1000} s (${state.why})`);
      await sleep(POLL_MS);
    }
  }

  return { get, deploy, ready };
}
