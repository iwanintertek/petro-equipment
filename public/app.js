import {
  computeEquipmentStatus,
  computeCalibrationProgress,
  computeNextCalibrationDate,
  detectAnomalies,
  isIsoDate,
  FREQUENCY_OPTIONS,
  CONDITION_OPTIONS
} from './statusEngine.mjs';
import { generateQrSvg, generateCode39Svg } from './qrCode.mjs';
import {
  esc,
  conditionClass,
  statusPillHtml,
  validityBarHtml,
  createTagEditor,
  tagsByPopularity,
  redirectIfUnauthorized
} from './ui-shared.js';

// Phones opening an old sticker link (/?code=...) go straight to the mobile view.
(() => {
  const code = new URLSearchParams(location.search).get('code');
  if (code && window.matchMedia('(max-width: 760px)').matches) {
    location.replace(`/m?code=${encodeURIComponent(code)}`);
  }
})();

const state = {
  meta: {},
  equipment: [],
  history: [],
  serverInfo: { port: 3456, lanAddresses: [] },
  todayDate: '2026-11-26',
  refDate: '2026-12-31',
  activeTab: 'dashboard',
  filters: {
    search: '',
    status: 'all',
    condition: 'all',
    tag: 'all',
    costcode: 'all',
    position: 'all',
    vendor: 'all',
    freq: 'all'
  },
  sort: {
    key: 'computedStatus',
    dir: 'asc'
  },
  page: 1,
  pageSize: 25,
  plannerMode: 'calendar',
  plannerOnlyActionable: true,
  plannerVendor: '',
  calMonth: null,
  calSelectedDay: null,
  tagModalId: null,
  reportStatus: 'all',
  reportCostcode: 'all',
  labelBatchCostcode: 'all',
  singleLabelId: null,
  cameraStream: null,
  cameraInterval: null
};

const STATUS_ORDER = {
  outdate: 1,
  due: 2,
  repair: 3,
  broken: 4,
  not_ok: 5,
  new: 6,
  unscheduled: 7,
  valid: 8,
  daily: 9,
  lifetime: 10,
  not_calibratable: 11,
  inactive: 12
};

const ACTIONABLE_CODES = ['outdate', 'due', 'new', 'unscheduled', 'not_ok'];

const CONDITION_HINTS = {
  Baik: 'Alat berfungsi normal',
  Rusak: 'Tidak bisa dipakai',
  'Progress Perbaikan': 'Sedang diperbaiki / servis'
};

let formTagEditor = null;
let modalTagEditor = null;

const COSTCODE_LABELS = {
  '106': '106 — PVT',
  '107': '107 — PETCHEM',
  '108': '108 — Geoscience',
  '110': '110 — OCM'
};

function toast(msg, isError = false) {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' toast-error' : ''}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  if (redirectIfUnauthorized(res)) throw new Error('Sesi berakhir, silakan login kembali.');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function uploadFile(category, file) {
  const url = `/api/upload?category=${encodeURIComponent(category)}&filename=${encodeURIComponent(file.name)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file
  });
  if (redirectIfUnauthorized(res)) throw new Error('Sesi berakhir, silakan login kembali.');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Gagal mengunggah file.');
  return data;
}

function getScanUrlForEquipment(eq) {
  const code = eq.scanCode || eq.internalNo || eq.id;
  const isLocal = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  const host = isLocal && state.serverInfo.lanAddresses[0]
    ? `${location.protocol}//${state.serverInfo.lanAddresses[0]}:${state.serverInfo.port || location.port}`
    : location.origin;
  return `${host}/m?code=${encodeURIComponent(code)}`;
}

function enrichEquipment() {
  return state.equipment.map((item) => ({
    ...item,
    statusObj: computeEquipmentStatus(item, state.refDate, state.todayDate),
    progressObj: computeCalibrationProgress(item, state.todayDate)
  }));
}

/** Clickable condition pill that opens the quick status menu. */
function conditionSwitchHtml(eq) {
  const c = (eq.condition || 'Baik').trim();
  return `
    <button type="button" class="cond-pill cond-switch ${conditionClass(c)}" data-action="cond-menu" data-id="${esc(eq.id)}" title="Ubah status kondisi alat">
      <span class="cond-dot"></span>${esc(c)}
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
    </button>`;
}

const ICONS = {
  qr: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3M21 14v.01M14 21h7v-4"/></svg>',
  edit: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  trash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
  tag: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>',
  excel: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>',
  cert: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 11v6"/><path d="m9.5 14.5 2.5 2.5 2.5-2.5"/></svg>',
  pm: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L3 17.8V21h3.2l6.3-6.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/></svg>'
};

const UNASSIGNED_VENDOR = 'Vendor Belum Ditentukan';
const vendorOf = (eq) => (eq.pilihanVendor || eq.vendor || '').trim() || UNASSIGNED_VENDOR;

function vendorExcelUrl(vendor = '') {
  const params = new URLSearchParams({
    scope: state.plannerOnlyActionable ? 'actionable' : 'all',
    today: state.todayDate,
    ref: state.refDate
  });
  if (vendor) params.set('vendor', vendor);
  return `/api/export/vendor-plan.xlsx?${params.toString()}`;
}

function thumbHtml(eq) {
  if (eq.photoUrl) {
    return `<img src="${esc(eq.photoUrl)}" alt="${esc(eq.itemName)}" class="equip-thumb" />`;
  }
  return `
    <div class="equip-thumb-placeholder" title="Belum ada foto">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
        <rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>
      </svg>
    </div>
  `;
}

function tagsHtml(tags, interactive = true, addForId = null) {
  const list = Array.isArray(tags) ? tags : [];
  if (list.length === 0 && !addForId) return '';
  return `<div class="tag-list">
    ${list.map(t => interactive
      ? `<button type="button" class="tag-chip ${state.filters.tag === t ? 'active' : ''}" data-tag-click="${esc(t)}">#${esc(t)}</button>`
      : `<span class="tag-chip">#${esc(t)}</span>`
    ).join('')}
    ${addForId ? `<button type="button" class="tag-add-btn" data-action="tags" data-id="${esc(addForId)}" title="Tambah / kelola tag analisis">${ICONS.tag}${list.length ? 'Tag' : 'Tag Analisis'}</button>` : ''}
  </div>`;
}

function matchesStatusFilter(item, filterVal) {
  const code = item.statusObj.code;
  if (filterVal === 'all') return true;
  if (filterVal === 'needs_action') return code === 'outdate' || code === 'due' || code === 'new' || code === 'unscheduled';
  if (filterVal === 'unscheduled') return code === 'unscheduled' || code === 'new';
  return code === filterVal;
}

function populateFilterOptions() {
  const costcodes = new Set();
  const positions = new Set();
  const vendors = new Set();
  const freqs = new Set(FREQUENCY_OPTIONS);
  const conditions = new Set(CONDITION_OPTIONS);
  const tagCounts = new Map();

  for (const eq of state.equipment) {
    if (eq.costcode) costcodes.add(eq.costcode);
    if (eq.position) positions.add(eq.position);
    if (eq.pilihanVendor) vendors.add(eq.pilihanVendor);
    if (eq.vendor) vendors.add(eq.vendor);
    if (eq.frekuensiKalibrasi) freqs.add(eq.frekuensiKalibrasi);
    if (eq.condition) conditions.add(eq.condition);
    for (const t of eq.tags || []) {
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
  }

  const fillSelect = (id, allLabel, values, labelFn, keepOrder = false) => {
    const sel = document.getElementById(id);
    const current = sel.value;
    const arr = Array.from(values);
    if (!keepOrder) arr.sort((a, b) => a.localeCompare(b));
    sel.innerHTML = `<option value="all">${allLabel}</option>` +
      arr.map((v) => `<option value="${esc(v)}">${esc(labelFn ? labelFn(v) : v)}</option>`).join('');
    if (arr.includes(current)) sel.value = current;
  };

  fillSelect('filterTag', 'Semua Tag Analisis', new Set(tagCounts.keys()), (v) => `#${v} (${tagCounts.get(v)})`);
  fillSelect('filterCondition', 'Semua Kondisi', conditions, null, true);
  fillSelect('filterCostcode', 'Semua Costcode', costcodes, (v) => COSTCODE_LABELS[v] || v);
  fillSelect('filterPosition', 'Semua Posisi / Lab', positions);
  fillSelect('filterVendor', 'Semua Vendor', vendors);
  fillSelect('filterFreq', 'Semua Masa Berlaku', freqs, null, true);
  fillSelect('reportFilterCostcode', 'Semua Costcode', costcodes, (v) => COSTCODE_LABELS[v] || v);
  fillSelect('labelBatchCostcode', 'Pilih Batch (20 alat teratas)', costcodes, (v) => `Stiker Costcode ${COSTCODE_LABELS[v] || v}`);

  document.getElementById('positionOptions').innerHTML = Array.from(positions).sort().map(v => `<option value="${esc(v)}">`).join('');
  document.getElementById('costcodeOptions').innerHTML = Array.from(costcodes).sort().map(v => `<option value="${esc(v)}">`).join('');
  document.getElementById('vendorOptions').innerHTML = Array.from(vendors).sort().map(v => `<option value="${esc(v)}">`).join('');
}

function updateNavBadges(enriched, anomalies) {
  const actionable = enriched.filter(e => e.statusObj.code === 'outdate' || e.statusObj.code === 'due').length;
  document.getElementById('badgeTotalEq').textContent = enriched.length;
  document.getElementById('badgeDueEq').textContent = actionable;
  document.getElementById('badgeAnomalies').textContent = anomalies.length;
}

/* ---------------- DASHBOARD ---------------- */
function renderDashboard(enriched) {
  const counts = {
    total: enriched.length,
    outdate: 0,
    due: 0,
    valid: 0,
    lifetimeDaily: 0,
    other: 0
  };

  for (const e of enriched) {
    const c = e.statusObj.code;
    if (c === 'outdate') counts.outdate++;
    else if (c === 'due') counts.due++;
    else if (c === 'valid' || c === 'not_ok') counts.valid++;
    else if (c === 'lifetime' || c === 'daily') counts.lifetimeDaily++;
    else counts.other++;
  }

  const kpiCards = [
    { label: 'Total Instrumen', value: counts.total, foot: `${Object.keys(COSTCODE_LABELS).length} Costcode aktif`, cls: '', filter: 'all' },
    { label: 'Outdate (Terlambat)', value: counts.outdate, foot: `${((counts.outdate / (counts.total || 1)) * 100).toFixed(1)}% dari total alat`, cls: 'kpi-danger', filter: 'outdate' },
    { label: 'Jatuh Tempo s/d Cutoff', value: counts.due, foot: `Hingga ${state.refDate}`, cls: 'kpi-warning', filter: 'due' },
    { label: 'Terkalibrasi / Valid', value: counts.valid, foot: 'Sertifikat berlaku', cls: 'kpi-success', filter: 'valid' },
    { label: 'Lifetime & Daily', value: counts.lifetimeDaily, foot: `+ ${counts.other} rusak/baru/non-aktif`, cls: 'kpi-info', filter: 'lifetime' }
  ];

  const kpiGrid = document.getElementById('kpiGrid');
  kpiGrid.innerHTML = kpiCards.map(k => `
    <button class="kpi-card ${k.cls}" data-kpi-filter="${k.filter}">
      <div class="kpi-label">${esc(k.label)}</div>
      <div class="kpi-value">${k.value}</div>
      <div class="kpi-foot">${esc(k.foot)}</div>
    </button>
  `).join('');

  kpiGrid.querySelectorAll('.kpi-card').forEach(btn => {
    btn.addEventListener('click', () => jumpToEquipmentWithFilter({ status: btn.dataset.kpiFilter }));
  });

  // 1. Donut Chart
  const segments = [
    { label: 'Terkalibrasi / Valid', value: counts.valid, color: '#1E9566', filter: 'valid' },
    { label: 'Needs Calibrate (Outdate)', value: counts.outdate, color: '#CC4141', filter: 'outdate' },
    { label: 'Needs Calibrate (Due)', value: counts.due, color: '#E6AF2E', filter: 'due' },
    { label: 'Lifetime & Daily Check', value: counts.lifetimeDaily, color: '#282F44', filter: 'lifetime' },
    { label: 'Rusak / Perbaikan / Lainnya', value: counts.other, color: '#A9AEBC', filter: 'broken' }
  ];

  const total = counts.total || 1;
  const r = 64;
  const cx = 84;
  const cy = 84;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const circles = segments.filter(s => s.value > 0).map(s => {
    const dash = (s.value / total) * circ;
    const svgSeg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="${s.color}" stroke-width="22" stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" />`;
    offset += dash;
    return svgSeg;
  }).join('');

  document.getElementById('chartStatusDonut').innerHTML = `
    <div class="donut-wrap">
      <svg width="168" height="168" viewBox="0 0 168 168" aria-label="Status Kalibrasi">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="#F0F0F2" stroke-width="22" />
        ${circles}
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" font-size="24" font-weight="800" fill="#282F44">${counts.total}</text>
        <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="11" fill="#7A8196">Instrumen</text>
      </svg>
      <div class="donut-legend">
        ${segments.map(s => `
          <div class="legend-item" data-legend-filter="${s.filter}">
            <div class="legend-left">
              <span class="legend-dot" style="background:${s.color}"></span>
              <span>${esc(s.label)}</span>
            </div>
            <div class="legend-val">${s.value} <span class="card-sub">(${((s.value / total) * 100).toFixed(0)}%)</span></div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  document.querySelectorAll('[data-legend-filter]').forEach(el => {
    el.addEventListener('click', () => jumpToEquipmentWithFilter({ status: el.dataset.legendFilter }));
  });

  // 2. Costcode Stacked Bars
  const ccMap = new Map();
  for (const e of enriched) {
    const cc = e.costcode || 'Lainnya';
    if (!ccMap.has(cc)) ccMap.set(cc, { valid: 0, due: 0, outdate: 0, other: 0, total: 0 });
    const bucket = ccMap.get(cc);
    bucket.total++;
    const c = e.statusObj.code;
    if (c === 'valid' || c === 'not_ok') bucket.valid++;
    else if (c === 'due') bucket.due++;
    else if (c === 'outdate') bucket.outdate++;
    else bucket.other++;
  }

  document.getElementById('chartCostcode').innerHTML = `
    <div class="bar-list">
      ${Array.from(ccMap.entries()).sort((a, b) => b[1].total - a[1].total).map(([cc, b]) => `
        <div class="bar-row" data-cc-filter="${esc(cc)}">
          <div class="bar-row-top">
            <span class="bar-row-label">${esc(COSTCODE_LABELS[cc] || `Costcode ${cc}`)}</span>
            <span class="bar-row-meta">${b.total} alat · <strong style="color:var(--danger)">${b.outdate} outdate</strong> · ${b.valid} valid</span>
          </div>
          <div class="bar-track">
            <div class="bar-seg-valid" style="width:${(b.valid / b.total) * 100}%"></div>
            <div class="bar-seg-due" style="width:${(b.due / b.total) * 100}%"></div>
            <div class="bar-seg-outdate" style="width:${(b.outdate / b.total) * 100}%"></div>
            <div class="bar-seg-other" style="width:${(b.other / b.total) * 100}%"></div>
          </div>
        </div>
      `).join('')}
    </div>
  `;

  document.querySelectorAll('[data-cc-filter]').forEach(el => {
    el.addEventListener('click', () => jumpToEquipmentWithFilter({ costcode: el.dataset.ccFilter }));
  });

  // 3. Monthly Timeline
  renderMonthlyChart(enriched);

  // 4. Vendor Queue
  const vendorQueue = new Map();
  for (const e of enriched) {
    if (e.statusObj.code !== 'outdate' && e.statusObj.code !== 'due') continue;
    const v = e.pilihanVendor || e.vendor || 'Belum Ditentukan';
    if (!vendorQueue.has(v)) vendorQueue.set(v, { outdate: 0, due: 0, total: 0 });
    const vb = vendorQueue.get(v);
    vb.total++;
    if (e.statusObj.code === 'outdate') vb.outdate++;
    else vb.due++;
  }

  const sortedVendors = Array.from(vendorQueue.entries()).sort((a, b) => b[1].total - a[1].total);
  const maxV = sortedVendors[0]?.[1].total || 1;

  document.getElementById('chartVendors').innerHTML = sortedVendors.length === 0
    ? '<p class="card-sub">Tidak ada instrumen yang menunggu kalibrasi.</p>'
    : `<div class="bar-list">
        ${sortedVendors.slice(0, 8).map(([v, b]) => `
          <div class="bar-row" data-vendor-jump="${esc(v)}">
            <div class="bar-row-top">
              <span class="bar-row-label">${esc(v)}</span>
              <span class="bar-row-meta">${b.total} alat (${b.outdate} outdate${b.due ? `, ${b.due} due` : ''})</span>
            </div>
            <div class="bar-track">
              <div class="bar-seg-outdate" style="width:${(b.outdate / maxV) * 100}%"></div>
              <div class="bar-seg-due" style="width:${(b.due / maxV) * 100}%"></div>
            </div>
          </div>
        `).join('')}
      </div>`;

  document.querySelectorAll('[data-vendor-jump]').forEach(el => {
    el.addEventListener('click', () => jumpToEquipmentWithFilter({ vendor: el.dataset.vendorJump, status: 'needs_action' }));
  });

  // 5. Urgent / Expiring list with live validity bar
  const urgentItems = enriched
    .filter(e => e.statusObj.code === 'outdate' || e.statusObj.code === 'due' || (e.progressObj.applicable && e.progressObj.percent <= 25))
    .sort((a, b) => (a.statusObj.daysLeft ?? 999) - (b.statusObj.daysLeft ?? 999))
    .slice(0, 10);

  document.getElementById('urgentOutdateList').innerHTML = urgentItems.length === 0
    ? '<p class="card-sub">Semua instrumen sudah up-to-date.</p>'
    : urgentItems.map(e => `
      <div class="urgent-item">
        <div class="urgent-item-main" style="flex:1">
          <div class="urgent-item-title">${esc(e.itemName)} ${e.brand ? `· ${esc(e.brand)}` : ''}</div>
          <div class="urgent-item-sub">${esc(e.internalNo || e.serialNo || e.id)} · ${esc(e.position || '-')} · Plan: ${esc(e.plannedCalibrationDate || '-')}</div>
          ${validityBarHtml(e.progressObj)}
        </div>
        <div class="row-actions">
          <button class="btn btn-secondary btn-xs" data-action="calibrate" data-id="${esc(e.id)}">Kalibrasi</button>
          <button class="btn btn-ghost btn-xs" data-action="detail" data-id="${esc(e.id)}">Detail</button>
        </div>
      </div>
    `).join('');
}

function renderMonthlyChart(enriched) {
  const monthBuckets = new Map();
  let backlogOutdate = 0;
  const todayYm = state.todayDate.slice(0, 7);

  for (const e of enriched) {
    const p = e.plannedCalibrationDate;
    if (!isIsoDate(p)) continue;
    const ym = p.slice(0, 7);
    if (ym < todayYm) backlogOutdate++;
    else monthBuckets.set(ym, (monthBuckets.get(ym) || 0) + 1);
  }

  const sortedMonths = Array.from(monthBuckets.entries()).sort((a, b) => a[0].localeCompare(b[0])).slice(0, 14);
  const bars = [
    { label: 'Backlog < ' + todayYm, count: backlogOutdate, color: '#CC4141' },
    ...sortedMonths.map(([ym, cnt]) => ({
      label: ym,
      count: cnt,
      color: ym <= state.refDate.slice(0, 7) ? '#E6AF2E' : '#282F44'
    }))
  ];

  const maxCount = Math.max(...bars.map(b => b.count), 1);
  const chartW = Math.max(bars.length * 64, 620);
  const chartH = 210;
  const padBottom = 38;
  const padTop = 26;
  const usableH = chartH - padBottom - padTop;

  const svgBars = bars.map((b, i) => {
    const bw = 38;
    const x = 24 + i * 60;
    const bh = Math.round((b.count / maxCount) * usableH);
    const y = padTop + (usableH - bh);
    return `
      <g>
        <rect x="${x}" y="${y}" width="${bw}" height="${Math.max(bh, 2)}" rx="6" fill="${b.color}"></rect>
        <text x="${x + bw / 2}" y="${y - 6}" text-anchor="middle" font-size="11" font-weight="700" fill="#282F44">${b.count}</text>
        <text x="${x + bw / 2}" y="${chartH - 14}" text-anchor="middle" font-size="10" fill="#7A8196">${esc(i === 0 ? 'Outdate' : b.label)}</text>
      </g>
    `;
  }).join('');

  document.getElementById('chartMonthlyTimeline').innerHTML = `
    <div style="overflow-x:auto">
      <svg width="${chartW}" height="${chartH}" viewBox="0 0 ${chartW} ${chartH}" role="img" aria-label="Jadwal Kalibrasi Bulanan">
        <line x1="16" y1="${padTop + usableH}" x2="${chartW - 16}" y2="${padTop + usableH}" stroke="rgba(40,47,68,0.15)" stroke-width="1" />
        ${svgBars}
      </svg>
    </div>
    <div style="display:flex;gap:16px;font-size:0.78rem;color:var(--ink-muted);margin-top:6px;">
      <span><strong style="color:#CC4141">&#9632;</strong> Backlog Terlambat</span>
      <span><strong style="color:#E6AF2E">&#9632;</strong> Jatuh Tempo s/d Cutoff (${esc(state.refDate)})</span>
      <span><strong style="color:#282F44">&#9632;</strong> Terjadwal Setelah Cutoff</span>
    </div>
  `;
}

/* ---------------- EQUIPMENT TABLE ---------------- */
function getFilteredSortedEquipment(enriched) {
  const q = state.filters.search.trim().toLowerCase();
  const filtered = enriched.filter((item) => {
    if (!matchesStatusFilter(item, state.filters.status)) return false;
    if (state.filters.condition !== 'all' && (item.condition || 'Baik') !== state.filters.condition) return false;
    if (state.filters.tag !== 'all' && !(item.tags || []).includes(state.filters.tag)) return false;
    if (state.filters.costcode !== 'all' && item.costcode !== state.filters.costcode) return false;
    if (state.filters.position !== 'all' && item.position !== state.filters.position) return false;
    if (state.filters.vendor !== 'all') {
      const vMatch = item.pilihanVendor === state.filters.vendor || item.vendor === state.filters.vendor;
      if (!vMatch) return false;
    }
    if (state.filters.freq !== 'all' && item.frekuensiKalibrasi !== state.filters.freq) return false;

    if (q) {
      const hay = [
        item.id,
        item.scanCode,
        item.itemName,
        item.brand,
        item.serialNo,
        item.internalNo,
        item.analisis,
        item.range,
        item.position,
        item.costcode,
        item.condition,
        ...(item.tags || []),
        item.vendor,
        item.pilihanVendor,
        item.noCertificate
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const { key, dir } = state.sort;
  const mult = dir === 'asc' ? 1 : -1;

  filtered.sort((a, b) => {
    if (key === 'computedStatus') {
      const oa = STATUS_ORDER[a.statusObj.code] ?? 99;
      const ob = STATUS_ORDER[b.statusObj.code] ?? 99;
      if (oa !== ob) return (oa - ob) * mult;
      return String(a.plannedCalibrationDate || '9999').localeCompare(String(b.plannedCalibrationDate || '9999')) * mult;
    }
    const va = String(a[key] || '');
    const vb = String(b[key] || '');
    return va.localeCompare(vb, undefined, { numeric: true }) * mult;
  });

  return filtered;
}

function renderEquipmentTable(enriched) {
  const list = getFilteredSortedEquipment(enriched);
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
  if (state.page > totalPages) state.page = totalPages;

  const start = (state.page - 1) * state.pageSize;
  const paged = list.slice(start, start + state.pageSize);

  document.getElementById('tableResultSummary').textContent =
    total === 0
      ? 'Tidak ada instrumen yang cocok dengan filter.'
      : `Menampilkan ${start + 1}–${Math.min(start + paged.length, total)} dari ${total} instrumen`;

  const tbody = document.getElementById('equipmentTbody');
  if (paged.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:32px;color:var(--ink-muted)">Tidak ada data ditemukan. Coba ubah kata kunci atau reset filter.</td></tr>`;
  } else {
    tbody.innerHTML = paged.map((eq) => {
      const pmCount = (eq.pmFiles || []).length;
      return `
      <tr>
        <td class="col-thumb">${thumbHtml(eq)}</td>
        <td>
          <div class="cell-title mono">${esc(eq.internalNo || eq.id)}</div>
          <div class="cell-sub mono">Scan: ${esc(eq.scanCode || eq.id)}</div>
          <div class="cell-sub mono" style="white-space:pre-line">${esc(eq.serialNo || '')}</div>
        </td>
        <td>
          <div class="cell-title">${esc(eq.itemName)}</div>
          <div class="cell-sub">${esc(eq.brand || '-')} · ${esc(eq.analisis || '-')} ${eq.range ? `(${esc(eq.range)})` : ''}</div>
          ${tagsHtml(eq.tags, true, eq.id)}
        </td>
        <td>
          ${conditionSwitchHtml(eq)}
          <div class="cell-title" style="margin-top:6px">${esc(eq.position || '-')}</div>
          <div class="cell-sub">CC ${esc(eq.costcode || '-')} · ${esc(eq.frekuensiKalibrasi || '-')}</div>
        </td>
        <td>
          <div class="cell-sub">Last: <strong style="color:var(--ink)">${esc(eq.lastCalibrationDate || '-')}</strong></div>
          <div class="cell-sub">Plan: <strong style="color:var(--ink)">${esc(eq.plannedCalibrationDate || '-')}</strong></div>
          ${validityBarHtml(eq.progressObj)}
        </td>
        <td>
          <div class="cell-title">${esc(eq.pilihanVendor || eq.vendor || '-')}</div>
          <div class="cell-cert" title="${esc(eq.noCertificate)}">${esc(eq.noCertificate || 'Belum ada no sertifikat')}</div>
          <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:3px;">
            ${eq.certificateFileUrl ? `<a href="${esc(eq.certificateFileUrl)}" target="_blank" rel="noopener" class="file-link-pill">Sertifikat</a>` : ''}
            ${pmCount > 0 ? `<button type="button" class="file-link-pill" style="cursor:pointer" data-action="detail" data-id="${esc(eq.id)}">PM (${pmCount})</button>` : ''}
          </div>
        </td>
        <td>
          ${statusPillHtml(eq.statusObj)}
        </td>
        <td class="col-actions">
          <div class="row-actions-stack">
            <button class="btn btn-secondary btn-xs" data-action="detail" data-id="${esc(eq.id)}">Detail</button>
            <button class="btn btn-primary btn-xs" data-action="calibrate" data-id="${esc(eq.id)}">Kalibrasi</button>
            ${eq.certificateFileUrl
              ? `<a class="btn btn-secondary btn-xs" href="${esc(eq.certificateFileUrl)}" target="_blank" rel="noopener" title="Buka / download sertifikat${eq.noCertificate ? `: ${esc(eq.noCertificate)}` : ''}">${ICONS.cert}Sertifikat</a>`
              : `<button type="button" class="btn btn-secondary btn-xs" disabled title="Belum ada file sertifikat — upload lewat Kalibrasi atau Edit">${ICONS.cert}Sertifikat</button>`}
            <button class="btn btn-secondary btn-xs" data-action="pm" data-id="${esc(eq.id)}" title="Catat Preventive Maintenance baru">${ICONS.pm}+ PM</button>
            <div class="row-actions-icons">
              <button class="btn-icon-sm" data-action="qr" data-id="${esc(eq.id)}" title="Lihat QR / Barcode" aria-label="QR">${ICONS.qr}</button>
              <button class="btn-icon-sm" data-action="edit" data-id="${esc(eq.id)}" title="Edit data alat" aria-label="Edit">${ICONS.edit}</button>
              <button class="btn-icon-sm danger" data-action="delete" data-id="${esc(eq.id)}" title="Hapus alat" aria-label="Hapus">${ICONS.trash}</button>
            </div>
          </div>
        </td>
      </tr>
    `;
    }).join('');
  }

  // Pagination buttons
  const pageBtns = document.getElementById('pageButtons');
  if (totalPages <= 1) {
    pageBtns.innerHTML = '';
  } else {
    let html = `<button class="btn btn-secondary btn-xs" ${state.page <= 1 ? 'disabled' : ''} data-page="${state.page - 1}">&laquo;</button>`;
    for (let p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || Math.abs(p - state.page) <= 1) {
        html += `<button class="btn ${p === state.page ? 'btn-primary' : 'btn-secondary'} btn-xs" data-page="${p}">${p}</button>`;
      } else if (Math.abs(p - state.page) === 2) {
        html += `<span style="padding:0 4px">...</span>`;
      }
    }
    html += `<button class="btn btn-secondary btn-xs" ${state.page >= totalPages ? 'disabled' : ''} data-page="${state.page + 1}">&raquo;</button>`;
    pageBtns.innerHTML = html;
    pageBtns.querySelectorAll('button[data-page]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.page = Number(btn.dataset.page);
        renderAll();
      });
    });
  }
}

/* ---------------- SCANNER & QR LABELS ---------------- */
function renderScanCard(eq) {
  const statusObj = computeEquipmentStatus(eq, state.refDate, state.todayDate);
  const progressObj = computeCalibrationProgress(eq, state.todayDate);
  const scanUrl = getScanUrlForEquipment(eq);
  const code = eq.scanCode || eq.internalNo || eq.id;
  const pmCount = (eq.pmFiles || []).length;

  return `
    <div class="scan-card">
      <div class="scan-card-media">
        ${eq.photoUrl
          ? `<img src="${esc(eq.photoUrl)}" alt="${esc(eq.itemName)}" class="scan-photo" />`
          : `<div class="scan-photo" style="display:grid;place-items:center;color:var(--ink-muted);font-size:0.8rem">Belum ada foto</div>`}
        <div class="qr-sticker-qr">${generateQrSvg(scanUrl, 120)}</div>
        <div class="mono" style="font-size:0.75rem;font-weight:700">${esc(code)}</div>
      </div>

      <div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;">
          <div>
            <h3 style="margin:0;font-size:1.15rem">${esc(eq.itemName)} ${eq.brand ? `· ${esc(eq.brand)}` : ''}</h3>
            <div class="card-sub mono">ID: ${esc(eq.id)} · Internal: ${esc(eq.internalNo || '-')} · SN: ${esc(eq.serialNo || '-')}</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${conditionSwitchHtml(eq)}
            ${statusPillHtml(statusObj)}
          </div>
        </div>

        <div style="margin:12px 0;max-width:340px;">
          <div class="detail-label">Sisa Masa Berlaku Kalibrasi</div>
          ${validityBarHtml(progressObj)}
        </div>

        <div class="detail-grid" style="margin-bottom:12px;">
          <div class="detail-field"><div class="detail-label">Analisis &amp; Range</div><div class="detail-val">${esc(eq.analisis || '-')} · ${esc(eq.range || '-')}</div></div>
          <div class="detail-field"><div class="detail-label">Posisi &amp; Costcode</div><div class="detail-val">${esc(eq.position || '-')} (CC ${esc(eq.costcode || '-')})</div></div>
          <div class="detail-field"><div class="detail-label">Last / Planned Calibration</div><div class="detail-val">${esc(eq.lastCalibrationDate || '-')} &rarr; ${esc(eq.plannedCalibrationDate || '-')}</div></div>
          <div class="detail-field"><div class="detail-label">Vendor &amp; Sertifikat</div><div class="detail-val">${esc(eq.pilihanVendor || eq.vendor || '-')} · ${esc(eq.noCertificate || '-')}</div></div>
        </div>

        ${tagsHtml(eq.tags, true, eq.id)}

        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">
          <button class="btn btn-primary btn-sm" data-action="calibrate" data-id="${esc(eq.id)}">Catat Kalibrasi</button>
          <button class="btn btn-secondary btn-sm" data-action="detail" data-id="${esc(eq.id)}">Buka Detail &amp; File PM (${pmCount})</button>
          ${eq.certificateFileUrl ? `<a class="btn btn-secondary btn-sm" href="${esc(eq.certificateFileUrl)}" target="_blank" rel="noopener">Unduh Sertifikat</a>` : ''}
          <button class="btn btn-ghost btn-sm" data-action="edit" data-id="${esc(eq.id)}">Edit Alat</button>
        </div>
      </div>
    </div>
  `;
}

async function performCodeLookup(rawCode) {
  const code = String(rawCode || '').trim();
  const area = document.getElementById('scanResultArea');
  if (!code) {
    area.innerHTML = '<p class="card-sub">Masukkan atau scan kode alat untuk melihat detail instrumen, sisa masa berlaku kalibrasi, sertifikat, dan file PM.</p>';
    return;
  }
  try {
    const res = await api(`/api/lookup?code=${encodeURIComponent(code)}`);
    if (!res.matches || res.matches.length === 0) {
      area.innerHTML = `<div class="card card-body" style="border-color:var(--danger-border);background:var(--danger-bg);color:var(--danger)">Tidak ditemukan alat dengan kode <strong>${esc(code)}</strong>.</div>`;
      return;
    }
    area.innerHTML = res.matches.map(renderScanCard).join('<div style="height:12px"></div>');
  } catch (err) {
    toast(err.message, true);
  }
}

function renderScannerLabels(enriched) {
  const lan = state.serverInfo.lanAddresses || [];
  const tipBox = document.getElementById('lanTipBox');
  const lanUrls = lan.map(ip => `http://${ip}:${state.serverInfo.port}`).join(' atau ');
  tipBox.innerHTML = lan.length > 0
    ? `<strong>Tips Scan HP via Wi-Fi / LAN:</strong> Buka dari HP Anda di <code>${esc(lanUrls)}</code>. Setiap stiker QR di bawah sudah mengarah langsung ke halaman detail alat tersebut.`
    : `<strong>Info Scan:</strong> Arahkan kamera HP ke QR Code stiker, atau ketik kode alat (<span class="mono">EQ-0001</span> / <span class="mono">Internal No.</span>) di kolom pencarian di atas.`;

  let items;
  if (state.singleLabelId) {
    items = enriched.filter(e => e.id === state.singleLabelId);
  } else if (state.labelBatchCostcode === 'all') {
    items = enriched.slice(0, 20);
  } else {
    items = enriched.filter(e => e.costcode === state.labelBatchCostcode);
  }

  const grid = document.getElementById('labelSheetGrid');
  if (items.length === 0) {
    grid.innerHTML = '<p class="card-sub">Tidak ada instrumen untuk batch label ini.</p>';
    return;
  }

  grid.innerHTML = items.map(eq => {
    const code = eq.scanCode || eq.internalNo || eq.id;
    const scanUrl = getScanUrlForEquipment(eq);
    return `
      <div class="qr-sticker">
        <div class="qr-sticker-qr">
          ${generateQrSvg(scanUrl, 100)}
        </div>
        <div class="qr-sticker-info">
          <div class="qr-sticker-title">${esc(eq.itemName)}</div>
          <div class="qr-sticker-sub">${esc(eq.brand || '-')} · ${esc(eq.position || '-')} (CC ${esc(eq.costcode || '-')})</div>
          <div class="qr-sticker-sub">Plan Cal: <strong>${esc(eq.plannedCalibrationDate || '-')}</strong> · ${esc(eq.condition || 'Baik')}</div>
          <div class="qr-sticker-barcode">${generateCode39Svg(code, 30)}</div>
        </div>
      </div>
    `;
  }).join('');
}

async function startCameraScanner() {
  const panel = document.getElementById('cameraPanel');
  const video = document.getElementById('cameraVideo');
  const statusEl = document.getElementById('cameraStatusText');
  panel.hidden = false;

  if (!navigator.mediaDevices?.getUserMedia) {
    statusEl.textContent = 'Kamera browser tidak tersedia pada konteks ini. Gunakan input ketik kode atau scan QR langsung dengan kamera bawaan HP.';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    state.cameraStream = stream;
    video.srcObject = stream;

    if ('BarcodeDetector' in window) {
      const detector = new window.BarcodeDetector({
        formats: ['qr_code', 'code_128', 'code_39', 'ean_13', 'ean_8']
      });
      statusEl.textContent = 'Kamera aktif — arahkan ke QR / Barcode...';
      state.cameraInterval = setInterval(async () => {
        if (video.readyState < 2) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length > 0) {
            let raw = codes[0].rawValue || '';
            try {
              const parsedUrl = new URL(raw);
              if (parsedUrl.searchParams.get('code')) {
                raw = parsedUrl.searchParams.get('code');
              }
            } catch { /* raw code string */ }
            document.getElementById('scanCodeInput').value = raw;
            stopCameraScanner();
            performCodeLookup(raw);
            toast(`Kode terbaca: ${raw}`);
          }
        } catch { /* ignore frame error */ }
      }, 450);
    } else {
      statusEl.textContent = 'Kamera terbuka, namun browser ini tidak mendukung BarcodeDetector API. Anda tetap bisa memindai QR stiker langsung menggunakan aplikasi Kamera bawaan HP.';
    }
  } catch (err) {
    statusEl.textContent = `Gagal membuka kamera: ${err.message}`;
  }
}

function stopCameraScanner() {
  if (state.cameraInterval) {
    clearInterval(state.cameraInterval);
    state.cameraInterval = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach(t => t.stop());
    state.cameraStream = null;
  }
  document.getElementById('cameraPanel').hidden = true;
}

/* ---------------- PLANNER (CALENDAR / VENDOR / MONTH) ---------------- */
const MONTH_FMT = new Intl.DateTimeFormat('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const MONTH_SHORT_FMT = new Intl.DateTimeFormat('id-ID', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const DAY_FMT = new Intl.DateTimeFormat('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const WEEKDAYS = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];

function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

function calendarTone(code) {
  if (code === 'outdate') return 'danger';
  if (code === 'due' || code === 'not_ok') return 'warning';
  if (code === 'valid') return 'success';
  if (code === 'repair') return 'repair';
  if (code === 'broken') return 'critical';
  return 'muted';
}

function plannerItemHtml(item, { showDate = true } = {}) {
  return `
    <div class="planner-item">
      <div style="min-width:0">
        <div class="cell-title">${esc(item.itemName)} ${item.brand ? `<span class="muted-inline">· ${esc(item.brand)}</span>` : ''}</div>
        <div class="cell-sub">${esc(item.internalNo || item.serialNo || item.id)} · CC ${esc(item.costcode || '-')} · ${esc(vendorOf(item))}${showDate ? ` · Plan ${esc(item.plannedCalibrationDate || '-')}` : ''}</div>
      </div>
      <div class="planner-item-actions">
        ${statusPillHtml(item.statusObj, { compact: true })}
        <button class="btn btn-ghost btn-xs" data-action="detail" data-id="${esc(item.id)}">Detail</button>
        <button class="btn btn-primary btn-xs" data-action="calibrate" data-id="${esc(item.id)}">Catat</button>
      </div>
    </div>`;
}

function renderPlannerCalendar(enriched, container) {
  const ym = state.calMonth || state.todayDate.slice(0, 7);
  state.calMonth = ym;
  const [y, m] = ym.split('-').map(Number);
  const firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Monday = 0
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  const byDay = new Map();
  let backlog = 0;
  for (const e of enriched) {
    const p = e.plannedCalibrationDate;
    if (!isIsoDate(p)) continue;
    if (p.startsWith(ym)) {
      if (!byDay.has(p)) byDay.set(p, []);
      byDay.get(p).push(e);
    } else if (p < `${ym}-01` && e.statusObj.code === 'outdate') {
      backlog++;
    }
  }
  for (const list of byDay.values()) {
    list.sort((a, b) => (STATUS_ORDER[a.statusObj.code] ?? 99) - (STATUS_ORDER[b.statusObj.code] ?? 99));
  }

  const monthItems = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).flatMap(([, l]) => l);
  const countCode = (code) => monthItems.filter(e => e.statusObj.code === code).length;

  if (state.calSelectedDay && !state.calSelectedDay.startsWith(ym)) state.calSelectedDay = null;

  const cells = [];
  for (let i = 0; i < firstDow; i++) cells.push('<div class="cal-cell cal-blank"></div>');
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${ym}-${String(d).padStart(2, '0')}`;
    const items = byDay.get(iso) || [];
    const isToday = iso === state.todayDate;
    const isCutoff = iso === state.refDate;
    const isSel = iso === state.calSelectedDay;
    const dow = (firstDow + d - 1) % 7;
    const events = items.slice(0, 3).map(e =>
      `<span class="cal-ev tone-${calendarTone(e.statusObj.code)}" title="${esc(e.itemName)} — ${esc(vendorOf(e))} — ${esc(e.statusObj.label)}">${esc(e.itemName)}</span>`
    ).join('');
    const dots = items.slice(0, 6).map(e => `<i class="cal-dot tone-${calendarTone(e.statusObj.code)}"></i>`).join('');
    cells.push(`
      <button type="button" class="cal-cell${items.length ? ' has-events' : ''}${isToday ? ' is-today' : ''}${isSel ? ' is-selected' : ''}${dow >= 5 ? ' is-weekend' : ''}" data-cal-day="${iso}">
        <span class="cal-num">${d}${isCutoff ? '<em class="cal-flag" title="Cutoff jadwal">Cutoff</em>' : ''}</span>
        <span class="cal-events">${events}${items.length > 3 ? `<span class="cal-more">+${items.length - 3} lagi</span>` : ''}</span>
        <span class="cal-dots">${dots}</span>
        ${items.length ? `<span class="cal-count">${items.length}</span>` : ''}
      </button>`);
  }
  while (cells.length % 7 !== 0) cells.push('<div class="cal-cell cal-blank"></div>');

  const selItems = state.calSelectedDay ? (byDay.get(state.calSelectedDay) || []) : monthItems;
  const vendorCounts = new Map();
  for (const it of selItems) vendorCounts.set(vendorOf(it), (vendorCounts.get(vendorOf(it)) || 0) + 1);
  const vendorSummary = !state.plannerVendor && vendorCounts.size > 1
    ? `<div class="cal-vendor-summary">
        <span class="field-label">Per vendor</span>
        ${[...vendorCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([v, n]) => `<button type="button" class="vendor-chip" data-vendor-pick="${esc(v)}">${esc(v)} <b>${n}</b></button>`).join('')}
      </div>`
    : '';
  const sideTitle = state.calSelectedDay
    ? DAY_FMT.format(new Date(`${state.calSelectedDay}T00:00:00Z`))
    : `Semua jadwal ${MONTH_FMT.format(new Date(`${ym}-01T00:00:00Z`))}`;

  let monthJump = '';
  if (state.plannerVendor) {
    const months = new Map();
    for (const e of enriched) {
      const p = e.plannedCalibrationDate;
      if (isIsoDate(p)) months.set(p.slice(0, 7), (months.get(p.slice(0, 7)) || 0) + 1);
    }
    const list = [...months.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    monthJump = `
      <div class="cal-months">
        <span class="field-label">Jadwal ${esc(state.plannerVendor)}:</span>
        ${list.length === 0 ? '<span class="card-sub">belum ada tanggal rencana</span>' : list.map(([mo, n]) => `
          <button type="button" class="vendor-chip${mo === ym ? ' active' : ''}${mo < state.todayDate.slice(0, 7) ? ' is-past' : ''}" data-cal-jump="${mo}">
            ${esc(MONTH_SHORT_FMT.format(new Date(`${mo}-01T00:00:00Z`)))} <b>${n}</b>
          </button>`).join('')}
      </div>`;
  }

  container.innerHTML = `
    <div class="card cal-card">
      <div class="cal-toolbar">
        <div class="cal-nav">
          <button type="button" class="btn-icon-sm" data-cal-nav="-1" aria-label="Bulan sebelumnya">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
          </button>
          <h3 class="cal-title">${esc(MONTH_FMT.format(new Date(`${ym}-01T00:00:00Z`)))}</h3>
          <button type="button" class="btn-icon-sm" data-cal-nav="1" aria-label="Bulan berikutnya">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
          </button>
          <button type="button" class="btn btn-secondary btn-xs" data-cal-today>Bulan Ini</button>
        </div>
        <div class="cal-stats">
          ${state.plannerVendor ? `<span class="cal-vendor-tag">${esc(state.plannerVendor)}</span>` : ''}
          <span><b>${monthItems.length}</b> jadwal</span>
          <span class="tone-text-danger"><b>${countCode('outdate')}</b> outdate</span>
          <span class="tone-text-warning"><b>${countCode('due')}</b> due</span>
          ${backlog ? `<button type="button" class="cal-backlog" data-cal-backlog>${backlog} backlog sebelum bulan ini &rarr;</button>` : ''}
        </div>
      </div>
      ${monthJump}
      <div class="cal-grid-head">${WEEKDAYS.map(w => `<span>${w}</span>`).join('')}</div>
      <div class="cal-grid">${cells.join('')}</div>
      <div class="cal-legend">
        <span><i class="cal-dot tone-danger"></i>Outdate</span>
        <span><i class="cal-dot tone-warning"></i>Due / Not Ok</span>
        <span><i class="cal-dot tone-success"></i>Valid</span>
        <span><i class="cal-dot tone-repair"></i>Progress Perbaikan</span>
        <span><i class="cal-dot tone-muted"></i>Lainnya</span>
      </div>
    </div>
    <div class="card cal-side">
      <div class="card-header">
        <div>
          <h3>${esc(sideTitle)}</h3>
          <p class="card-sub">${selItems.length} alat${state.calSelectedDay ? ' · <button type="button" class="link-btn" data-cal-clear>tampilkan sebulan</button>' : ''}</p>
        </div>
      </div>
      ${vendorSummary}
      <div class="cal-side-list">
        ${selItems.length === 0
          ? '<p class="card-sub empty-note">Tidak ada jadwal kalibrasi.</p>'
          : selItems.map(it => plannerItemHtml(it, { showDate: !state.calSelectedDay })).join('')}
      </div>
    </div>`;
}

function renderPlannerVendorFilter(enriched) {
  const isCal = state.plannerMode === 'calendar';
  // Counts follow what the current view shows: the displayed month in the calendar,
  // otherwise the (optionally actionable-only) list.
  const ym = state.calMonth || state.todayDate.slice(0, 7);
  const scoped = isCal
    ? enriched.filter(e => (e.plannedCalibrationDate || '').startsWith(ym))
    : (state.plannerOnlyActionable ? enriched.filter(e => ACTIONABLE_CODES.includes(e.statusObj.code)) : enriched);
  // Dropdown: each vendor's total (all scheduled months / whole list), so no vendor looks empty.
  const totalPool = isCal ? enriched.filter(e => isIsoDate(e.plannedCalibrationDate))
    : scoped;
  const totals = new Map();
  for (const e of enriched) totals.set(vendorOf(e), 0);
  for (const e of totalPool) totals.set(vendorOf(e), totals.get(vendorOf(e)) + 1);
  const all = new Map([...totals.keys()].map(k => [k, 0]));
  for (const e of scoped) all.set(vendorOf(e), all.get(vendorOf(e)) + 1);

  const v = state.plannerVendor;
  const select = document.getElementById('plannerVendorSelect');
  const names = [...totals.keys()].sort((a, b) => a.localeCompare(b));
  select.innerHTML = `<option value="">Semua vendor (${totalPool.length} alat)</option>` +
    names.map(n => `<option value="${esc(n)}"${n === v ? ' selected' : ''}>${esc(n)} — ${totals.get(n)} alat</option>`).join('');

  const ranked = [...all.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (v && !ranked.some(([n]) => n === v)) ranked.unshift([v, 0]);
  document.getElementById('plannerVendorChips').innerHTML =
    (isCal ? `<span class="vendor-chips-label">${esc(MONTH_FMT.format(new Date(`${ym}-01T00:00:00Z`)))}:</span>` : '') +
    `<button type="button" class="vendor-chip${v ? '' : ' active'}" data-vendor-pick="">Semua <b>${scoped.length}</b></button>` +
    ranked.map(([n, c]) => `<button type="button" class="vendor-chip${n === v ? ' active' : ''}" data-vendor-pick="${esc(n)}">${esc(n)} <b>${c}</b></button>`).join('');

  document.getElementById('plannerActionableWrap').hidden = isCal;
  const btn = document.getElementById('btnExportVendorExcel');
  btn.href = vendorExcelUrl(v);
  btn.lastChild.textContent = v ? ` Excel ${v}` : ' Excel Semua Vendor';
}

function renderPlanner(enrichedAll) {
  const container = document.getElementById('plannerContent');
  document.querySelectorAll('.seg-btn[data-planner]').forEach(b => b.classList.toggle('active', b.dataset.planner === state.plannerMode));
  renderPlannerVendorFilter(enrichedAll);
  const enriched = state.plannerVendor
    ? enrichedAll.filter(e => vendorOf(e) === state.plannerVendor)
    : enrichedAll;

  if (state.plannerMode === 'calendar') {
    container.className = 'planner-calendar';
    renderPlannerCalendar(enriched, container);
    return;
  }
  container.className = 'planner-grid';

  const items = state.plannerOnlyActionable
    ? enriched.filter(e => ACTIONABLE_CODES.includes(e.statusObj.code))
    : enriched;

  const groups = new Map();
  for (const e of items) {
    let key;
    if (state.plannerMode === 'vendor') {
      key = vendorOf(e);
    } else {
      if (isIsoDate(e.plannedCalibrationDate)) key = e.plannedCalibrationDate.slice(0, 7);
      else if ((e.plannedCalibrationDate || '').toLowerCase() === 'lifetime') key = 'Lifetime';
      else key = 'Belum Terjadwal';
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  const sortedGroups = Array.from(groups.entries()).sort((a, b) => {
    if (state.plannerMode === 'vendor') return b[1].length - a[1].length;
    return a[0].localeCompare(b[0]);
  });

  if (sortedGroups.length === 0) {
    container.innerHTML = '<div class="card card-body">Tidak ada item untuk ditampilkan.</div>';
    return;
  }

  container.innerHTML = sortedGroups.map(([groupName, groupItems]) => {
    const outCount = groupItems.filter(x => x.statusObj.code === 'outdate').length;
    const dueCount = groupItems.filter(x => x.statusObj.code === 'due').length;
    const title = state.plannerMode === 'month' && /^\d{4}-\d{2}$/.test(groupName)
      ? MONTH_FMT.format(new Date(`${groupName}-01T00:00:00Z`))
      : groupName;
    return `
      <div class="planner-card">
        <div class="planner-card-head">
          <div style="min-width:0">
            <div class="planner-card-title">${esc(title)}</div>
            <div class="planner-card-meta">
              <span class="count-chip">${groupItems.length} alat</span>
              ${outCount ? `<span class="count-chip tone-danger">${outCount} outdate</span>` : ''}
              ${dueCount ? `<span class="count-chip tone-warning">${dueCount} due</span>` : ''}
            </div>
          </div>
          <div class="planner-card-actions">
            ${state.plannerMode === 'vendor'
              ? `<a class="btn btn-dark btn-xs" href="${esc(vendorExcelUrl(groupName))}" download title="Download rencana kalibrasi vendor ini (Excel)">${ICONS.excel}Excel</a>`
              : ''}
            <button class="btn btn-secondary btn-xs" data-copy-group="${esc(groupName)}">Salin</button>
          </div>
        </div>
        <div class="planner-card-list">
          ${groupItems.map(item => plannerItemHtml(item)).join('')}
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-copy-group]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = btn.dataset.copyGroup;
      const list = groups.get(name) || [];
      const lines = [
        `Daftar Kalibrasi — ${name} (${list.length} instrumen)`,
        ...list.map((it, idx) => `${idx + 1}. ${it.itemName} | ${it.brand || '-'} | SN: ${it.serialNo || '-'} | Int: ${it.internalNo || '-'} | Plan: ${it.plannedCalibrationDate || '-'} | ${it.statusObj.label}`)
      ];
      try {
        await navigator.clipboard.writeText(lines.join('\n'));
        toast(`Daftar "${name}" disalin ke clipboard!`);
      } catch {
        toast('Gagal menyalin ke clipboard.', true);
      }
    });
  });
}

/* ---------------- AUDIT & HISTORY ---------------- */
function renderAudit(anomalies) {
  document.getElementById('anomalyCountBadge').textContent = `${anomalies.length} Instrumen Bermasalah`;

  const anomEl = document.getElementById('anomaliesContainer');
  if (anomalies.length === 0) {
    anomEl.innerHTML = '<p class="card-sub">Tidak ditemukan anomali data.</p>';
  } else {
    anomEl.innerHTML = anomalies.map(a => `
      <div class="anomaly-item">
        <div class="anomaly-head">
          <div>
            <strong>${esc(a.itemName)}</strong>
            <span class="card-sub">(${esc(a.internalNo || a.serialNo || a.id)} · ${esc(a.position || '-')})</span>
          </div>
          <button class="btn btn-secondary btn-xs" data-action="edit" data-id="${esc(a.id)}">Perbaiki</button>
        </div>
        <div class="anomaly-tags">
          ${a.issues.map(iss => `<span class="pill pill-warning">${esc(iss.message)}</span>`).join('')}
        </div>
      </div>
    `).join('');
  }

  const histEl = document.getElementById('historyContainer');
  const recentHist = state.history.slice(0, 60);
  if (recentHist.length === 0) {
    histEl.innerHTML = '<p class="card-sub">Belum ada riwayat kalibrasi.</p>';
  } else {
    histEl.innerHTML = recentHist.map(h => `
      <div class="history-item">
        <div class="anomaly-head">
          <div>
            <strong>${esc(h.itemName)}</strong>
            <span class="card-sub mono">${esc(h.internalNo || h.equipmentId)}</span>
          </div>
          <span class="pill ${h.result === 'Not Ok' ? 'pill-danger' : 'pill-success'}">${esc(h.result || 'OK')}</span>
        </div>
        <div class="cell-sub" style="margin-top:4px">
          Tgl: <strong>${esc(h.calibrationDate)}</strong> &rarr; Next: <strong>${esc(h.plannedNextDate || '-')}</strong> · Vendor: ${esc(h.vendor || '-')}
        </div>
        <div class="cell-cert" style="margin-top:2px">
          Sertifikat: ${esc(h.noCertificate || '-')} ${h.notes ? `· ${esc(h.notes)}` : ''}
          ${h.certificateFileUrl ? ` · <a href="${esc(h.certificateFileUrl)}" target="_blank" rel="noopener">Lihat File</a>` : ''}
        </div>
      </div>
    `).join('');
  }
}

/* ---------------- OFFICIAL REPORT ---------------- */
function renderOfficialReport(enriched) {
  const filtered = enriched.filter(e => {
    if (!matchesStatusFilter(e, state.reportStatus)) return false;
    if (state.reportCostcode !== 'all' && e.costcode !== state.reportCostcode) return false;
    return true;
  });

  const m = state.meta;
  document.getElementById('officialReportSheet').innerHTML = `
    <div class="official-head">
      <div>
        <h2>${esc(m.title)}</h2>
        <p>${esc(m.subtitle || 'LIST OF EQUIPMENT')} · Filter: ${esc(state.reportStatus)} ${state.reportCostcode !== 'all' ? `· Costcode ${esc(state.reportCostcode)}` : ''}</p>
      </div>
      <div class="official-meta-box">
        <div><strong>Schedule Year:</strong> ${esc(m.scheduleYear)}</div>
        <div><strong>Cutoff Date:</strong> ${esc(state.refDate)}</div>
        <div><strong>Total Item:</strong> ${filtered.length}</div>
      </div>
    </div>

    <table class="official-table">
      <thead>
        <tr>
          <th>No</th>
          <th>Item Name</th>
          <th>Brand</th>
          <th>Type / Serial No</th>
          <th>Internal No.</th>
          <th>Analisis</th>
          <th>Position</th>
          <th>CC</th>
          <th>Kondisi</th>
          <th>Frekuensi</th>
          <th>Last Cal.</th>
          <th>Planned Cal.</th>
          <th>Pilihan Vendor</th>
          <th>No Certificate</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.map((eq, idx) => `
          <tr>
            <td>${idx + 1}</td>
            <td>${esc(eq.itemName)}</td>
            <td>${esc(eq.brand)}</td>
            <td style="white-space:pre-line">${esc(eq.serialNo)}</td>
            <td>${esc(eq.internalNo)}</td>
            <td>${esc(eq.analisis)}</td>
            <td>${esc(eq.position)}</td>
            <td>${esc(eq.costcode)}</td>
            <td>${esc(eq.condition || 'Baik')}</td>
            <td>${esc(eq.frekuensiKalibrasi)}</td>
            <td>${esc(eq.lastCalibrationDate)}</td>
            <td>${esc(eq.plannedCalibrationDate)}</td>
            <td>${esc(eq.pilihanVendor || eq.vendor)}</td>
            <td>${esc(eq.noCertificate)}</td>
            <td>${esc(eq.statusObj.label)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>

    <div class="official-signatures">
      <div class="sig-grid">
        <div class="sig-date">${esc(m.locationDate)}</div>
        <div>
          <div>Created By</div>
          <div class="sig-space"></div>
          <div class="sig-name">${esc(m.createdByName)}</div>
          <div class="sig-role">${esc(m.createdByRole)}</div>
        </div>
        <div>
          <div>Approved By</div>
          <div class="sig-space"></div>
          <div class="sig-name">${esc(m.approvedByName)}</div>
          <div class="sig-role">${esc(m.approvedByRole)}</div>
        </div>
      </div>
    </div>
  `;
}

/* ---------------- MODALS & ACTIONS ---------------- */
function syncBodyScrollLock() {
  const anyOpen = [...document.querySelectorAll('.modal-backdrop')].some(m => !m.hidden);
  document.body.classList.toggle('modal-open', anyOpen);
}

function openModal(id) {
  closeConditionPopover();
  document.getElementById(id).hidden = false;
  syncBodyScrollLock();
}

function closeModal(id) {
  document.getElementById(id).hidden = true;
  syncBodyScrollLock();
}

function openDetailModal(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  const statusObj = computeEquipmentStatus(eq, state.refDate, state.todayDate);
  const progressObj = computeCalibrationProgress(eq, state.todayDate);
  const itemHistory = state.history.filter(h => h.equipmentId === id);
  const pmFiles = eq.pmFiles || [];
  const conditionLog = eq.conditionLog || [];
  const scanUrl = getScanUrlForEquipment(eq);

  document.getElementById('detailModalTitle').textContent = `${eq.itemName}${eq.brand ? ` — ${eq.brand}` : ''}`;
  document.getElementById('detailModalSub').textContent = `${eq.id}${eq.stickerNo ? ` · Stiker No. ${eq.stickerNo}` : ''} · Scan Code: ${eq.scanCode || eq.internalNo || eq.id} · Costcode: ${eq.costcode || '-'}`;

  document.getElementById('detailModalBody').innerHTML = `
    <div class="detail-hero">
      <div>
        ${eq.photoUrl
          ? `<img src="${esc(eq.photoUrl)}" alt="${esc(eq.itemName)}" style="width:140px;height:140px;object-fit:cover;border-radius:8px;border:1px solid var(--border)" />`
          : `<div style="width:140px;height:140px;border-radius:8px;border:1px dashed var(--border-strong);display:grid;place-items:center;color:var(--ink-muted);font-size:0.78rem;text-align:center">Belum ada foto alat</div>`}
      </div>
      <div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          ${conditionSwitchHtml(eq)}
          ${statusPillHtml(statusObj)}
        </div>
        <div class="detail-label">Sisa Masa Berlaku Kalibrasi</div>
        ${validityBarHtml(progressObj)}
        ${tagsHtml(eq.tags, false, eq.id)}
      </div>
      <div style="text-align:center">
        ${generateQrSvg(scanUrl, 112)}
        <div class="mono" style="font-size:0.7rem;margin-top:4px">${esc(eq.scanCode || eq.internalNo || eq.id)}</div>
      </div>
    </div>

    <div class="detail-grid">
      <div class="detail-field"><div class="detail-label">Type / Serial No</div><div class="detail-val mono">${esc(eq.serialNo || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Internal No.</div><div class="detail-val mono">${esc(eq.internalNo || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Analisis</div><div class="detail-val">${esc(eq.analisis || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Range</div><div class="detail-val">${esc(eq.range || '-')}</div></div>
      <div class="detail-field span-2"><div class="detail-label">Calibration Point</div><div class="detail-val">${esc(eq.calibrationPoint || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Position / Lab</div><div class="detail-val">${esc(eq.position || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Costcode &amp; Masa Berlaku</div><div class="detail-val">${esc(eq.costcode || '-')} · ${esc(eq.frekuensiKalibrasi || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Last Calibration Date</div><div class="detail-val">${esc(eq.lastCalibrationDate || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Planned Calibration Date</div><div class="detail-val">${esc(eq.plannedCalibrationDate || '-')}</div></div>
      <div class="detail-field"><div class="detail-label">Vendor Terakhir / Pilihan Vendor</div><div class="detail-val">${esc(eq.vendor || '-')} / ${esc(eq.pilihanVendor || '-')}</div></div>
      <div class="detail-field">
        <div class="detail-label">No &amp; File Sertifikat Kalibrasi</div>
        <div class="detail-val mono">${esc(eq.noCertificate || '-')}</div>
        ${eq.certificateFileUrl ? `<a href="${esc(eq.certificateFileUrl)}" target="_blank" rel="noopener" class="file-link-pill">Buka File Sertifikat</a>` : ''}
      </div>
      ${eq.notes ? `<div class="detail-field span-2"><div class="detail-label">Catatan</div><div class="detail-val">${esc(eq.notes)}</div></div>` : ''}
    </div>

    <!-- PM Files Section -->
    <div class="pm-box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <strong style="font-size:0.9rem;">Preventive Maintenance (PM) (${pmFiles.length})</strong>
        <button type="button" class="btn btn-primary btn-xs" data-action="pm" data-id="${esc(eq.id)}">+ Catat PM Baru</button>
      </div>
      <div class="pm-list">
        ${pmFiles.length === 0
          ? '<p class="card-sub">Belum ada catatan PM untuk alat ini.</p>'
          : pmFiles.map(pm => `
            <div class="pm-item">
              <div>
                <strong>${esc(pm.title)}</strong>
                <div class="cell-sub">${esc(pm.date)}${pm.filename ? ` · ${esc(pm.filename)}` : ' · tanpa file'}${pm.user ? ` · oleh ${esc(pm.user)}` : ''}</div>
                ${pm.notes ? `<div class="cell-sub" style="white-space:pre-line">${esc(pm.notes)}</div>` : ''}
              </div>
              <div class="row-actions">
                ${pm.url ? `<a class="btn btn-secondary btn-xs" href="${esc(pm.url)}" target="_blank" rel="noopener">Buka File</a>` : ''}
                <button type="button" class="btn btn-danger-ghost btn-xs" data-del-pm="${esc(pm.id)}" data-eq="${esc(eq.id)}">Hapus</button>
              </div>
            </div>
          `).join('')}
      </div>
    </div>

    <h4 style="margin:18px 0 8px;font-size:0.9rem;">Riwayat Status Kondisi (${conditionLog.length})</h4>
    ${conditionLog.length === 0
      ? '<p class="card-sub">Belum ada perubahan status kondisi tercatat.</p>'
      : conditionLog.map(conditionLogItemHtml).join('')}

    <h4 style="margin:18px 0 8px;font-size:0.9rem;">Riwayat Kalibrasi (${itemHistory.length})</h4>
    ${itemHistory.length === 0
      ? '<p class="card-sub">Belum ada riwayat tercatat.</p>'
      : itemHistory.map(h => `
        <div class="history-item">
          <strong>${esc(h.calibrationDate)}</strong> &rarr; Next: ${esc(h.plannedNextDate || '-')} · ${esc(h.vendor)} · <span class="mono">${esc(h.noCertificate)}</span> (${esc(h.result)})
          ${h.certificateFileUrl ? ` · <a href="${esc(h.certificateFileUrl)}" target="_blank" rel="noopener">Buka Sertifikat</a>` : ''}
          ${h.notes ? `<div class="cell-sub">${esc(h.notes)}</div>` : ''}
        </div>
      `).join('')}
  `;

  document.getElementById('detailModalBody').querySelectorAll('[data-del-pm]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('Hapus catatan PM ini?')) return;
      try {
        await api(`/api/equipment/${encodeURIComponent(btn.dataset.eq)}/pm/${encodeURIComponent(btn.dataset.delPm)}`, { method: 'DELETE' });
        toast('File PM dihapus.');
        await loadAndRender();
        openDetailModal(eq.id);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });

  document.getElementById('detailModalFooter').innerHTML = `
    <button class="btn btn-secondary" data-action="qr" data-id="${esc(eq.id)}">Cetak Label QR</button>
    <button class="btn btn-secondary" data-action="edit" data-id="${esc(eq.id)}">Edit Data</button>
    <button class="btn btn-secondary" data-action="pm" data-id="${esc(eq.id)}">Catat PM Baru</button>
    <button class="btn btn-primary" data-action="calibrate" data-id="${esc(eq.id)}">Catat Kalibrasi Baru</button>
  `;

  openModal('detailModal');
}

function formatDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso || '-';
  return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function conditionLogItemHtml(log) {
  return `
    <div class="history-item cond-log-item">
      <div class="cond-log-head">
        ${log.from ? `<span class="cond-pill ${conditionClass(log.from)}"><span class="cond-dot"></span>${esc(log.from)}</span> &rarr;` : ''}
        <span class="cond-pill ${conditionClass(log.to)}"><span class="cond-dot"></span>${esc(log.to)}</span>
        <span class="cell-sub">${esc(formatDateTime(log.at))}${log.user ? ` · oleh ${esc(log.user)}` : ''}</span>
      </div>
      <div class="cond-log-note">${log.note ? esc(log.note) : '<em class="cell-sub">Tanpa catatan</em>'}</div>
    </div>`;
}

/* ---------- Catat Preventive Maintenance ---------- */
function openPmModal(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  const form = document.getElementById('pmForm');
  form.reset();
  form.elements.equipmentId.value = eq.id;
  form.elements.date.value = state.todayDate;
  document.getElementById('pmModalSub').textContent = `${eq.itemName} (${eq.internalNo || eq.serialNo || eq.id})`;
  openModal('pmModal');
  setTimeout(() => form.elements.title.focus(), 50);
}

async function submitPmForm(e) {
  e.preventDefault();
  const form = e.target;
  const id = form.elements.equipmentId.value;
  const file = form.elements.file.files?.[0];
  const title = form.elements.title.value.trim();
  if (!title && !file) {
    toast('Isi kegiatan PM atau pilih file PM.', true);
    return;
  }
  const btn = form.querySelector('[type="submit"]');
  btn.disabled = true;
  try {
    const uploaded = file ? await uploadFile('pm', file) : null;
    await api(`/api/equipment/${encodeURIComponent(id)}/pm`, {
      method: 'POST',
      body: JSON.stringify({
        title: title || uploaded?.filename || '',
        date: form.elements.date.value,
        notes: form.elements.notes.value,
        filename: uploaded?.filename || '',
        url: uploaded?.url || '',
        size: uploaded?.size || 0
      })
    });
    closeModal('pmModal');
    toast('Preventive Maintenance tercatat.');
    const detailOpen = !document.getElementById('detailModal').hidden;
    await loadAndRender();
    if (detailOpen) openDetailModal(id);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Ubah kondisi + catatan ---------- */
function openConditionNoteModal(id, cond) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  const form = document.getElementById('conditionNoteForm');
  form.reset();
  form.elements.equipmentId.value = id;
  form.elements.condition.value = cond;
  document.getElementById('conditionNoteSub').textContent = `${eq.itemName} (${eq.internalNo || eq.id})`;
  document.getElementById('conditionNoteChange').innerHTML = `
    <span class="cond-pill ${conditionClass(eq.condition || 'Baik')}"><span class="cond-dot"></span>${esc(eq.condition || 'Baik')}</span>
    &rarr;
    <span class="cond-pill ${conditionClass(cond)}"><span class="cond-dot"></span>${esc(cond)}</span>`;
  openModal('conditionNoteModal');
  setTimeout(() => form.elements.note.focus(), 50);
}

async function submitConditionNote(e) {
  e.preventDefault();
  const form = e.target;
  const id = form.elements.equipmentId.value;
  const cond = form.elements.condition.value;
  const eq = state.equipment.find(x => x.id === id);
  const btn = form.querySelector('[type="submit"]');
  btn.disabled = true;
  const item = await updateEquipmentFields(id, { condition: cond, conditionNote: form.elements.note.value }, `Status "${eq?.itemName || id}" → ${cond}`);
  btn.disabled = false;
  if (item) closeModal('conditionNoteModal');
}

function updatePhotoPreview(url) {
  const box = document.getElementById('formPhotoPreview');
  box.innerHTML = url ? `<img src="${esc(url)}" alt="Preview Foto Alat" />` : '<span>Belum ada foto</span>';
}

function fillOptionSelect(select, options, current, emptyLabel) {
  const list = [...options];
  if (current && !list.includes(current)) list.push(current);
  select.innerHTML = (emptyLabel !== undefined ? `<option value="">${esc(emptyLabel)}</option>` : '') +
    list.map(v => `<option value="${esc(v)}">${esc(v)}${options.includes(v) ? '' : ' (data lama)'}</option>`).join('');
  select.value = current || (emptyLabel !== undefined ? '' : list[0]);
}

function updatePlannedHint(text = '') {
  document.getElementById('formPlannedHint').textContent = text;
}

/** Recompute planned date when last-calibration date or interval is changed in the form. */
function autoFillPlannedDate() {
  const form = document.getElementById('equipmentForm');
  const last = form.elements.lastCalibrationDate.value.trim();
  const freq = form.elements.frekuensiKalibrasi.value;
  if (/belum bisa/i.test(freq)) {
    updatePlannedHint('Masa berlaku "Belum Bisa Dikalibrasi" — alat dikeluarkan dari jadwal.');
    return;
  }
  const next = computeNextCalibrationDate(last, freq);
  if (next) {
    form.elements.plannedCalibrationDate.value = next;
    updatePlannedHint(next === 'Lifetime' ? 'Otomatis: Lifetime' : `Otomatis: ${last} + ${freq}`);
  } else {
    updatePlannedHint('');
  }
}

function openFormModal(eq = null) {
  const form = document.getElementById('equipmentForm');
  form.reset();
  document.getElementById('formModalTitle').textContent = eq ? `Edit Instrumen (${eq.id})` : 'Tambah Instrumen Baru';
  fillOptionSelect(document.getElementById('formConditionSelect'), CONDITION_OPTIONS, eq?.condition || 'Baik');
  fillOptionSelect(document.getElementById('formFreqSelect'), FREQUENCY_OPTIONS, eq?.frekuensiKalibrasi || '', '— Pilih masa berlaku —');
  updatePlannedHint('');

  const fields = [
    'id', 'itemName', 'brand', 'serialNo', 'internalNo', 'scanCode', 'stickerNo', 'condition', 'analisis',
    'range', 'calibrationPoint', 'position', 'costcode', 'frekuensiKalibrasi',
    'lastCalibrationDate', 'plannedCalibrationDate', 'vendor', 'pilihanVendor',
    'noCertificate', 'photoUrl', 'certificateFileUrl', 'notes'
  ];
  for (const f of fields) {
    if (f === 'condition' || f === 'frekuensiKalibrasi') continue;
    if (form.elements[f]) {
      form.elements[f].value = eq ? (eq[f] || '') : '';
    }
  }
  if (!formTagEditor) {
    formTagEditor = createTagEditor(document.getElementById('formTagEditor'));
  }
  formTagEditor.setSuggestions(tagsByPopularity(state.equipment));
  formTagEditor.setTags(eq && Array.isArray(eq.tags) ? eq.tags : []);
  updatePhotoPreview(eq?.photoUrl || '');
  document.getElementById('formCertFileStatus').textContent = eq?.certificateFileUrl
    ? `Terunggah: ${eq.noCertificate || eq.certificateFileUrl}`
    : 'Belum ada file terunggah';

  openModal('formModal');
  form.querySelector('.modal-body').scrollTop = 0;
}

/* ---------- Quick condition status ---------- */
function closeConditionPopover() {
  const pop = document.getElementById('conditionPopover');
  pop.hidden = true;
  pop.dataset.id = '';
}

function openConditionPopover(anchor, id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  const pop = document.getElementById('conditionPopover');
  if (!pop.hidden && pop.dataset.id === id) {
    closeConditionPopover();
    return;
  }
  const current = eq.condition || 'Baik';
  pop.innerHTML = `
    <div class="popover-title">Ubah status kondisi</div>
    ${CONDITION_OPTIONS.map(c => `
      <button type="button" class="popover-item ${c === current ? 'is-current' : ''}" data-set-condition="${esc(c)}">
        <span class="cond-dot-lg ${conditionClass(c)}"></span>
        <span class="popover-item-text"><strong>${esc(c)}</strong><small>${esc(CONDITION_HINTS[c] || '')}</small></span>
        ${c === current ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}
      </button>`).join('')}`;
  pop.dataset.id = id;
  pop.hidden = false;

  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  let left = Math.min(r.left, window.innerWidth - pw - 12);
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 12) top = Math.max(12, r.top - ph - 6);
  pop.style.left = `${Math.max(12, left)}px`;
  pop.style.top = `${top}px`;
}

async function updateEquipmentFields(id, patch, successMsg) {
  try {
    const res = await api(`/api/equipment/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) });
    const idx = state.equipment.findIndex(x => x.id === id);
    if (idx !== -1) state.equipment[idx] = res.item;
    populateFilterOptions();
    renderAll();
    if (!document.getElementById('detailModal').hidden) openDetailModal(id);
    if (successMsg) toast(successMsg);
    return res.item;
  } catch (err) {
    toast(err.message, true);
    return null;
  }
}

/* ---------- Tag analisis modal ---------- */
function openTagModal(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  state.tagModalId = id;
  document.getElementById('tagModalTitle').textContent = `Tag Analisis — ${eq.itemName}`;
  document.getElementById('tagModalSub').textContent = `${eq.internalNo || eq.id}${eq.brand ? ` · ${eq.brand}` : ''}`;
  if (!modalTagEditor) {
    modalTagEditor = createTagEditor(document.getElementById('tagModalEditor'));
  }
  modalTagEditor.setSuggestions(tagsByPopularity(state.equipment));
  modalTagEditor.setTags(eq.tags || []);
  openModal('tagModal');
  setTimeout(() => modalTagEditor.focus(), 50);
}

function openCalibrateModal(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;

  const form = document.getElementById('calibrateForm');
  form.reset();
  form.elements.equipmentId.value = eq.id;
  form.elements.certificateFileUrl.value = '';
  document.getElementById('calCertFileStatus').textContent = 'Pilih PDF / gambar sertifikat';
  document.getElementById('calModalSub').textContent = `${eq.itemName} (${eq.internalNo || eq.serialNo || eq.id}) · Masa berlaku: ${eq.frekuensiKalibrasi || '-'}`;

  form.elements.calibrationDate.value = state.todayDate;
  form.elements.vendor.value = eq.pilihanVendor || eq.vendor || '';

  const updateNext = () => {
    form.elements.plannedNextDate.value = computeNextCalibrationDate(form.elements.calibrationDate.value, eq.frekuensiKalibrasi);
  };
  updateNext();
  form.elements.calibrationDate.onchange = updateNext;

  openModal('calibrateModal');
}

async function deleteEquipment(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  if (!confirm(`Hapus instrumen "${eq.itemName}" (${eq.internalNo || eq.id})?`)) return;

  try {
    await api(`/api/equipment/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('Instrumen dihapus.');
    await loadAndRender();
  } catch (err) {
    toast(err.message, true);
  }
}

function jumpToEquipmentWithFilter(patch) {
  state.filters = {
    search: '',
    status: 'all',
    condition: 'all',
    tag: 'all',
    costcode: 'all',
    position: 'all',
    vendor: 'all',
    freq: 'all',
    ...patch
  };
  state.page = 1;
  document.getElementById('searchInput').value = state.filters.search;
  document.getElementById('filterStatus').value = state.filters.status;
  document.getElementById('filterCondition').value = state.filters.condition;
  document.getElementById('filterTag').value = state.filters.tag;
  document.getElementById('filterCostcode').value = state.filters.costcode;
  document.getElementById('filterPosition').value = state.filters.position;
  document.getElementById('filterVendor').value = state.filters.vendor;
  document.getElementById('filterFreq').value = state.filters.freq;

  switchTab('equipment');
  renderAll();
}

function switchTab(tabName) {
  state.activeTab = tabName;
  if (tabName !== 'scanner') stopCameraScanner();
  document.querySelectorAll('.nav-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
  const activeBtn = document.querySelector(`.nav-tab[data-tab="${tabName}"] .nav-text`);
  if (activeBtn) document.getElementById('pageTitle').textContent = activeBtn.textContent;
  setSidebarOpen(false);
}

function setSidebarOpen(open) {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;
  sidebar.classList.toggle('is-open', open);
  document.getElementById('sidebarScrim').hidden = !open;
  document.getElementById('btnSidebarToggle').setAttribute('aria-expanded', String(open));
}

function renderAll() {
  const enriched = enrichEquipment();
  const anomalies = detectAnomalies(state.equipment);
  updateNavBadges(enriched, anomalies);
  renderDashboard(enriched);
  renderEquipmentTable(enriched);
  renderScannerLabels(enriched);
  if (state.activeTab === 'scanner') {
    const curScan = document.getElementById('scanCodeInput')?.value?.trim();
    if (curScan) performCodeLookup(curScan);
  }
  renderPlanner(enriched);
  renderAudit(anomalies);
  renderOfficialReport(enriched);
}

async function loadAndRender() {
  const [data, srv] = await Promise.all([
    api('/api/data'),
    api('/api/server-info').catch(() => ({ port: 3456, lanAddresses: [] }))
  ]);
  state.meta = data.meta || {};
  state.equipment = data.equipment || [];
  state.history = data.history || [];
  state.serverInfo = srv;

  if (state.meta.todayDate && !document.getElementById('todayDateInput').dataset.userEdited) {
    state.todayDate = state.meta.todayDate;
  }
  if (state.meta.referenceDate && !document.getElementById('refDateInput').dataset.userEdited) {
    state.refDate = state.meta.referenceDate;
  }

  document.getElementById('todayDateInput').value = state.todayDate;
  document.getElementById('refDateInput').value = state.refDate;

  populateFilterOptions();
  renderAll();
}

/* ---------------- IMPORT / UPDATE FROM EXCEL ---------------- */
const importState = { preview: null, busy: false };

function importMode() {
  return document.querySelector('input[name="importMode"]:checked')?.value || 'update';
}

function resetImportModal(clearFile = false) {
  importState.preview = null;
  if (clearFile) {
    document.getElementById('importFileInput').value = '';
    document.getElementById('csvTextInput').value = '';
  }
  document.getElementById('importStepSetup').hidden = false;
  document.getElementById('importStepPreview').hidden = true;
  document.getElementById('importStepPreview').innerHTML = '';
  document.getElementById('btnImportBack').hidden = true;
  const btn = document.getElementById('btnImportSubmit');
  btn.textContent = 'Cek Perubahan';
  btn.disabled = false;
  btn.classList.remove('btn-danger');
  document.getElementById('importAddNewWrap').hidden = importMode() !== 'update';
}

async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function importPayload(dryRun) {
  const file = document.getElementById('importFileInput').files?.[0];
  const csvText = document.getElementById('csvTextInput').value;
  const payload = { mode: importMode(), dryRun, addNew: document.getElementById('importAddNew').checked };
  if (file) {
    if (file.size > 7 * 1024 * 1024) throw new Error('File terlalu besar (maks 7 MB).');
    payload.filename = file.name;
    payload.fileBase64 = await fileToBase64(file);
  } else if (csvText.trim()) {
    payload.csvText = csvText;
  } else {
    throw new Error('Pilih file Excel/CSV terlebih dahulu.');
  }
  return payload;
}

function fmtImportValue(v) {
  if (Array.isArray(v)) return v.length ? v.join(', ') : '(kosong)';
  const s = String(v ?? '').trim();
  return s || '(kosong)';
}

function renderImportPreview(p) {
  const el = document.getElementById('importStepPreview');
  const btn = document.getElementById('btnImportSubmit');
  const sheetNote = p.sheetName ? ` dari sheet <b>${esc(p.sheetName)}</b>` : '';

  if (p.mode !== 'update') {
    const replace = p.mode === 'replace';
    el.innerHTML = `
      <div class="import-callout ${replace ? 'is-danger' : ''}">
        <strong>${p.totalRows} alat</strong> terbaca${sheetNote}.
        ${replace
          ? 'Seluruh database akan <b>diganti</b>. Foto, sertifikat, dokumen PM dan riwayat kalibrasi yang ada sekarang akan hilang. Backup otomatis dibuat sebelum mengganti.'
          : `Semua ${p.totalRows} baris akan ditambahkan sebagai alat baru, tanpa dicocokkan dengan data yang ada.`}
      </div>`;
    btn.textContent = replace ? `Ganti Database (${p.totalRows} alat)` : `Tambahkan ${p.totalRows} Alat`;
    btn.classList.toggle('btn-danger', replace);
    btn.disabled = p.totalRows === 0;
    return;
  }

  const c = p.counts;
  const updatesHtml = p.updates.map(u => `
    <div class="import-item">
      <div class="import-item-head">
        <div class="cell-title">${esc(u.itemName)}</div>
        <div class="cell-sub">Baris ${u.rowNum} · ${esc(u.internalNo || u.id)} · cocok lewat ${esc(u.matchedBy)}</div>
      </div>
      <ul class="import-changes">
        ${u.changes.map(ch => `
          <li>
            <span class="import-field">${esc(ch.label)}${ch.auto ? ' <em>(otomatis)</em>' : ''}</span>
            <span class="import-from">${esc(fmtImportValue(ch.from))}</span>
            <span class="import-arrow" aria-hidden="true">&rarr;</span>
            <span class="import-to">${esc(fmtImportValue(ch.to))}</span>
          </li>`).join('')}
      </ul>
    </div>`).join('');

  const moreNote = (shown, total) => total > shown ? `<p class="card-sub">…dan ${total - shown} lainnya.</p>` : '';

  el.innerHTML = `
    <p class="card-sub import-source">${p.totalRows} baris terbaca${sheetNote}.</p>
    <div class="import-stats">
      <div class="import-stat tone-warning"><b>${c.updates}</b><span>alat diperbarui</span></div>
      <div class="import-stat tone-success"><b>${c.additions}</b><span>alat baru</span></div>
      <div class="import-stat"><b>${p.unchanged}</b><span>tidak berubah</span></div>
      <div class="import-stat ${c.skipped ? 'tone-danger' : ''}"><b>${c.skipped}</b><span>dilewati</span></div>
    </div>
    <div class="import-cols">
      <span class="field-label">Kolom dikenali:</span>
      ${p.columns.map(col => `<span class="tag-chip" title="${esc(col.header)}">${esc(col.label)}</span>`).join('')}
      ${p.unknownHeaders.length ? `<p class="card-sub">Kolom diabaikan: ${p.unknownHeaders.map(h => esc(h)).join(', ')}</p>` : ''}
    </div>
    ${c.skipped ? `
      <details class="import-section" open>
        <summary>Baris yang dilewati (${c.skipped})</summary>
        <ul class="import-skips">${p.skipped.map(sk => `<li><b>Baris ${sk.rowNum}</b> ${esc(sk.label || '')} — ${esc(sk.reason)}</li>`).join('')}</ul>
        ${moreNote(p.skipped.length, c.skipped)}
      </details>` : ''}
    ${c.updates ? `
      <details class="import-section" open>
        <summary>Perubahan data (${c.updates} alat)</summary>
        ${updatesHtml}
        ${moreNote(p.updates.length, c.updates)}
      </details>` : ''}
    ${c.additions ? `
      <details class="import-section" ${c.updates ? '' : 'open'}>
        <summary>Alat baru (${c.additions})</summary>
        <ul class="import-skips">${p.additions.map(a => `<li><b>Baris ${a.rowNum}</b> ${esc(a.itemName)} ${a.internalNo ? `· ${esc(a.internalNo)}` : ''}</li>`).join('')}</ul>
        ${moreNote(p.additions.length, c.additions)}
      </details>` : ''}
    ${!c.updates && !c.additions ? '<div class="import-callout">Tidak ada perubahan. Data di file sama dengan database.</div>' : ''}
  `;
  const total = c.updates + c.additions;
  btn.textContent = total ? `Simpan ${total} Perubahan` : 'Tidak Ada Perubahan';
  btn.disabled = total === 0;
}

function bindImportModal() {
  document.querySelectorAll('input[name="importMode"]').forEach(r => r.addEventListener('change', () => resetImportModal()));
  document.getElementById('importFileInput').addEventListener('change', () => resetImportModal());
  document.getElementById('btnImportBack').addEventListener('click', () => resetImportModal());

  document.getElementById('importForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (importState.busy) return;
    const btn = document.getElementById('btnImportSubmit');
    const label = btn.textContent;
    importState.busy = true;
    btn.disabled = true;
    btn.textContent = importState.preview ? 'Menyimpan…' : 'Memeriksa…';
    try {
      if (!importState.preview) {
        const res = await api('/api/import', { method: 'POST', body: JSON.stringify(await importPayload(true)) });
        importState.preview = res.preview;
        document.getElementById('importStepSetup').hidden = true;
        document.getElementById('importStepPreview').hidden = false;
        document.getElementById('btnImportBack').hidden = false;
        renderImportPreview(res.preview);
        document.querySelector('#importModal .modal-body').scrollTop = 0;
        return;
      }
      if (importState.preview.mode === 'replace' &&
          !confirm('Yakin mengganti SELURUH database? Foto, sertifikat, dokumen PM dan riwayat akan hilang.')) {
        btn.disabled = false;
        btn.textContent = label;
        return;
      }
      const res = await api('/api/import', { method: 'POST', body: JSON.stringify(await importPayload(false)) });
      const a = res.applied || {};
      const msg = importState.preview.mode === 'update'
        ? `Tersimpan: ${a.updatedCount || 0} alat diperbarui, ${a.addedCount || 0} alat baru.`
        : importState.preview.mode === 'replace'
          ? `Database diganti: ${a.replacedCount || 0} alat.`
          : `${a.addedCount || 0} alat ditambahkan.`;
      closeModal('importModal');
      resetImportModal(true);
      toast(msg);
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = label;
    } finally {
      importState.busy = false;
    }
  });
}

/* ---------------- BULK CERTIFICATE UPLOAD ---------------- */
const certBulk = { files: [], rows: null, busy: false };
// Same rule as lib/certificateBulk.mjs SAME_CYCLE_DAYS.
const CERT_SAME_CYCLE_DAYS = 120;

const fmtIsoDate = (iso) => {
  if (!isIsoDate(iso)) return iso || '—';
  return new Date(`${iso}T00:00:00`).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
};
const certEqLabel = (eq) => [eq.id, eq.itemName, eq.serialNo, eq.internalNo].filter(Boolean).join(' · ');
const certEqIdFromInput = (value) => {
  const m = String(value || '').trim().match(/^(EQ-\d+)\b/i);
  const id = m ? m[1].toUpperCase() : '';
  return state.equipment.some(e => e.id === id) ? id : '';
};

function resetCertBulkModal(clearFiles = false) {
  certBulk.rows = null;
  if (clearFiles) {
    certBulk.files = [];
    document.getElementById('certBulkInput').value = '';
  }
  document.getElementById('certBulkSetup').hidden = false;
  const preview = document.getElementById('certBulkPreview');
  preview.hidden = true;
  preview.innerHTML = '';
  document.getElementById('btnCertBulkBack').hidden = true;
  const btn = document.getElementById('btnCertBulkSubmit');
  btn.textContent = 'Cocokkan File';
  btn.disabled = false;
}

function certBulkRowHtml(r) {
  const eq = state.equipment.find(e => e.id === r.equipmentId);
  const statusLabel = { match: 'Cocok', ambiguous: 'Perlu dicek', none: 'Tidak ditemukan' }[r.status];
  const chips = r.status !== 'match' && r.candidates.length
    ? `<div class="cert-cands">${r.candidates.slice(0, 4).map(c => `
        <button type="button" class="tag-chip cert-cand" data-cand="${esc(c.id)}" title="${esc(certEqLabel(c))}">
          ${esc(c.id)} · ${esc(c.itemName)}${c.serialNo ? ` · ${esc(c.serialNo)}` : ''}
        </button>`).join('')}</div>`
    : '';
  const dateNote = r.datesFound.length > 1
    ? `<div class="cell-sub">Di nama file: ${r.datesFound.map(fmtIsoDate).join(', ')}</div>`
    : r.datesFound.length ? '' : '<div class="cell-sub cert-warn">Tidak ada tanggal di nama file</div>';
  return `
    <tr data-row="${r.index}" class="cert-status-${r.status}">
      <td class="cert-col-check"><input type="checkbox" data-f="include" ${r.include ? 'checked' : ''} aria-label="Simpan file ini" /></td>
      <td class="cert-col-file">
        <div class="cert-file" title="${esc(r.filename)}">${esc(r.filename)}</div>
        <span class="cert-badge cert-badge-${r.status}">${statusLabel}</span>
        ${chips}
      </td>
      <td class="cert-col-eq">
        <input type="text" data-f="eq" list="certBulkEqList" placeholder="Ketik nama / serial / EQ-…" value="${eq ? esc(certEqLabel(eq)) : ''}" />
        <div class="cell-sub" data-f="note"></div>
      </td>
      <td class="cert-col-date">
        <input type="date" data-f="date" value="${esc(r.calibrationDate)}" />
        ${dateNote}
      </td>
      <td class="cert-col-result">
        <select data-f="result">
          <option value="OK" ${r.result === 'OK' ? 'selected' : ''}>OK</option>
          <option value="Not Ok" ${r.result === 'Not Ok' ? 'selected' : ''}>Not Ok</option>
        </select>
      </td>
    </tr>`;
}

/** Notes per row (older than current data, same instrument twice) and the summary/button. */
function refreshCertBulkNotes() {
  const rows = certBulk.rows || [];
  const usage = new Map();
  for (const r of rows) if (r.include && r.equipmentId) usage.set(r.equipmentId, (usage.get(r.equipmentId) || 0) + 1);
  for (const r of rows) {
    const tr = document.querySelector(`#certBulkPreview tr[data-row="${r.index}"]`);
    if (!tr) continue;
    const eq = state.equipment.find(e => e.id === r.equipmentId);
    const notes = [];
    if (eq) {
      notes.push(`Kalibrasi sekarang: ${fmtIsoDate(eq.lastCalibrationDate)} · ${eq.frekuensiKalibrasi || 'masa berlaku belum diisi'}`);
      if (isIsoDate(eq.lastCalibrationDate) && isIsoDate(r.calibrationDate) && r.calibrationDate < eq.lastCalibrationDate) {
        const days = (Date.parse(eq.lastCalibrationDate) - Date.parse(r.calibrationDate)) / 86400000;
        notes.push(days > CERT_SAME_CYCLE_DAYS
          ? '<span class="cert-warn">Sertifikat siklus sebelumnya: hanya masuk riwayat, data sekarang tetap</span>'
          : `Tanggal dikoreksi: ${fmtIsoDate(eq.lastCalibrationDate)} &rarr; ${fmtIsoDate(r.calibrationDate)}`);
      }
      if (r.include && usage.get(r.equipmentId) > 1) {
        notes.push('<span class="cert-warn">Alat ini dipilih untuk lebih dari satu file, yang tanggalnya terbaru dipakai</span>');
      }
    }
    tr.querySelector('[data-f="note"]').innerHTML = notes.join('<br>');
    tr.classList.toggle('is-excluded', !r.include);
  }
  const included = rows.filter(r => r.include);
  const incomplete = included.filter(r => !r.equipmentId || !isIsoDate(r.calibrationDate)).length;
  const counts = { match: 0, ambiguous: 0, none: 0 };
  rows.forEach(r => counts[r.status]++);
  document.getElementById('certBulkSummary').innerHTML = `
    <div class="import-stat tone-success"><b>${counts.match}</b><span>cocok otomatis</span></div>
    <div class="import-stat tone-warning"><b>${counts.ambiguous}</b><span>perlu dicek</span></div>
    <div class="import-stat ${counts.none ? 'tone-danger' : ''}"><b>${counts.none}</b><span>tidak ditemukan</span></div>
    <div class="import-stat"><b>${included.length}</b><span>akan disimpan</span></div>`;
  const btn = document.getElementById('btnCertBulkSubmit');
  btn.disabled = included.length === 0 || incomplete > 0;
  btn.textContent = incomplete
    ? `${incomplete} file belum lengkap (alat / tanggal)`
    : included.length ? `Upload & Simpan ${included.length} Sertifikat` : 'Belum ada file dipilih';
}

function renderCertBulkPreview() {
  const rows = certBulk.rows;
  document.getElementById('certBulkEqList').innerHTML = state.equipment
    .map(eq => `<option value="${esc(certEqLabel(eq))}"></option>`).join('');
  const el = document.getElementById('certBulkPreview');
  el.innerHTML = `
    <div class="import-stats" id="certBulkSummary"></div>
    <p class="card-sub">Baris kuning/merah: pilih alatnya (klik salah satu saran, atau ketik di kolom Alat), lalu centang. Kosongkan centang untuk melewati file.</p>
    <div class="cert-table-wrap">
      <table class="cert-table">
        <thead><tr><th></th><th>File</th><th>Alat</th><th>Tgl Kalibrasi</th><th>Hasil</th></tr></thead>
        <tbody>${rows.map(certBulkRowHtml).join('')}</tbody>
      </table>
    </div>`;
  refreshCertBulkNotes();
}

function bindCertBulkModal() {
  document.getElementById('btnOpenCertBulk').addEventListener('click', () => {
    document.querySelectorAll('details.menu[open]').forEach(d => d.removeAttribute('open'));
    resetCertBulkModal(true);
    openModal('certBulkModal');
  });
  document.getElementById('certBulkInput').addEventListener('change', (e) => {
    certBulk.files = [...(e.target.files || [])];
    resetCertBulkModal();
  });
  document.getElementById('btnCertBulkBack').addEventListener('click', () => resetCertBulkModal());

  const preview = document.getElementById('certBulkPreview');
  const rowOf = (el) => certBulk.rows?.[Number(el.closest('tr[data-row]')?.dataset.row)];
  const setEquipment = (tr, r, id) => {
    r.equipmentId = id;
    if (id && isIsoDate(r.calibrationDate)) {
      r.include = true;
      tr.querySelector('[data-f="include"]').checked = true;
    }
  };
  preview.addEventListener('click', (e) => {
    const cand = e.target.closest('[data-cand]');
    if (!cand) return;
    const tr = cand.closest('tr');
    const r = rowOf(cand);
    const eq = state.equipment.find(x => x.id === cand.dataset.cand);
    if (!r || !eq) return;
    tr.querySelector('[data-f="eq"]').value = certEqLabel(eq);
    setEquipment(tr, r, eq.id);
    refreshCertBulkNotes();
  });
  const onEdit = (e) => {
    const r = rowOf(e.target);
    if (!r) return;
    const tr = e.target.closest('tr');
    const f = e.target.dataset.f;
    if (f === 'include') r.include = e.target.checked;
    if (f === 'eq') setEquipment(tr, r, certEqIdFromInput(e.target.value));
    if (f === 'date') {
      r.calibrationDate = e.target.value;
      if (r.equipmentId && isIsoDate(r.calibrationDate)) setEquipment(tr, r, r.equipmentId);
    }
    if (f === 'result') r.result = e.target.value;
    refreshCertBulkNotes();
  };
  preview.addEventListener('change', onEdit);
  preview.addEventListener('input', (e) => { if (e.target.dataset.f === 'eq') onEdit(e); });

  document.getElementById('certBulkForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (certBulk.busy) return;
    const btn = document.getElementById('btnCertBulkSubmit');
    const label = btn.textContent;
    certBulk.busy = true;
    btn.disabled = true;
    try {
      if (!certBulk.rows) {
        if (!certBulk.files.length) throw new Error('Pilih file sertifikat terlebih dahulu.');
        const tooBig = certBulk.files.find(f => f.size > 15 * 1024 * 1024);
        if (tooBig) throw new Error(`File terlalu besar (maks 15 MB): ${tooBig.name}`);
        btn.textContent = 'Mencocokkan…';
        const res = await api('/api/certificates/bulk-preview', {
          method: 'POST',
          body: JSON.stringify({ filenames: certBulk.files.map(f => f.name) })
        });
        certBulk.rows = res.rows.map(r => ({ ...r, include: r.status === 'match' && isIsoDate(r.calibrationDate) }));
        document.getElementById('certBulkSetup').hidden = true;
        document.getElementById('certBulkPreview').hidden = false;
        document.getElementById('btnCertBulkBack').hidden = false;
        renderCertBulkPreview();
        document.querySelector('#certBulkModal .modal-body').scrollTop = 0;
        return;
      }

      const chosen = certBulk.rows.filter(r => r.include);
      const items = [];
      for (const [i, r] of chosen.entries()) {
        btn.textContent = `Mengunggah ${i + 1}/${chosen.length}…`;
        const up = await uploadFile('certificate', certBulk.files[r.index]);
        items.push({
          equipmentId: r.equipmentId,
          calibrationDate: r.calibrationDate,
          result: r.result,
          noCertificate: r.filename,
          certificateFileUrl: up.url
        });
      }
      btn.textContent = 'Menyimpan…';
      const res = await api('/api/certificates/bulk-apply', { method: 'POST', body: JSON.stringify({ items }) });
      const a = res.applied || {};
      closeModal('certBulkModal');
      resetCertBulkModal(true);
      toast(`${a.total} sertifikat tersimpan${a.historyOnlyCount ? ` (${a.historyOnlyCount} lebih lama, hanya masuk riwayat)` : ''}.`);
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
      btn.textContent = label;
      if (certBulk.rows) refreshCertBulkNotes(); else btn.disabled = false;
    } finally {
      certBulk.busy = false;
    }
  });
}

/* ---------------- ACCOUNT ---------------- */
let currentUsername = '';

function renderUserList(users) {
  document.getElementById('userList').innerHTML = users.map(u => `
    <div class="user-row">
      <span class="side-avatar" aria-hidden="true">${esc(u.username.slice(0, 1).toUpperCase())}</span>
      <span class="user-name">${esc(u.username)}${u.username === currentUsername ? ' <em>(Anda)</em>' : ''}</span>
      ${u.username === currentUsername ? '' : `<button type="button" class="btn btn-danger-ghost btn-xs" data-delete-user="${esc(u.username)}">Hapus</button>`}
    </div>`).join('');
}

async function loadAccount() {
  try {
    const me = await api('/api/auth/me');
    currentUsername = me.username;
    document.getElementById('sideUsername').textContent = me.username;
    document.getElementById('sideAvatar').textContent = me.username.slice(0, 1).toUpperCase();
    document.getElementById('accountModalSub').textContent = `Login sebagai ${me.username}`;
    renderUserList(me.users);
  } catch {
    /* api() already redirects to login on 401 */
  }
}

function bindAccount() {
  loadAccount();
  document.getElementById('btnAccount').addEventListener('click', async () => {
    await loadAccount();
    openModal('accountModal');
  });
  document.getElementById('btnLogout').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.href = '/login';
  });
  document.getElementById('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.newPassword.value !== f.confirmPassword.value) {
      toast('Ulangi password baru tidak sama.', true);
      return;
    }
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: f.currentPassword.value, newPassword: f.newPassword.value })
      });
      f.reset();
      toast('Password diganti. Perangkat lain yang memakai akun ini perlu login ulang.');
    } catch (err) {
      toast(err.message, true);
    }
  });
  document.getElementById('addUserForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      const res = await api('/api/auth/users', {
        method: 'POST',
        body: JSON.stringify({ username: f.username.value.trim(), password: f.password.value })
      });
      renderUserList(res.users);
      toast(`Pengguna "${f.username.value.trim()}" ditambahkan.`);
      f.reset();
    } catch (err) {
      toast(err.message, true);
    }
  });
  document.getElementById('userList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-delete-user]');
    if (!b) return;
    const name = b.dataset.deleteUser;
    if (!confirm(`Hapus pengguna "${name}"? Ia tidak bisa login lagi.`)) return;
    try {
      const res = await api(`/api/auth/users/${encodeURIComponent(name)}`, { method: 'DELETE' });
      renderUserList(res.users);
      toast(`Pengguna "${name}" dihapus.`);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

/* ---------------- EVENT BINDINGS ---------------- */
document.addEventListener('DOMContentLoaded', async () => {
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab === 'scanner') state.singleLabelId = null;
      switchTab(btn.dataset.tab);
      renderAll();
      window.scrollTo({ top: 0 });
    });
  });
  document.getElementById('btnSidebarToggle').addEventListener('click', () => {
    setSidebarOpen(!document.getElementById('sidebar').classList.contains('is-open'));
  });
  document.getElementById('sidebarScrim').addEventListener('click', () => setSidebarOpen(false));

  document.getElementById('todayDateInput').addEventListener('change', (e) => {
    e.target.dataset.userEdited = '1';
    state.todayDate = e.target.value || '2026-11-26';
    renderAll();
  });
  document.getElementById('refDateInput').addEventListener('change', (e) => {
    e.target.dataset.userEdited = '1';
    state.refDate = e.target.value || '2026-12-31';
    renderAll();
  });

  document.getElementById('btnAddEquipment').addEventListener('click', () => openFormModal(null));
  document.getElementById('btnQuickScan').addEventListener('click', () => {
    state.singleLabelId = null;
    switchTab('scanner');
    document.getElementById('scanCodeInput').focus();
  });
  document.getElementById('btnOpenImport').addEventListener('click', () => {
    document.querySelectorAll('details.menu[open]').forEach(d => d.removeAttribute('open'));
    resetImportModal(true);
    openModal('importModal');
  });
  document.getElementById('btnPrintReport').addEventListener('click', () => {
    document.body.classList.remove('print-labels-mode');
    switchTab('report');
    setTimeout(() => window.print(), 150);
  });
  document.getElementById('btnTriggerPrint').addEventListener('click', () => {
    document.body.classList.remove('print-labels-mode');
    window.print();
  });
  document.getElementById('btnPrintLabels').addEventListener('click', () => {
    document.body.classList.add('print-labels-mode');
    window.print();
    setTimeout(() => document.body.classList.remove('print-labels-mode'), 500);
  });
  document.getElementById('btnViewAllOutdate').addEventListener('click', () => {
    jumpToEquipmentWithFilter({ status: 'outdate' });
  });

  // Table filters
  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.filters.search = e.target.value;
    state.page = 1;
    renderAll();
  });

  for (const [elId, key] of [
    ['filterStatus', 'status'],
    ['filterCondition', 'condition'],
    ['filterTag', 'tag'],
    ['filterCostcode', 'costcode'],
    ['filterPosition', 'position'],
    ['filterVendor', 'vendor'],
    ['filterFreq', 'freq']
  ]) {
    document.getElementById(elId).addEventListener('change', (e) => {
      state.filters[key] = e.target.value;
      state.page = 1;
      renderAll();
    });
  }

  document.getElementById('btnClearFilters').addEventListener('click', () => jumpToEquipmentWithFilter({}));

  document.getElementById('pageSizeSelect').addEventListener('change', (e) => {
    state.pageSize = Number(e.target.value);
    state.page = 1;
    renderAll();
  });

  document.querySelectorAll('#equipmentTable th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sort.key === key) state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
      else { state.sort.key = key; state.sort.dir = 'asc'; }
      renderAll();
    });
  });

  // Scanner controls
  document.getElementById('btnDoLookup').addEventListener('click', () => {
    performCodeLookup(document.getElementById('scanCodeInput').value);
  });
  document.getElementById('scanCodeInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      performCodeLookup(e.target.value);
    }
  });
  document.getElementById('btnToggleCamera').addEventListener('click', startCameraScanner);
  document.getElementById('btnStopCamera').addEventListener('click', stopCameraScanner);
  document.getElementById('labelBatchCostcode').addEventListener('change', (e) => {
    state.singleLabelId = null;
    state.labelBatchCostcode = e.target.value;
    renderAll();
  });

  // Planner segmented controls
  document.querySelectorAll('.seg-btn[data-planner]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.plannerMode = btn.dataset.planner;
      state.calSelectedDay = null;
      renderAll();
    });
  });
  document.getElementById('plannerVendorSelect').addEventListener('change', (e) => {
    state.plannerVendor = e.target.value;
    state.calSelectedDay = null;
    renderAll();
  });
  document.getElementById('tab-planner').addEventListener('click', (e) => {
    const pick = e.target.closest('[data-vendor-pick]');
    if (!pick) return;
    state.plannerVendor = state.plannerVendor === pick.dataset.vendorPick ? '' : pick.dataset.vendorPick;
    renderAll();
  });
  document.getElementById('plannerOnlyActionable').addEventListener('change', (e) => {
    state.plannerOnlyActionable = e.target.checked;
    renderAll();
  });

  document.getElementById('plannerContent').addEventListener('click', (e) => {
    const nav = e.target.closest('[data-cal-nav]');
    if (nav) {
      state.calMonth = shiftMonth(state.calMonth || state.todayDate.slice(0, 7), Number(nav.dataset.calNav));
      state.calSelectedDay = null;
      renderAll();
      return;
    }
    const jump = e.target.closest('[data-cal-jump]');
    if (jump) {
      state.calMonth = jump.dataset.calJump;
      state.calSelectedDay = null;
      renderAll();
      return;
    }
    if (e.target.closest('[data-cal-today]')) {
      state.calMonth = state.todayDate.slice(0, 7);
      state.calSelectedDay = null;
      renderAll();
      return;
    }
    if (e.target.closest('[data-cal-clear]')) {
      state.calSelectedDay = null;
      renderAll();
      return;
    }
    if (e.target.closest('[data-cal-backlog]')) {
      jumpToEquipmentWithFilter({ status: 'outdate' });
      return;
    }
    const day = e.target.closest('[data-cal-day]');
    if (day) {
      state.calSelectedDay = state.calSelectedDay === day.dataset.calDay ? null : day.dataset.calDay;
      renderAll();
      if (state.calSelectedDay && window.matchMedia('(max-width: 1100px)').matches) {
        document.querySelector('.cal-side')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  });

  document.getElementById('btnSaveTags').addEventListener('click', async () => {
    const id = state.tagModalId;
    if (!id || !modalTagEditor) return;
    const tags = modalTagEditor.getTags();
    const saved = await updateEquipmentFields(id, { tags }, 'Tag analisis disimpan.');
    if (saved) closeModal('tagModal');
  });

  const eqForm = document.getElementById('equipmentForm');
  eqForm.elements.frekuensiKalibrasi.addEventListener('change', autoFillPlannedDate);
  eqForm.elements.lastCalibrationDate.addEventListener('change', autoFillPlannedDate);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('sidebar').classList.contains('is-open')) {
      setSidebarOpen(false);
      return;
    }
    const pop = document.getElementById('conditionPopover');
    if (!pop.hidden) {
      closeConditionPopover();
      return;
    }
    const open = [...document.querySelectorAll('.modal-backdrop')].filter(m => !m.hidden).pop();
    if (open) closeModal(open.id);
  });
  window.addEventListener('scroll', closeConditionPopover, { passive: true });
  window.addEventListener('resize', closeConditionPopover);

  // Report filters
  document.getElementById('reportFilterStatus').addEventListener('change', (e) => {
    state.reportStatus = e.target.value;
    renderAll();
  });
  document.getElementById('reportFilterCostcode').addEventListener('change', (e) => {
    state.reportCostcode = e.target.value;
    renderAll();
  });

  // Delegated actions & tag clicks
  document.body.addEventListener('click', (e) => {
    const setCond = e.target.closest('[data-set-condition]');
    if (setCond) {
      const id = document.getElementById('conditionPopover').dataset.id;
      const cond = setCond.dataset.setCondition;
      closeConditionPopover();
      const eq = state.equipment.find(x => x.id === id);
      if (eq && (eq.condition || 'Baik') !== cond) {
        openConditionNoteModal(id, cond);
      }
      return;
    }
    if (!e.target.closest('#conditionPopover') && !e.target.closest('[data-action="cond-menu"]')) {
      closeConditionPopover();
    }
    if (!e.target.closest('details.menu')) {
      document.querySelectorAll('details.menu[open]').forEach(d => d.removeAttribute('open'));
    }

    const tagBtn = e.target.closest('[data-tag-click]');
    if (tagBtn) {
      const clickedTag = tagBtn.dataset.tagClick;
      const nextTag = state.filters.tag === clickedTag ? 'all' : clickedTag;
      document.querySelectorAll('.modal-backdrop').forEach(m => { m.hidden = true; });
      syncBodyScrollLock();
      jumpToEquipmentWithFilter({ tag: nextTag });
      return;
    }

    const closeId = e.target.closest('[data-close]')?.dataset.close;
    if (closeId) {
      closeModal(closeId);
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    const id = actionEl.dataset.id;

    if (action === 'cond-menu') {
      openConditionPopover(actionEl, id);
      return;
    }
    if (action === 'tags') {
      openTagModal(id);
      return;
    }
    if (action === 'pm') {
      openPmModal(id);
      return;
    }
    if (action === 'detail') openDetailModal(id);
    else if (action === 'edit') {
      closeModal('detailModal');
      const eq = state.equipment.find(x => x.id === id);
      if (eq) openFormModal(eq);
    } else if (action === 'calibrate') {
      closeModal('detailModal');
      openCalibrateModal(id);
    } else if (action === 'qr') {
      closeModal('detailModal');
      state.singleLabelId = id;
      const eq = state.equipment.find(x => x.id === id);
      const code = eq ? (eq.scanCode || eq.internalNo || eq.id) : id;
      document.getElementById('scanCodeInput').value = code;
      switchTab('scanner');
      renderAll();
      performCodeLookup(code);
    } else if (action === 'delete') {
      deleteEquipment(id);
    }
  });

  document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });

  document.getElementById('pmForm').addEventListener('submit', submitPmForm);
  document.getElementById('conditionNoteForm').addEventListener('submit', submitConditionNote);

  // Upload handlers inside Form Modal
  document.getElementById('photoFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const up = await uploadFile('photo', file);
      document.getElementById('formPhotoUrl').value = up.url;
      updatePhotoPreview(up.url);
      toast('Foto alat berhasil diunggah.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('btnClearPhoto').addEventListener('click', () => {
    document.getElementById('formPhotoUrl').value = '';
    document.getElementById('photoFileInput').value = '';
    updatePhotoPreview('');
  });

  document.getElementById('formCertFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const up = await uploadFile('certificate', file);
      document.getElementById('formCertFileUrl').value = up.url;
      if (!document.getElementById('formNoCertInput').value.trim()) {
        document.getElementById('formNoCertInput').value = up.filename;
      }
      document.getElementById('formCertFileStatus').textContent = `Terunggah: ${up.filename}`;
      toast('File sertifikat berhasil diunggah.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Upload handler inside Calibrate Modal
  document.getElementById('calCertFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const up = await uploadFile('certificate', file);
      document.getElementById('calCertFileUrl').value = up.url;
      if (!document.getElementById('calNoCertInput').value.trim()) {
        document.getElementById('calNoCertInput').value = up.filename;
      }
      document.getElementById('calCertFileStatus').textContent = `Terunggah: ${up.filename}`;
      toast('File sertifikat kalibrasi diunggah.');
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Submit Equipment Form (Add / Edit)
  document.getElementById('equipmentForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    document.getElementById('formTagsHidden').value = formTagEditor ? formTagEditor.getTags().join('|') : '';
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    const id = payload.id;
    delete payload.id;

    try {
      if (id) {
        await api(`/api/equipment/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
        toast('Data instrumen diperbarui.');
      } else {
        await api('/api/equipment', { method: 'POST', body: JSON.stringify(payload) });
        toast('Instrumen baru ditambahkan.');
      }
      closeModal('formModal');
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Submit Calibrate Form
  document.getElementById('calibrateForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    const id = payload.equipmentId;
    delete payload.equipmentId;

    try {
      await api(`/api/equipment/${encodeURIComponent(id)}/calibrate`, { method: 'POST', body: JSON.stringify(payload) });
      closeModal('calibrateModal');
      toast('Hasil kalibrasi disimpan & jadwal diperbarui!');
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Import / update from Excel
  bindImportModal();
  bindCertBulkModal();
  bindAccount();

  // Edit Meta
  document.getElementById('btnEditMeta').addEventListener('click', () => {
    const form = document.getElementById('metaForm');
    for (const k of ['title', 'scheduleYear', 'locationDate', 'createdByName', 'createdByRole', 'approvedByName', 'approvedByRole']) {
      if (form.elements[k]) form.elements[k].value = state.meta[k] || '';
    }
    openModal('metaModal');
  });

  document.getElementById('metaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    try {
      await api('/api/meta', { method: 'PUT', body: JSON.stringify(payload) });
      closeModal('metaModal');
      toast('Metadata laporan diperbarui.');
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('btnResetDemo').addEventListener('click', async () => {
    if (!confirm('Kembalikan seluruh database ke data CSV awal?')) return;
    try {
      await api('/api/reset', { method: 'POST' });
      toast('Database dikembalikan ke data CSV awal.');
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
    }
  });

  try {
    await loadAndRender();
    // Deep-link support for phone QR scan: /?code=...
    const urlCode = new URLSearchParams(location.search).get('code');
    if (urlCode) {
      document.getElementById('scanCodeInput').value = urlCode;
      switchTab('scanner');
      await performCodeLookup(urlCode);
    } else {
      performCodeLookup('');
    }
  } catch (err) {
    toast(err.message, true);
  }
});
