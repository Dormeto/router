// The access digest: one value for what an install of this router grants and writes (the APIs, the roles' permissions, the
// grants with their conditions, the features, and `install`, the number a change to the install's steps bumps). Two
// versions with the same digest are installed the same way, so a router upgrades itself from one to the other; any
// difference is the CLI's to apply (dormeto gcp routers install). Titles and descriptions, the caller's permissions
// (`operator`) and the manager's connection (`manager`) are not part of it.
import { createHash } from 'node:crypto';

const sorted = (list) => [...list].sort();
const permissionsOf = (roles) => Object.fromEntries(Object.entries(roles ?? {}).map(([id, role]) => [id, sorted(role.permissions)]));
const grantsOf = (grants) => sorted((grants ?? []).map((g) => JSON.stringify([g.role, g.on, g.condition?.expression ?? null])));

// Keys sorted at every depth: the digest does not depend on how the manifest is written.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function accessDigest(manifest) {
  const part = {
    install: manifest.install ?? 0,
    apis: sorted(manifest.apis ?? []),
    roles: permissionsOf(manifest.roles),
    predefined: Object.fromEntries(Object.entries(manifest.predefined ?? {}).map(([role, list]) => [role, sorted(list)])),
    router: grantsOf(manifest.router),
    features: Object.fromEntries(Object.entries(manifest.features ?? {}).map(([name, f]) => [name, {
      apis: sorted(f.apis ?? []), roles: permissionsOf(f.roles), router: grantsOf(f.router),
    }])),
  };
  return createHash('sha256').update(canonical(part)).digest('hex');
}
