import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDashboard, normalizeAccounts } from './server.mjs';

const auth = 'http://internal.example/api/v1/auth/me';
const live = { SUB2API_PUBLIC_ORIGIN: 'https://console.example', SUB2API_INTERNAL_ORIGIN: 'http://internal.example', ZAYU_API_KEY: 'fake-upstream-key' };
const accounts = {
  accountsAt: '2026-12-07T12:00:00Z', banStats: { todayBanned: 1 },
  accounts: [{ id: 42, status: 'banned', plan: 'Claude Ultra', name: 'secret-account-name', emailPreview: 'private email', prefix: 'private prefix', bannedToday: true, type: 'oauth', quotas: { sevenDay: { percent: 12.5, resetAt: '2026-12-14T12:00:00Z' } } }],
};
const headers = { Authorization: 'Bearer user-session' };

async function start(t, options) {
  const server = createDashboard(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/claude-pool/`;
}

test('normalize documented fields without leaking account identifiers beyond the numeric ID', () => {
  const result = normalizeAccounts(accounts);
  assert.equal(result.todayBanned, 1);
  assert.deepEqual(result.accounts[0], { id: '42', status: 'banned', plan: 'Claude Ultra', type: 'oauth', schedulable: false, bannedToday: true, createdAt: null, quotas: accounts.accounts[0].quotas });
  assert.equal(normalizeAccounts({ accounts: [{ id: 1, status: 'normal' }] }).todayBanned, null);
  assert.throws(() => normalizeAccounts({ accounts: [{ id: 'secret-token' }] }), /invalid account id/);
  assert.throws(() => normalizeAccounts({}), /invalid accounts payload/);
});

test('demo serves assets and labeled data without contacting an upstream', async t => {
  const base = await start(t, { env: { DASHBOARD_DEMO: '1' }, fetchImpl: () => assert.fail('unexpected outbound request') });
  const html = await fetch(base);
  assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await html.text(), /Claude 号池与溯源/);
  const r = await fetch(`${base}api/pool`);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const data = await r.json();
  assert.equal(data.demo, true);
  assert.equal(data.accounts.length, 804);
});

test('live data requires a valid Sub2API session and defaults to admin-only', async t => {
  let authenticated = 0;
  const base = await start(t, { env: live, fetchImpl: async (url, init) => {
    assert.equal(url, auth);
    assert.equal(init.headers.Authorization, headers.Authorization);
    authenticated++;
    if (authenticated === 1) return new Response(null, { status: 401 });
    return Response.json({ code: 0, data: { id: 2, role: 'user' } });
  } });
  assert.equal((await fetch(`${base}api/pool?token=ignored`)).status, 401);
  assert.equal((await fetch(`${base}api/pool`, { headers })).status, 401);
  assert.equal((await fetch(`${base}api/pool`, { headers })).status, 403);
  assert.equal(authenticated, 2);
});

test('live mode caches upstream requests, preserves last successful data on outage, and uses the right token per host', async t => {
  let current = 10;
  let upstreamCalls = 0;
  let failing = true;
  const base = await start(t, { env: { ...live, DASHBOARD_ACCESS: 'user' }, now: () => current, fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url === auth) {
      assert.equal(init.headers.Authorization, headers.Authorization);
      return Response.json({ code: 0, data: { id: 2, role: 'user' } });
    }
    assert.match(url, /^https:\/\/mycc\.zakuzaku\.cc\/v1\/(accounts|service)$/);
    assert.equal(init.headers.Authorization, 'Bearer fake-upstream-key');
    upstreamCalls++;
    if (failing) return Response.json({ error: { code: 'POOL_UNAVAILABLE' } }, { status: 503 });
    return Response.json({ data: url.endsWith('/accounts') ? accounts : { status: 'available' } });
  } });
  const get = () => fetch(`${base}api/pool`, { headers });
  const unavailable = await get();
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'POOL_UNAVAILABLE' });
  assert.match(unavailable.headers.get('content-security-policy'), /frame-ancestors https:\/\/console\.example$/);
  assert.equal(upstreamCalls, 2);
  current += 15_000;
  failing = false;
  const success = await Promise.all([get(), get()]);
  for (const response of success) {
    const data = await response.json();
    assert.equal(data.demo, false);
    assert.equal(data.serviceStatus, 'available');
    assert.equal(data.todayBanned, 1);
    assert.equal(data.stale, false);
  }
  assert.equal(upstreamCalls, 4);
  current += 15_000;
  failing = true;
  const old = await (await get()).json();
  assert.equal(old.stale, true);
  assert.equal(old.warning, 'POOL_UNAVAILABLE');
  assert.equal(old.accounts.length, 1);
});

test('a missing or rotated secret cannot serve data cached with a different key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-pool-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = join(dir, 'api-key');
  let requestKeys = [];
  const base = await start(t, { env: { ...live, ZAYU_API_KEY: '', ZAYU_API_KEY_FILE: key }, fetchImpl: async (url, init) => {
    if (url === auth) return Response.json({ code: 0, data: { id: 2, role: 'admin' } });
    requestKeys.push(init.headers.Authorization);
    if (init.headers.Authorization === 'Bearer sample-second') return new Response(null, { status: 503 });
    return Response.json({ data: url.endsWith('/accounts') ? accounts : { status: 'available' } });
  } });
  const get = () => fetch(`${base}api/pool`, { headers });
  assert.deepEqual(await (await get()).json(), { error: 'UPSTREAM_KEY_MISSING' });
  assert.equal(requestKeys.length, 0);
  await writeFile(key, 'sample-first\n');
  assert.equal((await get()).status, 200);
  await writeFile(`${key}.new`, 'sample-second\n');
  await rename(`${key}.new`, key);
  assert.deepEqual(await (await get()).json(), { error: 'POOL_UNAVAILABLE' });
  assert.deepEqual(requestKeys, ['Bearer sample-first', 'Bearer sample-first', 'Bearer sample-second', 'Bearer sample-second']);
  await rm(key);
  assert.deepEqual(await (await get()).json(), { error: 'UPSTREAM_KEY_MISSING' });
});
