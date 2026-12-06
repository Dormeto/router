// Cloud Run: the router's own two services, read and updated by the router when the manager asks for an upgrade
// (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5.2). Only a router installed `--with upgrades`
// holds these permissions, on its controller and waker services alone (access.json, the feature `upgrades`).
const RUN = 'https://run.googleapis.com/v2';
const WAIT_MS = 600_000;
const POLL_MS = 3_000;

export const CALLS = {
  get: ['run.services.get'],
  deploy: ['run.services.get', 'run.services.update'],
  wait: ['run.operations.get'],
};

export function createRun({ google, project, region, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now }) {
  const url = (service) => `${RUN}/projects/${project}/locations/${region}/services/${service}`;
  const get = (service) => google.request('GET', url(service));

  // The template as it is, but its first container's image and DMT_VERSION: every other setting of the install stays
  // (the mask names the template alone). Cloud Run names the new revision. Returns the operation.
  async function deploy(service, { image, version }) {
    const { template } = await get(service);
    const { revision: _named, containers: [first, ...others], ...kept } = template;
    const env = first.env ?? [];
    const versioned = env.some((e) => e.name === 'DMT_VERSION')
      ? env.map((e) => (e.name === 'DMT_VERSION' ? { name: 'DMT_VERSION', value: version } : e))
      : [...env, { name: 'DMT_VERSION', value: version }];
    return google.request('PATCH', `${url(service)}?updateMask=template`, { template: { ...kept, containers: [{ ...first, image, env: versioned }, ...others] } });
  }

  // Until the operation is done (its new revision serves): its response, or Google's error; 10 minutes at most.
  async function wait(operation) {
    let op = operation;
    const deadline = now() + WAIT_MS;
    while (!op.done) {
      if (now() > deadline) throw new Error(`Cloud Run: the operation ${operation.name} did not end within ${WAIT_MS / 1000} s`);
      await sleep(POLL_MS);
      op = await google.request('GET', `${RUN}/${operation.name}`);
    }
    if (op.error) throw new Error(`Cloud Run: ${op.error.message ?? JSON.stringify(op.error)}`);
    return op.response;
  }

  return { get, deploy, wait };
}
