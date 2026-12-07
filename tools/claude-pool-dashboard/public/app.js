const $ = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
const token = query.get('token');
const requestedTheme = ['dark', 'light'].includes(query.get('theme')) ? query.get('theme') : null;
const prefersDark = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  document.documentElement.dataset.theme = requestedTheme ?? (prefersDark.matches ? 'dark' : 'light');
}
applyTheme();
prefersDark.addEventListener('change', applyTheme);
// The embed contract supplies a session via query; keep it in memory, not in storage or history.
if (location.search) history.replaceState(null, '', location.pathname + (requestedTheme ? `?theme=${requestedTheme}` : ''));

const statuses = { normal: '正常', limited: '限流中', banned: '封禁', unknown: '未知' };
const filterLabels = { all: '全部状态', normal: statuses.normal, limited: statuses.limited, banned: statuses.banned, today: '今日封禁', unknown: statuses.unknown };
let selectedStatus = 'normal';
const quotaNames = { fiveHour: '5 小时', sevenDay: '7 天总量', fable: 'Fable 7 天' };
const errors = {
  LOGIN_REQUIRED: '请从 Sub2API 侧边栏重新打开看板；如果登录已过期，请重新登录。',
  ADMIN_REQUIRED: '此看板仅允许 Sub2API 管理员访问。',
  AUTH_UNAVAILABLE: '暂时无法验证 Sub2API 登录状态，请稍后重试。',
  POOL_UNAVAILABLE: '上游号池暂不可用，请稍后重试。',
  UPSTREAM_KEY_INVALID: '上游接入密钥无效，请联系管理员。',
  UPSTREAM_KEY_MISSING: '此站点尚未配置上游接入密钥，请联系管理员。',
  UPSTREAM_KEY_UNREADABLE: '暂时无法读取上游接入密钥，请联系管理员。',
  UPSTREAM_KEY_CHANGED: '上游密钥正在轮换，请稍后重试。',
  UPSTREAM_RATE_LIMITED: '上游请求受限，稍后将自动重试。',
};
const number = new Intl.NumberFormat('zh-CN');
const percent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const time = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
let data = null;
let busy = false;
let authFailed = false;
let page = 1;
let timer;
let loaded = false;
let lastWarning = '';

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function resetLabel(iso, now) {
  if (!iso) return '—';
  const ms = Date.parse(iso) - now;
  if (ms <= 0) return '已到重置时间';
  const minutes = Math.ceil(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  return days ? `${days} 天 ${hours} 小时后重置` : hours ? `${hours} 小时 ${minutes % 60} 分后重置` : `${minutes} 分钟后重置`;
}
function renderRow(row, now) {
  const tr = el('tr');
  const account = el('td');
  account.append(el('span', `账号 ${row.id}`, 'account-name'), el('small', '邮箱已隐藏'));
  const subscription = el('td', row.plan ?? '—');
  subscription.append(el('small', row.type === 'oauth' ? 'OAuth' : row.type ?? '—'));
  const status = el('td');
  status.append(el('span', statuses[row.status], `pill ${row.status}`));
  const schedule = el('td');
  if (row.schedulable == null) schedule.textContent = '—';
  else {
    const indicator = el('span', null, 'schedule');
    const toggle = el('span', null, `toggle${row.schedulable ? ' on' : ''}`);
    toggle.setAttribute('aria-hidden', 'true');
    indicator.title = '调度状态（只读）';
    indicator.append(toggle, el('span', row.schedulable ? '可用' : '不可用'));
    schedule.append(indicator);
  }
  const quotas = el('td');
  for (const [key, name] of Object.entries(quotaNames)) {
    const quota = row.quotas[key];
    if (!quota || row.status === 'banned') continue;
    const line = el('div', null, 'quota');
    const bar = el('progress', null, quota.percent >= 100 ? 'full' : quota.percent >= 80 ? 'warn' : '');
    bar.max = 100;
    bar.value = Math.min(quota.percent, 100);
    bar.setAttribute('aria-label', `${name}用量 ${percent.format(quota.percent)}%`);
    const reset = el('span', resetLabel(quota.resetAt, now), 'quota-time');
    if (quota.resetAt) reset.title = time.format(new Date(quota.resetAt));
    line.append(el('span', name), el('span', `${percent.format(quota.percent)}%`, 'quota-percent'), bar, reset);
    quotas.append(line);
  }
  if (!quotas.childElementCount) quotas.textContent = '—';
  tr.append(account, subscription, status, schedule, quotas, el('td', row.createdAt ? day.format(new Date(row.createdAt)) : '—', 'timestamp'));
  return tr;
}

function renderTable() {
  const keyword = $('query').value.trim().toLowerCase();
  const size = Number($('size').value);
  const filtered = data?.accounts.filter(row => (selectedStatus === 'all' || (selectedStatus === 'today' ? row.bannedToday : row.status === selectedStatus)) &&
    (!keyword || `${row.id} ${row.plan ?? ''} ${row.type ?? ''}`.toLowerCase().includes(keyword))) ?? [];
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  page = Math.min(page, pages);
  $('prev').disabled = page === 1;
  $('next').disabled = page >= pages;
  $('page').textContent = `${page} / ${pages}`;
  $('matches').textContent = data ? `共 ${number.format(filtered.length)} 条` : '—';
  const now = Date.now();
  const rows = filtered.slice((page - 1) * size, page * size).map(row => renderRow(row, now));
  if (!rows.length) {
    const row = el('tr');
    const message = el('td', !loaded ? '正在加载号池…' : !data ? '暂无可显示的数据' : '没有符合条件的账号', 'empty');
    message.colSpan = 6;
    row.append(message);
    rows.push(row);
  }
  $('rows').replaceChildren(...rows);
}

function render() {
  const rows = data?.accounts;
  const today = data?.todayBanned;
  const count = predicate => number.format(rows.filter(predicate).length);
  $('total').textContent = rows ? number.format(rows.length) : '—';
  $('normal').textContent = rows ? count(row => row.status === 'normal') : '—';
  $('limited').textContent = rows ? count(row => row.status === 'limited') : '—';
  $('schedulable').textContent = rows ? `${count(row => row.schedulable)} 个可调度` : '可调度账号';
  $('ban-rate').textContent = today != null && rows?.length && today <= rows.length ? `${percent.format(today / rows.length * 100)}%` : '—';
  $('ban-count').textContent = today != null ? `今日新增封禁 ${number.format(today)} / 账号总数 ${number.format(rows.length)}` : '今日新增封禁 / 当前账号总数';
  const ss = $('service-status');
  ss.hidden = !data?.serviceStatus || Boolean(lastWarning);
  ss.textContent = data?.serviceStatus === 'busy' ? '号池繁忙' : '服务可用';
  ss.className = `pill ${data?.serviceStatus === 'busy' ? 'limited' : 'normal'}`;
  $('demo').hidden = !data?.demo;
  const sync = data?.accountsAt ?? data?.fetchedAt;
  $('sync').textContent = sync ? `${data.accountsAt ? '最近同步' : '最近拉取'} ${time.format(new Date(sync))}` : loaded ? '未同步' : '等待同步';
  $('sync-indicator').className = `dot ${lastWarning ? 'stale' : sync ? 'fresh' : ''}`;
  const notice = $('notice');
  notice.hidden = !lastWarning;
  const message = lastWarning ? (errors[lastWarning] ?? '暂时无法加载号池，请稍后重试。') + (data ? ' 当前显示上次成功同步的数据。' : '') : '';
  if (notice.textContent !== message) notice.textContent = message;
  renderTable();
}

async function refresh() {
  if (busy) return;
  clearTimeout(timer);
  busy = true;
  $('refresh').disabled = true;
  $('refresh').setAttribute('aria-busy', 'true');
  try {
    const res = await fetch('./api/pool', { headers: token ? { Authorization: `Bearer ${token}` } : {}, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(16_000) });
    if (res.status === 401 || res.status === 403) {
      authFailed = true;
      data = null;
    }
    const result = await res.json();
    if (res.ok) {
      authFailed = false;
      data = result;
      lastWarning = result.warning;
    } else {
      lastWarning = result.error;
      if (lastWarning?.startsWith('UPSTREAM_KEY_')) data = null;
    }
  } catch {
    lastWarning = 'NETWORK_ERROR';
  } finally {
    busy = false;
    loaded = true;
    $('refresh').disabled = false;
    $('refresh').setAttribute('aria-busy', 'false');
    render();
    if (!authFailed && !document.hidden) timer = setTimeout(refresh, 15_000);
  }
}
const trigger = $('status-trigger');
const menu = $('status-menu');
const options = Object.entries(filterLabels).map(([value, label]) => {
  const option = el('button', null, 'status-option');
  option.type = 'button';
  option.tabIndex = -1;
  option.setAttribute('role', 'menuitemradio');
  option.setAttribute('aria-checked', String(value === selectedStatus));
  const dot = el('span', null, `status-marker ${value}`);
  const check = el('span', '✓', 'status-check');
  dot.setAttribute('aria-hidden', 'true');
  check.setAttribute('aria-hidden', 'true');
  option.append(dot, el('span', label), check);
  option.addEventListener('click', () => {
    selectedStatus = value;
    for (const item of options) item.setAttribute('aria-checked', String(item === option));
    $('status-marker').className = `status-marker ${value}`;
    $('status-value').textContent = label;
    closeStatusMenu(true);
    page = 1;
    renderTable();
  });
  menu.append(option);
  return option;
});
function closeStatusMenu(returnFocus = false) {
  menu.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  if (returnFocus) trigger.focus();
}
function openStatusMenu(fromEnd = false) {
  menu.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  (fromEnd ? options.at(-1) : menu.querySelector('[aria-checked="true"]')).focus();
}
trigger.addEventListener('click', () => menu.hidden ? openStatusMenu() : closeStatusMenu());
trigger.addEventListener('keydown', event => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  openStatusMenu(event.key === 'ArrowUp');
});
menu.addEventListener('keydown', event => {
  const current = options.indexOf(document.activeElement);
  switch (event.key) {
    case 'ArrowDown': options[(current + 1) % options.length].focus(); break;
    case 'ArrowUp': options[(current + options.length - 1) % options.length].focus(); break;
    case 'Home': options[0].focus(); break;
    case 'End': options.at(-1).focus(); break;
    case 'Escape': closeStatusMenu(true); break;
    case 'Tab': closeStatusMenu(true); return; // Tab continues from the trigger.
    default: return;
  }
  event.preventDefault();
});
document.addEventListener('pointerdown', event => {
  if (!menu.hidden && !$('status-filter').contains(event.target)) closeStatusMenu();
});
$('status-filter').addEventListener('focusout', event => {
  if (!menu.hidden && event.relatedTarget && !$('status-filter').contains(event.relatedTarget)) closeStatusMenu();
});
$('refresh').addEventListener('click', refresh);
for (const id of ['query', 'size']) $(id).addEventListener('input', () => { page = 1; renderTable(); });
$('prev').addEventListener('click', () => { page--; renderTable(); });
$('next').addEventListener('click', () => { page++; renderTable(); });
document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (!document.hidden && !authFailed) refresh();
});
refresh();
