import {
  computeEquipmentStatus,
  computeCalibrationProgress,
  detectAnomalies,
  parseFrequencyYears,
  addYearsToIso,
  isIsoDate
} from '/statusEngine.mjs';
import { generateQrSvg, generateCode39Svg } from '/qrCode.mjs';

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
  plannerMode: 'vendor',
  plannerOnlyActionable: true,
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
  broken: 3,
  not_ok: 4,
  new: 5,
  unscheduled: 6,
  valid: 7,
  daily: 8,
  lifetime: 9,
  inactive: 10
};

const COSTCODE_LABELS = {
  '106': '106 — PVT',
  '107': '107 — PETCHEM',
  '108': '108 — Geoscience',
  '110': '110 — OCM'
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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
  return `${host}/?code=${encodeURIComponent(code)}`;
}

function enrichEquipment() {
  return state.equipment.map((item) => ({
    ...item,
    statusObj: computeEquipmentStatus(item, state.refDate, state.todayDate),
    progressObj: computeCalibrationProgress(item, state.todayDate)
  }));
}

function statusPillHtml(statusObj) {
  const map = {
    success: 'pill-success',
    warning: 'pill-warning',
    danger: 'pill-danger',
    info: 'pill-info',
    muted: 'pill-muted',
    critical: 'pill-critical'
  };
  const cls = map[statusObj.severity] || 'pill-muted';
  let suffix = '';
  if (typeof statusObj.daysLeft === 'number') {
    if (statusObj.daysLeft < 0) suffix = ` (${Math.abs(statusObj.daysLeft)} hr lalu)`;
    else if (statusObj.daysLeft <= 60) suffix = ` (${statusObj.daysLeft} hr lagi)`;
  }
  return `<span class="pill ${cls}">${esc(statusObj.label)}${esc(suffix)}</span>`;
}

function conditionPillHtml(cond) {
  const c = (cond || 'Baik').trim();
  const low = c.toLowerCase();
  let cls = 'cond-baik';
  if (low.includes('rusak') || low.includes('pecah')) cls = 'cond-rusak';
  else if (low.includes('perawatan') || low.includes('kalibrasi')) cls = 'cond-perawatan';
  else if (low.includes('tidak aktif')) cls = 'cond-nonaktif';
  return `<span class="cond-pill ${cls}">${esc(c)}</span>`;
}

function validityBarHtml(progressObj) {
  const isExpired = progressObj.state === 'expired';
  const widthPct = progressObj.applicable ? progressObj.percent : 0;
  return `
    <div class="validity-wrap" title="${esc(progressObj.text)}">
      <div class="validity-track ${isExpired ? 'is-expired' : ''}">
        <div class="validity-fill" style="width:${widthPct}%;background:${progressObj.color}"></div>
      </div>
      <div class="validity-meta" style="color:${progressObj.color}">${esc(progressObj.text)}</div>
    </div>
  `;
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

function tagsHtml(tags, interactive = true) {
  if (!Array.isArray(tags) || tags.length === 0) return '';
  return `<div class="tag-list">
    ${tags.map(t => interactive
      ? `<button type="button" class="tag-chip ${state.filters.tag === t ? 'active' : ''}" data-tag-click="${esc(t)}">#${esc(t)}</button>`
      : `<span class="tag-chip">#${esc(t)}</span>`
    ).join('')}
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
  const freqs = new Set();
  const tagCounts = new Map();

  for (const eq of state.equipment) {
    if (eq.costcode) costcodes.add(eq.costcode);
    if (eq.position) positions.add(eq.position);
    if (eq.pilihanVendor) vendors.add(eq.pilihanVendor);
    if (eq.vendor) vendors.add(eq.vendor);
    if (eq.frekuensiKalibrasi) freqs.add(eq.frekuensiKalibrasi);
    for (const t of eq.tags || []) {
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
  }

  const fillSelect = (id, allLabel, values, labelFn) => {
    const sel = document.getElementById(id);
    const current = sel.value;
    sel.innerHTML = `<option value="all">${allLabel}</option>` +
      Array.from(values)
        .sort((a, b) => a.localeCompare(b))
        .map((v) => `<option value="${esc(v)}">${esc(labelFn ? labelFn(v) : v)}</option>`)
        .join('');
    if ([...values].includes(current)) sel.value = current;
  };

  fillSelect('filterTag', 'Semua Tags Pengujian', new Set(tagCounts.keys()), (v) => `#${v} (${tagCounts.get(v)})`);
  fillSelect('filterCostcode', 'Semua Costcode', costcodes, (v) => COSTCODE_LABELS[v] || v);
  fillSelect('filterPosition', 'Semua Posisi / Lab', positions);
  fillSelect('filterVendor', 'Semua Pilihan Vendor', vendors);
  fillSelect('filterFreq', 'Semua Frekuensi', freqs);
  fillSelect('reportFilterCostcode', 'Semua Costcode', costcodes, (v) => COSTCODE_LABELS[v] || v);
  fillSelect('labelBatchCostcode', 'Pilih Batch (20 alat teratas)', costcodes, (v) => `Stiker Costcode ${COSTCODE_LABELS[v] || v}`);

  // Tag cloud quick chips (top 14 tags)
  const topTags = Array.from(tagCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 14);
  document.getElementById('tagCloudBar').innerHTML = topTags.length === 0
    ? ''
    : `<span class="tag-cloud-label">Filter cepat Tags:</span>` +
      topTags.map(([t, cnt]) => `<button type="button" class="tag-chip ${state.filters.tag === t ? 'active' : ''}" data-tag-click="${esc(t)}">#${esc(t)} (${cnt})</button>`).join('');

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
    { label: 'Terkalibrasi / Valid', value: counts.valid, color: '#059669', filter: 'valid' },
    { label: 'Needs Calibrate (Outdate)', value: counts.outdate, color: '#dc2626', filter: 'outdate' },
    { label: 'Needs Calibrate (Due)', value: counts.due, color: '#E6AF2E', filter: 'due' },
    { label: 'Lifetime & Daily Check', value: counts.lifetimeDaily, color: '#282F44', filter: 'lifetime' },
    { label: 'Rusak / Baru / Non-aktif', value: counts.other, color: '#646c82', filter: 'broken' }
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
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="#e2e8f0" stroke-width="22" />
        ${circles}
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" font-size="22" font-weight="800" fill="#0f172a">${counts.total}</text>
        <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="11" fill="#64748b">Instrumen</text>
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
    { label: 'Backlog < ' + todayYm, count: backlogOutdate, color: '#dc2626' },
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
        <rect x="${x}" y="${y}" width="${bw}" height="${Math.max(bh, 2)}" rx="4" fill="${b.color}" opacity="0.9"></rect>
        <text x="${x + bw / 2}" y="${y - 6}" text-anchor="middle" font-size="11" font-weight="700" fill="#0f172a">${b.count}</text>
        <text x="${x + bw / 2}" y="${chartH - 14}" text-anchor="middle" font-size="10" fill="#475569">${esc(i === 0 ? 'Outdate' : b.label)}</text>
      </g>
    `;
  }).join('');

  document.getElementById('chartMonthlyTimeline').innerHTML = `
    <div style="overflow-x:auto">
      <svg width="${chartW}" height="${chartH}" viewBox="0 0 ${chartW} ${chartH}" role="img" aria-label="Jadwal Kalibrasi Bulanan">
        <line x1="16" y1="${padTop + usableH}" x2="${chartW - 16}" y2="${padTop + usableH}" stroke="#cbd5e1" stroke-width="1" />
        ${svgBars}
      </svg>
    </div>
    <div style="display:flex;gap:16px;font-size:0.78rem;color:var(--ink-muted);margin-top:6px;">
      <span><strong style="color:#dc2626">&#9632;</strong> Backlog Terlambat</span>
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
          ${tagsHtml(eq.tags, true)}
        </td>
        <td>
          ${conditionPillHtml(eq.condition)}
          <div class="cell-title" style="margin-top:4px">${esc(eq.position || '-')}</div>
          <div class="cell-sub">CC: ${esc(eq.costcode || '-')} · ${esc(eq.frekuensiKalibrasi || '-')}</div>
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
          <div class="row-actions">
            <button class="btn btn-secondary btn-xs" data-action="detail" data-id="${esc(eq.id)}">Detail/PM</button>
            <button class="btn btn-primary btn-xs" data-action="calibrate" data-id="${esc(eq.id)}">Kalibrasi</button>
            <button class="btn btn-ghost btn-xs" data-action="qr" data-id="${esc(eq.id)}" title="Lihat QR / Barcode">QR</button>
            <button class="btn btn-ghost btn-xs" data-action="edit" data-id="${esc(eq.id)}">Edit</button>
            <button class="btn btn-danger-ghost btn-xs" data-action="delete" data-id="${esc(eq.id)}">Hapus</button>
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
            ${conditionPillHtml(eq.condition)}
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

        ${tagsHtml(eq.tags, true)}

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

/* ---------------- PLANNER (VENDOR / MONTH) ---------------- */
function renderPlanner(enriched) {
  const items = state.plannerOnlyActionable
    ? enriched.filter(e => ['outdate', 'due', 'new', 'unscheduled', 'not_ok'].includes(e.statusObj.code))
    : enriched;

  const groups = new Map();
  for (const e of items) {
    let key;
    if (state.plannerMode === 'vendor') {
      key = e.pilihanVendor || e.vendor || 'Vendor Belum Ditentukan';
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

  const container = document.getElementById('plannerContent');
  if (sortedGroups.length === 0) {
    container.innerHTML = '<div class="card card-body">Tidak ada item untuk ditampilkan.</div>';
    return;
  }

  container.innerHTML = sortedGroups.map(([groupName, groupItems]) => {
    const outCount = groupItems.filter(x => x.statusObj.code === 'outdate').length;
    const dueCount = groupItems.filter(x => x.statusObj.code === 'due').length;
    return `
      <div class="planner-card">
        <div class="planner-card-head">
          <div>
            <div class="planner-card-title">${esc(groupName)}</div>
            <div class="card-sub">${groupItems.length} alat · ${outCount} outdate · ${dueCount} due</div>
          </div>
          <button class="btn btn-secondary btn-xs" data-copy-group="${esc(groupName)}">Salin Daftar</button>
        </div>
        <div class="planner-card-list">
          ${groupItems.map(item => `
            <div class="planner-item">
              <div style="min-width:0">
                <div class="cell-title">${esc(item.itemName)} ${item.brand ? `(${esc(item.brand)})` : ''}</div>
                <div class="cell-sub">${esc(item.internalNo || item.serialNo || item.id)} · CC ${esc(item.costcode || '-')} · Plan: ${esc(item.plannedCalibrationDate || '-')}</div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
                ${statusPillHtml(item.statusObj)}
                <button class="btn btn-primary btn-xs" data-action="calibrate" data-id="${esc(item.id)}">Catat</button>
              </div>
            </div>
          `).join('')}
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
function openModal(id) {
  document.getElementById(id).hidden = false;
}

function closeModal(id) {
  document.getElementById(id).hidden = true;
}

function openDetailModal(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;
  const statusObj = computeEquipmentStatus(eq, state.refDate, state.todayDate);
  const progressObj = computeCalibrationProgress(eq, state.todayDate);
  const itemHistory = state.history.filter(h => h.equipmentId === id);
  const pmFiles = eq.pmFiles || [];
  const scanUrl = getScanUrlForEquipment(eq);

  document.getElementById('detailModalTitle').textContent = `${eq.itemName}${eq.brand ? ` — ${eq.brand}` : ''}`;
  document.getElementById('detailModalSub').textContent = `${eq.id} · Scan Code: ${eq.scanCode || eq.internalNo || eq.id} · Costcode: ${eq.costcode || '-'}`;

  document.getElementById('detailModalBody').innerHTML = `
    <div class="detail-hero">
      <div>
        ${eq.photoUrl
          ? `<img src="${esc(eq.photoUrl)}" alt="${esc(eq.itemName)}" style="width:140px;height:140px;object-fit:cover;border-radius:8px;border:1px solid var(--border)" />`
          : `<div style="width:140px;height:140px;border-radius:8px;border:1px dashed var(--border-strong);display:grid;place-items:center;color:var(--ink-muted);font-size:0.78rem;text-align:center">Belum ada foto alat</div>`}
      </div>
      <div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          ${conditionPillHtml(eq.condition)}
          ${statusPillHtml(statusObj)}
        </div>
        <div class="detail-label">Sisa Masa Berlaku Kalibrasi</div>
        ${validityBarHtml(progressObj)}
        ${tagsHtml(eq.tags, false)}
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
      <div class="detail-field"><div class="detail-label">Costcode &amp; Frekuensi</div><div class="detail-val">${esc(eq.costcode || '-')} · ${esc(eq.frekuensiKalibrasi || '-')}</div></div>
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
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong style="font-size:0.9rem;">File Preventive Maintenance (PM) (${pmFiles.length})</strong>
      </div>
      <form id="pmUploadForm" class="pm-upload-form">
        <label style="font-size:0.76rem;font-weight:600">
          <span>Judul / Keterangan PM</span>
          <input type="text" id="pmTitleInput" placeholder="Contoh: PM Q4 2026 - Pembersihan Lensa" required style="width:100%;padding:6px 8px;border:1px solid var(--border-strong);border-radius:6px;margin-top:3px;" />
        </label>
        <label style="font-size:0.76rem;font-weight:600">
          <span>Tanggal PM</span>
          <input type="date" id="pmDateInput" value="${esc(state.todayDate)}" required style="width:100%;padding:6px 8px;border:1px solid var(--border-strong);border-radius:6px;margin-top:3px;" />
        </label>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <input type="file" id="pmFileInput" accept=".pdf,image/*,.doc,.docx,.xls,.xlsx" required style="max-width:210px;font-size:0.76rem;" />
          <button type="submit" class="btn btn-primary btn-xs">Upload PM</button>
        </div>
      </form>
      <div class="pm-list">
        ${pmFiles.length === 0
          ? '<p class="card-sub">Belum ada dokumen PM terunggah untuk alat ini.</p>'
          : pmFiles.map(pm => `
            <div class="pm-item">
              <div>
                <strong>${esc(pm.title)}</strong>
                <div class="cell-sub">${esc(pm.date)} · ${esc(pm.filename)}</div>
              </div>
              <div class="row-actions">
                <a class="btn btn-secondary btn-xs" href="${esc(pm.url)}" target="_blank" rel="noopener">Buka File</a>
                <button type="button" class="btn btn-danger-ghost btn-xs" data-del-pm="${esc(pm.id)}" data-eq="${esc(eq.id)}">Hapus</button>
              </div>
            </div>
          `).join('')}
      </div>
    </div>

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

  // Bind PM upload inside detail modal
  document.getElementById('pmUploadForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const file = document.getElementById('pmFileInput').files?.[0];
    const title = document.getElementById('pmTitleInput').value.trim();
    const date = document.getElementById('pmDateInput').value;
    if (!file) return;
    try {
      const uploaded = await uploadFile('pm', file);
      await api(`/api/equipment/${encodeURIComponent(eq.id)}/pm`, {
        method: 'POST',
        body: JSON.stringify({
          title: title || uploaded.filename,
          date,
          filename: uploaded.filename,
          url: uploaded.url,
          size: uploaded.size
        })
      });
      toast('File PM berhasil diunggah!');
      await loadAndRender();
      openDetailModal(eq.id);
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('detailModalBody').querySelectorAll('[data-del-pm]').forEach(btn => {
    btn.addEventListener('click', async () => {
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
    <button class="btn btn-primary" data-action="calibrate" data-id="${esc(eq.id)}">Catat Kalibrasi Baru</button>
  `;

  openModal('detailModal');
}

function updatePhotoPreview(url) {
  const box = document.getElementById('formPhotoPreview');
  box.innerHTML = url ? `<img src="${esc(url)}" alt="Preview Foto Alat" />` : '<span>Belum ada foto</span>';
}

function openFormModal(eq = null) {
  const form = document.getElementById('equipmentForm');
  form.reset();
  document.getElementById('formModalTitle').textContent = eq ? `Edit Instrumen (${eq.id})` : 'Tambah Instrumen Baru';

  const fields = [
    'id', 'itemName', 'brand', 'serialNo', 'internalNo', 'scanCode', 'condition', 'analisis',
    'range', 'calibrationPoint', 'position', 'costcode', 'frekuensiKalibrasi',
    'lastCalibrationDate', 'plannedCalibrationDate', 'vendor', 'pilihanVendor',
    'noCertificate', 'photoUrl', 'certificateFileUrl', 'notes'
  ];
  for (const f of fields) {
    if (form.elements[f]) {
      form.elements[f].value = eq ? (eq[f] || '') : (f === 'condition' ? 'Baik' : '');
    }
  }
  form.elements.tags.value = eq && Array.isArray(eq.tags) ? eq.tags.join(', ') : '';
  updatePhotoPreview(eq?.photoUrl || '');
  document.getElementById('formCertFileStatus').textContent = eq?.certificateFileUrl
    ? `Terunggah: ${eq.noCertificate || eq.certificateFileUrl}`
    : 'Belum ada file terunggah';

  openModal('formModal');
}

function openCalibrateModal(id) {
  const eq = state.equipment.find(x => x.id === id);
  if (!eq) return;

  const form = document.getElementById('calibrateForm');
  form.reset();
  form.elements.equipmentId.value = eq.id;
  form.elements.certificateFileUrl.value = '';
  document.getElementById('calCertFileStatus').textContent = 'Pilih PDF / gambar sertifikat';
  document.getElementById('calModalSub').textContent = `${eq.itemName} (${eq.internalNo || eq.serialNo || eq.id}) · Frekuensi: ${eq.frekuensiKalibrasi || '-'}`;

  form.elements.calibrationDate.value = state.todayDate;
  form.elements.vendor.value = eq.pilihanVendor || eq.vendor || '';

  const updateNext = () => {
    const d = form.elements.calibrationDate.value;
    const yrs = parseFrequencyYears(eq.frekuensiKalibrasi);
    if (yrs === 'lifetime') form.elements.plannedNextDate.value = 'Lifetime';
    else if (typeof yrs === 'number' && isIsoDate(d)) form.elements.plannedNextDate.value = addYearsToIso(d, yrs);
    else form.elements.plannedNextDate.value = '';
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

/* ---------------- EVENT BINDINGS ---------------- */
document.addEventListener('DOMContentLoaded', async () => {
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab === 'scanner') state.singleLabelId = null;
      switchTab(btn.dataset.tab);
      renderAll();
    });
  });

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
  document.getElementById('btnOpenImport').addEventListener('click', () => openModal('importModal'));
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
      document.querySelectorAll('.seg-btn[data-planner]').forEach(b => b.classList.toggle('active', b === btn));
      renderAll();
    });
  });
  document.getElementById('plannerOnlyActionable').addEventListener('change', (e) => {
    state.plannerOnlyActionable = e.target.checked;
    renderAll();
  });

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
    const tagBtn = e.target.closest('[data-tag-click]');
    if (tagBtn) {
      const clickedTag = tagBtn.dataset.tagClick;
      const nextTag = state.filters.tag === clickedTag ? 'all' : clickedTag;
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
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });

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

  // Import CSV
  document.getElementById('csvFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    document.getElementById('csvTextInput').value = await file.text();
  });

  document.getElementById('importForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const csvText = document.getElementById('csvTextInput').value;
    const mode = document.getElementById('importModeSelect').value;
    try {
      const res = await api('/api/import-csv', { method: 'POST', body: JSON.stringify({ csvText, mode }) });
      closeModal('importModal');
      toast(`Berhasil mengimpor ${res.importedCount} instrumen.`);
      await loadAndRender();
    } catch (err) {
      toast(err.message, true);
    }
  });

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
