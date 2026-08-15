/**
 * Dashboard 前端入口（vanilla JS, ESM）。
 *
 * 数据流：
 *   1) 启动时 fetch /dashboard/i18n/zh-CN/all 一次拉全字典
 *   2) applyI18n() 渲染所有 [data-i18n] 标签
 *   3) 切 tab 时按需 reload 对应数据
 *   4) 自动 refresh（每 10s）：仅刷新当前激活的 tab；切换 tab 时取消 pending refresh
 *   5) 拉数据失败累计：connectionState 转 disconnected → 显示持续 banner 直到恢复
 *
 * 错误处理：
 *   - 单次失败：顶部 banner 短暂提示（5s 自动消失）
 *   - 连续失败（disconnected）：顶部 banner 持续显示「连接已断开」
 *   - fetch 失败不阻塞后续重试（持续探测直到 connected）
 *
 * 与 src/dashboard/{filter,refresh-loop}.ts 的关系：
 *   - 这两个模块是服务端单测入口（无 DOM 依赖）
 *   - app.js 在浏览器端内联实现同样的算法（filterDevices / uniqueProtocols /
 *     createRefreshLoop 的连接状态机），保持前端无构建。
 *   - 单测覆盖核心算法，浏览器内的实现在 e2e/烟测中验证。
 */

const NS_LIST = ['devices', 'deployments', 'audit'];
const TAB_LOADERS = {
  overview: loadOverview,
  devices: loadDevices,
  deployments: loadDeployments,
  audit: loadAudit,
};

let i18nDict = {};
let apiBase = '/dashboard/api';
let refreshTimer = null;
let currentTab = 'overview';
let connectionState = 'connected'; // 'connected' | 'disconnected'
let failureCount = 0;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/** 应用 i18n：扫描 [data-i18n="ns.path.to.key"] 节点，从字典取文本。 */
function applyI18n() {
  $$('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    const text = lookup(i18nDict, key);
    if (text) el.textContent = text;
  });
}

function lookup(obj, dotted) {
  if (!obj || !dotted) return null;
  return dotted.split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : null), obj);
}

/** 加载 BASE locale 字典。 */
async function loadI18n() {
  const locale = $('#locale-select').value || 'zh-CN';
  try {
    const resp = await fetch(`/dashboard/i18n/${locale}/all`);
    if (!resp.ok) {
      showBanner(`i18n 加载失败：${resp.status}`, 'error');
      return;
    }
    i18nDict = await resp.json();
    applyI18n();
  } catch (e) {
    showBanner(`i18n 加载失败：${e.message}`, 'error');
  }
}

/** Tab 切换。 */
function setupTabs() {
  $$('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      currentTab = tab;
      $$('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
      const loader = TAB_LOADERS[tab];
      if (loader) loader();
    });
  });
}

function setupLocale() {
  $('#locale-select').addEventListener('change', () => {
    loadI18n().then(() => {
      // 语言切换后重渲当前 tab
      const active = $$('.tab').find((b) => b.classList.contains('active'));
      if (active) {
        const loader = TAB_LOADERS[active.dataset.tab];
        if (loader) loader();
      }
    });
  });
}

/**
 * 显示顶部 banner。
 * kind='error' 短暂提示（5s 自动消失）；kind='disconnected' 持续显示直到下次成功。
 */
function showBanner(msg, kind = 'error') {
  const el = $('#banner');
  el.textContent = msg;
  el.classList.remove('hidden', 'error', 'disconnected');
  el.classList.add(kind);
  if (kind === 'disconnected') {
    // 持续显示：不清除 hidden
  } else {
    // 短暂提示：5s 后自动消失（前提是 disconnected 状态未触发）
    setTimeout(() => {
      if (connectionState === 'connected') el.classList.add('hidden');
    }, 5000);
  }
}

function hideBanner() {
  const el = $('#banner');
  el.classList.add('hidden');
}

function setCell(row, text, cls) {
  const td = document.createElement('td');
  td.textContent = text == null ? '—' : String(text);
  if (cls) td.classList.add(cls);
  row.appendChild(td);
  return td;
}

function renderRows(tbody, rows, columns) {
  tbody.innerHTML = '';
  if (!rows || rows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = columns.length;
    td.className = 'empty';
    td.textContent = '— 暂无数据 —';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const col of columns) {
      const value = typeof col.render === 'function' ? col.render(row) : lookup(row, col.key);
      setCell(tr, value ?? '—', col.cls?.(row));
    }
    tbody.appendChild(tr);
  }
}

function fmtTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ts);
  }
}

function shortenHash(h) {
  if (!h) return '—';
  if (h.length <= 14) return h;
  return `${h.slice(0, 8)}…${h.slice(-4)}`;
}

/** 拉数据失败的统一处理：累计失败次数 → 切换 banner。 */
function markFetchFailure(errMsg) {
  failureCount += 1;
  if (connectionState === 'connected') {
    connectionState = 'disconnected';
    showBanner(`连接已断开：${errMsg}（持续重试中…）`, 'disconnected');
  }
}

function markFetchSuccess() {
  failureCount = 0;
  if (connectionState !== 'connected') {
    connectionState = 'connected';
    hideBanner();
  }
}

async function apiGet(path) {
  const url = `${apiBase}${path}`;
  let resp;
  try {
    resp = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch (e) {
    markFetchFailure(e.message || String(e));
    throw e;
  }
  if (!resp.ok) {
    markFetchFailure(`${resp.status} ${resp.statusText}`);
    throw new Error(`${resp.status} ${resp.statusText}`);
  }
  markFetchSuccess();
  return resp.json();
}

/** 按 status / protocol 过滤设备列表（与 src/dashboard/filter.ts 算法一致）。 */
function filterDevicesLocal(devices, filter) {
  return devices.filter((d) => {
    if (filter.status && filter.status !== '' && d.status !== filter.status) return false;
    if (filter.protocol && filter.protocol !== '' && d.protocol !== filter.protocol) return false;
    return true;
  });
}

/** 从设备列表提取已出现的协议集合（按字典序）。 */
function uniqueProtocolsLocal(devices) {
  const set = new Set();
  for (const d of devices) {
    if (d.protocol) set.add(d.protocol);
  }
  return Array.from(set).sort();
}

/** 把协议枚举值翻译成中文显示名。 */
function protocolLabel(p) {
  const map = {
    'hl7v2-mllp': 'HL7 v2 MLLP',
    'astm-e1394': 'ASTM E1394',
    'dicom-dimse': 'DICOM DIMSE',
    mqtt: 'MQTT',
    'modbus-tcp': 'Modbus TCP',
  };
  return map[p] || p;
}

/** 重新填充协议筛选下拉的选项（基于当前全量设备）。 */
function refreshProtocolFilter(devices) {
  const sel = $('#device-protocol-filter');
  if (!sel) return;
  const current = sel.value;
  const protocols = uniqueProtocolsLocal(devices);
  // 清空（保留「全部」option）
  sel.innerHTML = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = '全部';
  sel.appendChild(allOpt);
  for (const p of protocols) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = protocolLabel(p);
    sel.appendChild(opt);
  }
  // 恢复当前选择（如果仍存在）；否则回退到全部
  if (current && protocols.includes(current)) {
    sel.value = current;
  } else {
    sel.value = '';
  }
}

// ─── 概览 ───────────────────────────────────────────────────────────
async function loadOverview() {
  try {
    const { devices } = await apiGet('/devices');
    const counts = { starting: 0, online: 0, degraded: 0, offline: 0 };
    for (const d of devices) {
      if (counts[d.status] !== undefined) counts[d.status] += 1;
    }
    $('#stat-total').textContent = devices.length;
    $('#stat-starting').textContent = counts.starting;
    $('#stat-online').textContent = counts.online;
    $('#stat-degraded').textContent = counts.degraded;
    $('#stat-offline').textContent = counts.offline;

    const { events } = await apiGet('/audit?limit=10');
    const recent = (events || []).slice(0, 10);
    const tbody = $('#recent-deployments tbody');
    renderRows(tbody, recent, [
      { key: 'ts', render: (r) => fmtTime(r.ts) },
      { key: 'asset_id' },
      {
        key: 'action',
        render: (r) => lookup(i18nDict, `deployments.action_label.${r.action}`) || r.action,
      },
      {
        key: 'status',
        cls: (r) => `status-${r.status}`,
        render: (r) => lookup(i18nDict, `deployments.status_label.${r.status}`) || r.status,
      },
      { key: 'snapshot_hash', render: (r) => shortenHash(r.snapshot_hash) },
    ]);
  } catch (e) {
    showBanner(`概览加载失败：${e.message}`, 'error');
  }
}

// ─── 设备 ───────────────────────────────────────────────────────────
async function loadDevices() {
  try {
    const { devices } = await apiGet('/devices');
    // 重填协议筛选下拉（数据源变化时）
    refreshProtocolFilter(devices);
    const statusFilter = $('#device-status-filter')?.value || '';
    const protocolFilter = $('#device-protocol-filter')?.value || '';
    const filtered = filterDevicesLocal(devices, { status: statusFilter, protocol: protocolFilter });
    const tbody = $('#devices-table tbody');
    renderRows(tbody, filtered, [
      { key: 'asset_id' },
      { key: 'model', render: () => '—' },
      { key: 'protocol', render: (r) => (r.protocol ? protocolLabel(r.protocol) : '—') },
      {
        key: 'status',
        cls: (r) => `status-${r.status}`,
        render: (r) => lookup(i18nDict, `devices.status_label.${r.status}`) || r.status,
      },
      { key: 'last_heartbeat_at', render: (r) => fmtTime(r.last_heartbeat_at) },
      { key: 'last_data_at', render: (r) => fmtTime(r.last_data_at) },
    ]);
  } catch (e) {
    showBanner(`设备列表加载失败：${e.message}`, 'error');
  }
}

// ─── 部署 ───────────────────────────────────────────────────────────
async function loadDeployments() {
  try {
    const { events } = await apiGet('/audit?limit=200');
    const tbody = $('#deployments-table tbody');
    renderRows(tbody, events || [], [
      { key: 'ts', render: (r) => fmtTime(r.ts) },
      { key: 'asset_id' },
      {
        key: 'action',
        render: (r) => lookup(i18nDict, `deployments.action_label.${r.action}`) || r.action,
      },
      {
        key: 'status',
        cls: (r) => `status-${r.status}`,
        render: (r) => lookup(i18nDict, `deployments.status_label.${r.status}`) || r.status,
      },
      { key: 'snapshot_hash', render: (r) => shortenHash(r.snapshot_hash) },
      { key: 'error', render: (r) => r.extra?.error || '—' },
    ]);
  } catch (e) {
    showBanner(`部署记录加载失败：${e.message}`, 'error');
  }
}

// ─── 审计（待确认） ──────────────────────────────────────────────────
async function loadAudit() {
  try {
    const { events } = await apiGet('/confirm');
    const tbody = $('#pending-table tbody');
    renderRows(tbody, events || [], [
      { key: 'id', render: (r) => shortenHash(r.id) },
      {
        key: 'op_type',
        render: (r) => lookup(i18nDict, `audit.op_label.${r.op_type}`) || r.op_type,
      },
      { key: 'asset_id' },
      { key: 'requested_by' },
      { key: 'requested_at', render: (r) => fmtTime(r.requested_at) },
      { key: 'cancel_reason' },
    ]);
  } catch (e) {
    showBanner(`待确认列表加载失败：${e.message}`, 'error');
  }
}

/** 自动 refresh：每 10s 重拉当前 tab 的数据。 */
function setupRefresh() {
  refreshTimer = setInterval(async () => {
    const active = $$('.tab').find((b) => b.classList.contains('active'));
    const tab = active ? active.dataset.tab : currentTab;
    const loader = TAB_LOADERS[tab];
    if (loader) {
      try {
        await loader();
      } catch {
        // 错误已在 apiGet 内标记，不重复处理
      }
    }
  }, 10_000);
}

function setupDeviceFilter() {
  $('#device-status-filter')?.addEventListener('change', loadDevices);
  $('#device-protocol-filter')?.addEventListener('change', loadDevices);
  $('#device-refresh')?.addEventListener('click', loadDevices);
}

async function main() {
  await loadI18n();
  setupTabs();
  setupLocale();
  setupDeviceFilter();
  setupRefresh();
  // 默认加载概览
  await loadOverview();
}

main();