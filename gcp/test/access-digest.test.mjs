// The access digest (vision docs/specs/2026-12-06-google-cloud-router-upgrade-design.md §5.3): what an install grants and
// writes, in one value. Two router versions with the same digest need the same install: the manager may upgrade one to the
// other; a different digest sends the upgrade to the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { accessDigest } from '../src/access-digest.mjs';

const load = async () => JSON.parse(await readFile(new URL('../access.json', import.meta.url), 'utf8'));
const changed = async (edit) => {
  const [before, after] = [await load(), await load()];
  edit(after);
  return accessDigest(before) !== accessDigest(after);
};

test('the digest is a SHA-256 in hex, the same for the same manifest whatever its keys\' order', async () => {
  const m = await load();
  assert.match(accessDigest(m), /^[0-9a-f]{64}$/);
  const reordered = Object.fromEntries(Object.entries(m).reverse());
  assert.equal(accessDigest(reordered), accessDigest(m));
});

test('the digest changes with what an install grants or writes', async () => {
  assert.ok(await changed((m) => { m.install += 1; }), 'the install number');
  assert.ok(await changed((m) => { m.apis.push('x.googleapis.com'); }), 'an API');
  assert.ok(await changed((m) => { m.roles.dormetoRouter.permissions.push('compute.disks.get'); }), 'a permission');
  assert.ok(await changed((m) => { m.router.push({ role: 'roles/viewer', on: 'project' }); }), 'a grant');
  assert.ok(await changed((m) => { m.router[1].condition.expression += ' '; }), 'a condition');
  assert.ok(await changed((m) => { m.predefined['roles/run.invoker'].push('run.jobs.run'); }), 'a predefined role\'s use');
  assert.ok(await changed((m) => { m.features.gke.roles.dormetoRouterKubernetes.permissions.push('container.pods.list'); }), 'a feature\'s permission');
  assert.ok(await changed((m) => { m.features.gke.router[0].on = 'controller'; }), 'a feature\'s grant');
  assert.ok(await changed((m) => { m.features.gke.apis.push('y.googleapis.com'); }), 'a feature\'s API');
});

test('the digest does not change with words, the caller\'s permissions or the manager\'s connection', async () => {
  assert.ok(!(await changed((m) => { m.roles.dormetoRouter.description = 'other words'; m.roles.dormetoRouter.title = 'Other'; })));
  assert.ok(!(await changed((m) => { m.router[1].condition.title = 'Other'; })));
  assert.ok(!(await changed((m) => { m.features.gke.roles.dormetoRouterKubernetes.description = 'other words'; })));
  assert.ok(!(await changed((m) => { m.operator.install.read.push('x.y.z'); })));
  assert.ok(!(await changed((m) => { m.manager.apis.push('z.googleapis.com'); })));
  assert.ok(!(await changed((m) => { m.roles.dormetoRouter.permissions.reverse(); })), 'a list\'s order');
});

test('the feature upgrades: one role on the router\'s two services, no API, nothing on the project', async () => {
  const { features, install } = await load();
  assert.equal(install, 1);
  const f = features.upgrades;
  assert.deepEqual(f.apis, []);
  assert.deepEqual(f.roles.dormetoRouterUpgrade.permissions, ['run.services.get', 'run.services.update', 'run.operations.get']);
  assert.deepEqual(f.router, [
    { role: 'projects/{project}/roles/dormetoRouterUpgrade', on: 'controller' },
    { role: 'projects/{project}/roles/dormetoRouterUpgrade', on: 'waker' },
  ]);
  assert.deepEqual(f.operator, {});
});
