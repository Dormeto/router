import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMonitoring, CALLS } from '../src/monitoring.mjs';

const point = (n) => ({ interval: { startTime: 's', endTime: 'e' }, value: { int64Value: String(n) } });

test('requests: the backend service\'s request_count over the interval, through any URL map, summed', async () => {
  const calls = [];
  const google = { request: async (method, url) => { calls.push({ method, url }); return { timeSeries: [{ points: [point(3), point(4)] }, { points: [point(5)] }] }; } };
  const monitoring = createMonitoring({ google, project: 'p' });
  const { count } = await monitoring.requests({ backendService: 'dmtr-x-app', from: Date.UTC(2026, 9, 30, 10, 0, 0), to: Date.UTC(2026, 9, 30, 10, 5, 0) });
  assert.equal(count, 12);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, 'https://monitoring.googleapis.com/v3/projects/p/timeSeries');
  assert.equal(url.searchParams.get('filter'),
    'metric.type = "loadbalancing.googleapis.com/https/request_count" AND resource.labels.backend_target_name = "dmtr-x-app"');
  assert.equal(url.searchParams.get('interval.startTime'), '2026-10-30T10:00:00.000Z');
  assert.equal(url.searchParams.get('interval.endTime'), '2026-10-30T10:05:00.000Z');
});

test('requests: pages, and counts nothing when no series', async () => {
  const pages = [{ timeSeries: [{ points: [point(1)] }], nextPageToken: 'n' }, { timeSeries: [{ points: [point(2)] }] }];
  const urls = [];
  const google = { request: async (m, url) => { urls.push(url); return pages.shift(); } };
  assert.equal((await createMonitoring({ google, project: 'p' }).requests({ backendService: 'b', from: 0, to: 1000 })).count, 3);
  assert.equal(new URL(urls[1]).searchParams.get('pageToken'), 'n');
  assert.deepEqual(await createMonitoring({ google: { request: async () => ({}) }, project: 'p' }).requests({ backendService: 'b', from: 0, to: 1000 }), { count: 0, lastAt: null });
});

// The status's last request (actions.mjs), as AWS reads CloudWatch's (lambda/src/lib/metrics.mjs): the end of the last point with a request.
test('requests: lastAt is the end of the last point that counts a request, across series and pages; a point of 0 or without a time is none', async () => {
  const dated = (n, endTime) => ({ interval: { startTime: endTime, endTime }, value: { int64Value: String(n) } });
  const at = (minute) => `2026-10-30T10:0${minute}:00Z`;
  const pages = [
    { timeSeries: [{ points: [dated(0, at(4)), dated(2, at(2)), dated(1, at(1))] }], nextPageToken: 'n' },
    { timeSeries: [{ points: [dated(4, at(3)), dated(0, at(5))] }, { points: [{ value: { doubleValue: 1 } }] }] },
  ];
  const monitoring = createMonitoring({ google: { request: async () => pages.shift() }, project: 'p' });
  assert.deepEqual(await monitoring.requests({ backendService: 'b', from: 0, to: 1000 }), { count: 8, lastAt: Date.UTC(2026, 9, 30, 10, 3) });
  const undated = createMonitoring({ google: { request: async () => ({ timeSeries: [{ points: [point(3)] }] }) }, project: 'p' });
  assert.deepEqual(await undated.requests({ backendService: 'b', from: 0, to: 1000 }), { count: 3, lastAt: null });
});

// Review focus 1 (the plan): a filter that matches nothing reads 0 and naps a busy workload. These are M5's, read back with real
// traffic (the design's section 7): `backend_target_name` is the plain name on both kinds.
const GLOBAL_FILTER = 'metric.type = "loadbalancing.googleapis.com/https/request_count" AND resource.labels.backend_target_name = "app"';
// Both internal kinds count in `https/internal/request_count` (resource `internal_http_lb_rule`), the regional one in its region, the
// cross-region one without: its service is global, and its points' region is not the service's (M3).
const FILTERS = [
  ['no lb, a global workload', undefined, GLOBAL_FILTER],
  ['global', { kind: 'global' }, GLOBAL_FILTER],
  ['classic', { kind: 'classic' }, GLOBAL_FILTER],
  ['regional', { kind: 'regional', region: 'europe-west1' }, 'metric.type = "loadbalancing.googleapis.com/https/external/regional/request_count" AND resource.labels.backend_target_name = "app" AND resource.labels.region = "europe-west1"'],
  ['internal', { kind: 'internal', region: 'europe-west1' }, 'metric.type = "loadbalancing.googleapis.com/https/internal/request_count" AND resource.labels.backend_target_name = "app" AND resource.labels.region = "europe-west1"'],
  ['cross-region-internal', { kind: 'cross-region-internal' }, 'metric.type = "loadbalancing.googleapis.com/https/internal/request_count" AND resource.labels.backend_target_name = "app"'],
];
for (const [name, lb, filter] of FILTERS) {
  test(`requests: the exact filter of ${name} (M5)`, async () => {
    const urls = [];
    const google = { request: async (m, url) => { urls.push(url); return { timeSeries: [{ points: [point(2)] }] }; } };
    assert.equal((await createMonitoring({ google, project: 'p' }).requests({ backendService: 'app', lb, from: 0, to: 1000 })).count, 2);
    assert.equal(new URL(urls[0]).searchParams.get('filter'), filter);
  });
}

test('requests: a regional load balancer with no region throws, nothing read: a filter without it would read 0 and nap a busy workload', async () => {
  const google = { request: async () => assert.fail('nothing to read') };
  await assert.rejects(createMonitoring({ google, project: 'p' }).requests({ backendService: 'app', lb: { kind: 'regional' }, from: 0, to: 1000 }), /a regional load balancer with no region/);
  await assert.rejects(createMonitoring({ google, project: 'p' }).requests({ backendService: 'app', lb: { kind: 'internal' }, from: 0, to: 1000 }), /an internal load balancer with no region/);
});

test('CALLS', () => {
  assert.deepEqual(CALLS, { requests: ['monitoring.timeSeries.list'] });
});
