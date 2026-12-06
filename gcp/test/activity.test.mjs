import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityOf, eventOfRequest, lastActivityAt } from '../src/activity.mjs';
import { createLogs } from '../src/logs.mjs';
import { clientIp } from '../../lambda/src/lib/http.mjs';

const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const BOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const request = (path, { method = 'GET', userAgent = BROWSER, remoteIp = '203.0.113.7' } = {}) => ({
  method, url: `https://demo.example.com${path}`, path, userAgent, remoteIp,
});
// A list as the waker's cache holds it (lambda/src/lib/list-cache.mjs).
const listOf = (name, action, ips) => ({ name, action, has: (ip) => ips.includes(ip) });
const LISTS = [listOf('scanners', 'ignore', ['198.51.100.4'])];

test('a scanner path with a browser\'s user agent is no activity', () => {
  assert.equal(activityOf([request('/.env')], { lists: [], rules: [] }), 0);
});

test('a bot\'s user agent on the home page is no activity', () => {
  assert.equal(activityOf([request('/', { userAgent: BOT })], { lists: [], rules: [] }), 0);
});

test('a HEAD is no activity', () => {
  assert.equal(activityOf([request('/', { method: 'HEAD' })], { lists: [], rules: [] }), 0);
});

test('an address of a list the waker ignores is no activity', () => {
  assert.equal(activityOf([request('/', { remoteIp: '198.51.100.4' })], { lists: LISTS, rules: [] }), 0);
});

// M2: the regional load balancer logs the address with its port. Read through logs.mjs, it is the address the list holds.
test('a listed address with a port in the log is ignored', async () => {
  const logged = (remoteIp) => ({ httpRequest: { requestMethod: 'GET', requestUrl: 'https://demo.example.com/', userAgent: BROWSER, remoteIp } });
  const google = { request: async () => ({ entries: [logged('198.51.100.4:56212'), logged('[2001:db8::4]:443')] }) };
  const log = { info() {}, warn() {}, error() {} };
  const requests = await createLogs({ google, view: 'v', log }).requests({ backendService: 'app', from: 0, to: 1, limit: 1000 });
  const lists = [listOf('scanners', 'ignore', ['198.51.100.4', '2001:db8::4'])];
  assert.equal(activityOf(requests, { lists, rules: [] }), 0);
});

test('one browser\'s GET of the home page is activity', () => {
  assert.equal(activityOf([request('/')], { lists: LISTS, rules: [] }), 1);
});

test('the requests left are counted, each', () => {
  const requests = [
    request('/.env'), request('/wp-login.php'), request('/', { userAgent: BOT }), request('/', { method: 'HEAD' }),
    request('/', { remoteIp: '198.51.100.4' }), request('/shop'), request('/shop/cart', { method: 'POST' }),
  ];
  assert.equal(activityOf(requests, { lists: LISTS, rules: [] }), 2);
  assert.equal(activityOf([], { lists: LISTS, rules: [] }), 0);
});

// The status's last request (actions.mjs): of those the waker would not ignore, as they alone keep the workload awake.
test('lastActivityAt: when the last request that is activity came, whatever their order; null when none is, or none is dated', () => {
  const at = (minute) => Date.UTC(2026, 10, 7, 10, minute);
  const requests = [
    { ...request('/shop'), at: at(4) }, { ...request('/'), at: at(2) }, { ...request('/.env'), at: at(9) }, { ...request('/', { userAgent: BOT }), at: at(8) },
    { ...request('/', { remoteIp: '198.51.100.4' }), at: at(7) }, { ...request('/cart'), at: null },
  ];
  assert.equal(lastActivityAt(requests, { lists: LISTS, rules: [] }), at(4));
  assert.equal(lastActivityAt(requests, { lists: [], rules: [] }), at(7));
  assert.equal(lastActivityAt([{ ...request('/.env'), at: at(9) }], { lists: LISTS, rules: [] }), null);
  assert.equal(lastActivityAt([request('/'), { ...request('/'), at: null }], { lists: LISTS, rules: [] }), null);
  assert.equal(lastActivityAt([], { lists: LISTS, rules: [] }), null);
});

// A deferred source is browser mode for it: its visitor's browser wakes the workload through the page's probe.
test('an address of a list the waker defers is activity: the waker does not ignore it', () => {
  assert.equal(activityOf([request('/', { remoteIp: '198.51.100.4' })], { lists: [listOf('vpn', 'defer', ['198.51.100.4'])], rules: [] }), 1);
});

test('a no-wake rule\'s request is no activity (G5 passes the workload\'s)', () => {
  const rules = [{ name: 'health', matches: (event) => event.path === '/healthz' }];
  assert.equal(activityOf([request('/healthz'), request('/')], { lists: [], rules }), 1);
});

test('the event is the waker\'s: the method, the path, the user agent, and the logged address as the client\'s', () => {
  const event = eventOfRequest(request('/shop', { remoteIp: '198.51.100.4' }));
  assert.equal(event.httpMethod, 'GET');
  assert.equal(event.path, '/shop');
  assert.equal(event.headers['user-agent'], BROWSER);
  assert.equal(clientIp(event), '198.51.100.4');
  const bare = eventOfRequest({ method: 'GET', url: 'https://demo.example.com/', path: '/' });
  assert.equal(clientIp(bare), '');
  assert.equal(bare.headers['user-agent'], undefined);
});
