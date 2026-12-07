import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = '/claude-pool';
const upstream = 'https://mycc.zakuzaku.cc/v1';
const ttl = 15_000;
const quotaKeys = ['fiveHour', 'sevenDay', 'fable'];
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
].map(([route, [file, type]]) => [root + route, [readFileSync(new URL(`./public/${file}`, import.meta.url)), type]]));

function httpURL(value, name) {
  if (!value) throw new Error(`请设置 ${name}`);
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${name} 必须是 HTTP(S) origin，不能含路径或凭据`);
  }
  return url.origin;
}

const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const label = value => typeof value === 'string' && /^[a-zA-Z0-9 _./()+-]{1,60}$/.test(value) && !/^(?:zp_|sk[-_])/i.test(value) ? value : null;

export function normalizeAccounts(data) {
  if (!Array.isArray(data?.accounts)) throw new Error('invalid accounts payload');
  if (data.accounts.some(row => !/^\d{1,20}$/.test(typeof row?.id === 'number' && !Number.isSafeInteger(row.id) ? '' : String(row?.id)))) {
    throw new Error('invalid account id');
  }
  const accounts = data.accounts.map(row => {
    const status = ['normal', 'limited', 'banned'].includes(row.status) ? row.status : 'unknown';
    const quotas = {};
    for (const key of quotaKeys) {
      const item = row.quotas?.[key];
      if (Number.isFinite(item?.percent) && item.percent >= 0) {
        quotas[key] = { percent: item.percent, resetAt: date(item.resetAt) };
      }
    }
    return {
      id: String(row.id), status, plan: label(row.plan), type: label(row.type),
      schedulable: typeof row.schedulable === 'boolean' ? row.schedulable : status === 'unknown' ? null : status === 'normal',
      bannedToday: typeof row.bannedToday === 'boolean' ? row.bannedToday : null,
      createdAt: date(row.createdAt), quotas,
    };
  });
  const todayBanned = count(data.banStats?.todayBanned) ?? (accounts.length > 0 && accounts.every(row => row.bannedToday !== null)
    ? accounts.filter(row => row.bannedToday).length : null);
  return { accounts, todayBanned, accountsAt: date(data.accountsAt) };
}

const failure = (status, code) => Object.assign(new Error(code), { status, code });

function demoData(now) {
  const iso = ms => new Date(ms).toISOString();
  return {
    accountsAt: iso(now - now % ttl),
    banStats: { todayBanned: 454 },
    accounts: Array.from({ length: 804 }, (_, i) => ({
      id: 12281 + i, plan: 'Claude Ultra', type: 'oauth', status: i < 100 ? 'normal' : i < 166 ? 'limited' : 'banned',
      bannedToday: i >= 166 && i < 620, createdAt: iso(now - 2 * 3600_000 - i * 180_000),
      quotas: i >= 166 ? null : {
        ...(i % 4 === 3 ? { fiveHour: { percent: 20 + i % 70, resetAt: iso(now + 2 * 3600_000) } } : {}),
        sevenDay: { percent: i >= 100 ? 100 : (125 + i * 7 % 441) / 10, resetAt: iso(now + 601_200_000) },
        fable: { percent: (35 + i * 13 % 263) / 10, resetAt: iso(now + 601_200_000) },
      },
    })),
  };
}

export function createDashboard({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const demo = env.DASHBOARD_DEMO === '1';
  const mode = env.DASHBOARD_ACCESS || 'admin';
  if (!['user', 'admin'].includes(mode)) throw new Error('DASHBOARD_ACCESS 仅支持 user 或 admin');
  const publicOrigin = demo ? null : httpURL(env.SUB2API_PUBLIC_ORIGIN, 'SUB2API_PUBLIC_ORIGIN');
  const authURL = demo ? null : httpURL(env.SUB2API_INTERNAL_ORIGIN || publicOrigin, 'SUB2API_INTERNAL_ORIGIN') + '/api/v1/auth/me';
  const envKey = env.ZAYU_API_KEY?.trim();
  const keyFile = env.ZAYU_API_KEY_FILE;
  if (envKey && keyFile) throw new Error('不能同时设置 ZAYU_API_KEY 和 ZAYU_API_KEY_FILE');
  if (!demo && !envKey && !keyFile) throw new Error('请在服务端设置 ZAYU_API_KEY_FILE 或 ZAYU_API_KEY');
  let cache;

  function getKey() {
    if (demo) return null;
    try {
      const key = (keyFile ? readFileSync(keyFile, 'utf8').trim() : envKey) || '';
      if (!key) throw failure(503, 'UPSTREAM_KEY_MISSING');
      if (!/^[A-Za-z0-9._~-]{1,4096}$/.test(key)) throw failure(503, 'UPSTREAM_KEY_INVALID');
      return key;
    } catch (err) {
      cache = null;
      if (err.code === 'ENOENT') throw failure(503, 'UPSTREAM_KEY_MISSING');
      if (err.status) throw err;
      throw failure(503, 'UPSTREAM_KEY_UNREADABLE');
    }
  }

  async function jsonGet(url, token) {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(7000), redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw failure(response.status, 'HTTP_ERROR');
    }
    return response.json();
  }

  async function authorize(req) {
    if (demo) return;
    const token = /^Bearer ([A-Za-z0-9._~-]{1,4096})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw failure(401, 'LOGIN_REQUIRED');
    try {
      const result = await jsonGet(authURL, token);
      if (result?.code !== 0 || !Number.isSafeInteger(result.data?.id) || !['admin', 'user'].includes(result.data?.role)) {
        throw failure(503, 'AUTH_UNAVAILABLE');
      }
      if (mode === 'admin' && result.data.role !== 'admin') throw failure(403, 'ADMIN_REQUIRED');
    } catch (err) {
      if (err.status === 401) throw failure(401, 'LOGIN_REQUIRED');
      if (err.code === 'ADMIN_REQUIRED') throw err;
      throw failure(503, 'AUTH_UNAVAILABLE');
    }
  }

  async function update(state) {
    try {
      const [result, service] = demo ? [{ data: demoData(now()) }, { data: { status: 'available' } }] : await Promise.all([
        jsonGet(`${upstream}/accounts`, state.key), jsonGet(`${upstream}/service`, state.key).catch(() => null),
      ]);
      const serviceStatus = service?.data?.status;
      state.snapshot = { ...normalizeAccounts(result?.data), serviceStatus: ['available', 'busy'].includes(serviceStatus) ? serviceStatus : null, fetchedAt: new Date(now()).toISOString(), demo };
      state.warning = null;
    } catch (err) {
      state.warning = err.status === 429 ? 'UPSTREAM_RATE_LIMITED' : err.status === 401 ? 'UPSTREAM_KEY_INVALID' : 'POOL_UNAVAILABLE';
      if (state.warning === 'UPSTREAM_KEY_INVALID') state.snapshot = null;
    } finally {
      state.nextAttempt = now() + (state.warning === 'UPSTREAM_RATE_LIMITED' ? 60_000 : ttl);
    }
  }

  return createServer(async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${publicOrigin || "'none'"}`);
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const path = (req.url || '').split('?', 1)[0];
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return json(405, { error: 'METHOD_NOT_ALLOWED' });
    }
    if (path === root) {
      const query = (req.url || '').slice(root.length);
      res.writeHead(308, { Location: root + '/' + query });
      return res.end();
    }
    if (assets.has(path)) {
      const [body, type] = assets.get(path);
      res.writeHead(200, { 'Content-Type': type });
      return res.end(body);
    }
    if (path !== `${root}/api/pool`) return json(404, { error: 'NOT_FOUND' });
    try {
      await authorize(req);
      const key = getKey();
      if (!cache || cache.key !== key) cache = { key, nextAttempt: 0 };
      const state = cache;
      if (!state.inflight && now() >= state.nextAttempt) state.inflight = update(state).finally(() => { state.inflight = null; });
      await state.inflight;
      if (key !== getKey()) return json(503, { error: 'UPSTREAM_KEY_CHANGED' });
      if (!state.snapshot) return json(503, { error: state.warning ?? 'POOL_UNAVAILABLE' });
      return json(200, { ...state.snapshot, stale: Boolean(state.warning), warning: state.warning });
    } catch (err) {
      return json(err.status ?? 500, { error: err.code ?? 'INTERNAL_ERROR' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.DASHBOARD_HOST || '127.0.0.1';
  const port = Number(process.env.DASHBOARD_PORT || 8788);
  if (process.env.DASHBOARD_DEMO === '1' && host !== '127.0.0.1' && host !== '::1') throw new Error('演示模式只能绑定到本机回环地址');
  createDashboard().listen(port, host, () => console.log(`Claude 号池看板：http://${host}:${port}${root}/`));
}
