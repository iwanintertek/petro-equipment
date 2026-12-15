import {
  computeEquipmentStatus,
  computeCalibrationProgress,
  computeNextCalibrationDate,
  CONDITION_OPTIONS,
  FREQUENCY_OPTIONS
} from './statusEngine.mjs';
import {
  esc,
  conditionClass,
  statusPillHtml,
  validityBarHtml,
  createTagEditor,
  tagsByPopularity,
  todayIso,
  redirectIfUnauthorized
} from './ui-shared.js';

const RECENT_KEY = 'petro-m-recent';
const RECENT_MAX = 10;

const m = {
  meta: {},
  equipment: [],
  history: [],
  todayDate: todayIso(),
  refDate: todayIso(),
  loaded: false,
  view: 'scan',
  search: '',
  searchTag: '',
  dueTab: 'outdate',
  lookupResults: null,
  // scanner
  stream: null,
  detector: null,
  scanning: false,
  scanTimer: null,
  torchOn: false,
  tagEditor: null,
  pendingCondition: ''
};

const $ = (id) => document.getElementById(id);

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = `toast${isError ? ' toast-error' : ''}`;
  el.textContent = msg;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3000);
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

async function uploadFile(category, file, filename = file.name) {
  const res = await fetch(`/api/upload?category=${encodeURIComponent(category)}&filename=${encodeURIComponent(filename)}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file
  });
  if (redirectIfUnauthorized(res)) throw new Error('Sesi berakhir, silakan login kembali.');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Gagal mengunggah file.');
  return data;
}

/** Shrinks a phone photo (often 4–12 MB) to max 1600px JPEG before upload. Falls back to the original. */
async function shrinkImage(file, maxSide = 1600) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5 * 1024 * 1024) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

async function uploadPhoto(file) {
  const small = await shrinkImage(file);
  const base = (file.name || 'foto').replace(/\.[^.]+$/, '') || 'foto';
  return uploadFile('photo', small, small === file ? (file.name || 'foto.jpg') : `${base}.jpg`);
}

function formatDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso || '-';
  return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function statusOf(eq) {
  return computeEquipmentStatus(eq, m.refDate, m.todayDate);
}

function findById(id) {
  return m.equipment.find(e => e.id === id);
}

/* ---------------- Data ---------------- */
async function loadData() {
  const data = await api('/api/data');
  m.meta = data.meta || {};
  m.equipment = data.equipment || [];
  m.history = data.history || [];
  // Field checks use the real current date; the cutoff follows the schedule set on desktop.
  m.todayDate = todayIso();
  const ref = m.meta.referenceDate;
  m.refDate = ref && ref >= m.todayDate ? ref : m.todayDate;
  m.loaded = true;
}

/* ---------------- Recent ---------------- */
function getRecent() {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
  } catch {
    return [];
  }
}

function pushRecent(id) {
  const list = getRecent().filter(x => x !== id);
  list.unshift(id);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
}

/* ---------------- Rendering helpers ---------------- */
function thumb(eq) {
  return eq.photoUrl
    ? `<img src="${esc(eq.photoUrl)}" alt="" class="m-thumb" loading="lazy" />`
    : `<div class="m-thumb m-thumb-empty"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 3h6"/><path d="M10 3v6l-4.5 7.8A2 2 0 0 0 7.2 20h9.6a2 2 0 0 0 1.7-3.2L14 9V3"/></svg></div>`;
}

function rowHtml(eq) {
  const st = statusOf(eq);
  return `
    <a class="m-row" href="#/item/${encodeURIComponent(eq.id)}">
      ${thumb(eq)}
      <div class="m-row-main">
        <div class="m-row-title">${esc(eq.itemName)}</div>
        <div class="m-row-sub">${esc(eq.internalNo || eq.id)}${eq.position ? ` · ${esc(eq.position)}` : ''}</div>
        <div class="m-row-pills">
          <span class="cond-pill ${conditionClass(eq.condition)}"><span class="cond-dot"></span>${esc(eq.condition || 'Baik')}</span>
          ${statusPillHtml(st, { compact: true })}
        </div>
      </div>
      <svg class="m-row-chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
    </a>`;
}

function emptyHtml(text) {
  return `<div class="m-empty">${esc(text)}</div>`;
}

/* ---------------- Views ---------------- */
function renderScanView() {
  const counts = { outdate: 0, due: 0, repair: 0, broken: 0 };
  for (const eq of m.equipment) {
    const c = statusOf(eq).code;
    if (c in counts) counts[c]++;
  }
  $('mStats').innerHTML = `
    <a class="m-stat tone-danger" href="#/due/outdate"><b>${counts.outdate}</b><span>Outdate</span></a>
    <a class="m-stat tone-warning" href="#/due/due"><b>${counts.due}</b><span>Jatuh tempo</span></a>
    <a class="m-stat tone-repair" href="#/due/repair"><b>${counts.repair}</b><span>Perbaikan</span></a>
    <a class="m-stat tone-critical" href="#/due/broken"><b>${counts.broken}</b><span>Rusak</span></a>`;

  const badge = $('mDueBadge');
  badge.hidden = counts.outdate === 0;
  badge.textContent = counts.outdate > 99 ? '99+' : String(counts.outdate);

  const recent = getRecent().map(findById).filter(Boolean);
  $('mRecentList').innerHTML = recent.length
    ? recent.map(rowHtml).join('')
    : emptyHtml('Belum ada alat yang dicek. Scan QR untuk memulai.');
  $('mClearRecent').hidden = recent.length === 0;
}

function renderSearchView() {
  const tags = tagsByPopularity(m.equipment).slice(0, 24);
  $('mTagScroller').innerHTML = tags.map(t =>
    `<button type="button" class="tag-chip ${m.searchTag === t ? 'active' : ''}" data-m-tag="${esc(t)}">#${esc(t)}</button>`
  ).join('');

  if (m.lookupResults) {
    $('mSearchMeta').innerHTML = `${m.lookupResults.length} alat cocok dengan kode yang di-scan · <button type="button" class="link-btn" data-clear-lookup>tutup</button>`;
    $('mSearchList').innerHTML = m.lookupResults.map(rowHtml).join('');
    return;
  }

  const q = m.search.trim().toLowerCase();
  if (!q && !m.searchTag) {
    $('mSearchMeta').textContent = 'Ketik kata kunci atau pilih tag analisis di atas untuk mencari alat.';
    $('mSearchList').innerHTML = '';
    return;
  }
  const results = m.equipment.filter(eq => {
    if (m.searchTag && !(eq.tags || []).includes(m.searchTag)) return false;
    if (!q) return true;
    const hay = [eq.id, eq.scanCode, eq.itemName, eq.brand, eq.serialNo, eq.internalNo, eq.analisis, eq.position, ...(eq.tags || [])]
      .join(' ').toLowerCase();
    return hay.includes(q);
  });
  const shown = results.slice(0, 60);
  $('mSearchMeta').textContent = results.length === 0
    ? 'Tidak ada alat yang cocok.'
    : `${results.length} alat ditemukan${m.searchTag ? ` untuk #${m.searchTag}` : ''}${results.length > shown.length ? ` · menampilkan ${shown.length} pertama` : ''}`;
  $('mSearchList').innerHTML = shown.map(rowHtml).join('');
}

function renderDueView() {
  document.querySelectorAll('#mDueSeg [data-due]').forEach(b => b.classList.toggle('is-active', b.dataset.due === m.dueTab));
  const list = m.equipment
    .map(eq => ({ eq, st: statusOf(eq) }))
    .filter(x => x.st.code === m.dueTab)
    .sort((a, b) => (a.st.daysLeft ?? 0) - (b.st.daysLeft ?? 0));
  const labels = { outdate: 'melewati masa berlaku', due: `jatuh tempo s/d ${m.refDate}`, repair: 'sedang dalam perbaikan', broken: 'berstatus rusak' };
  $('mDueMeta').textContent = `${list.length} alat ${labels[m.dueTab] || ''} · per ${m.todayDate}`;
  $('mDueList').innerHTML = list.length ? list.map(x => rowHtml(x.eq)).join('') : emptyHtml('Tidak ada alat pada kategori ini.');
}

function detailRow(label, value, mono = false) {
  return `<div class="m-kv"><span>${esc(label)}</span><strong class="${mono ? 'mono' : ''}">${esc(value || '-')}</strong></div>`;
}

function renderItemView(id) {
  const eq = findById(id);
  const host = $('view-item');
  if (!eq) {
    host.innerHTML = emptyHtml('Alat tidak ditemukan. Mungkin sudah dihapus.');
    return;
  }
  const st = statusOf(eq);
  const pr = computeCalibrationProgress(eq, m.todayDate);
  const hist = m.history.filter(h => h.equipmentId === id).slice(0, 5);
  const pm = eq.pmFiles || [];
  const condLog = eq.conditionLog || [];
  const cond = eq.condition || 'Baik';
  m.pendingCondition = '';
  // Saving a photo or condition re-renders this view; keep a PM form that is still being filled in.
  const openPm = $('mPmForm');
  const pmDraft = openPm && !openPm.hidden && openPm.dataset.eq === id ? openPm : null;

  $('mTitle').textContent = eq.itemName;
  $('mSub').textContent = eq.internalNo || eq.id;

  host.innerHTML = `
    <div class="m-item-hero has-photo ${eq.photoUrl ? '' : 'no-photo'}">
      ${eq.photoUrl
        ? `<img src="${esc(eq.photoUrl)}" alt="${esc(eq.itemName)}" data-m-view-photo />`
        : `<label class="m-hero-photo-empty" for="mItemPhotoInput">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3.5"/></svg>
            <span>Belum ada foto alat<br><b>Ketuk untuk menambah foto</b></span>
          </label>`}
      <div class="m-item-hero-text">
        <h2>${esc(eq.itemName)}</h2>
        <p>${esc(eq.brand || '-')} · <span class="mono">${esc(eq.internalNo || eq.id)}</span></p>
      </div>
      <label class="m-photo-btn" for="mItemPhotoInput" aria-label="${eq.photoUrl ? 'Ganti foto' : 'Tambah foto'}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3.5"/></svg>
        ${eq.photoUrl ? 'Ganti foto' : 'Tambah foto'}
      </label>
      <input type="file" id="mItemPhotoInput" accept="image/*" hidden />
    </div>

    <div class="m-card m-status-card tone-${st.severity}">
      <div class="m-card-row">
        <span class="m-label">Status kalibrasi</span>
        ${statusPillHtml(st)}
      </div>
      ${validityBarHtml(pr)}
      <div class="m-dates">
        <div><span>Kalibrasi terakhir</span><strong>${esc(eq.lastCalibrationDate || '-')}</strong></div>
        <div><span>Rencana berikutnya</span><strong>${esc(eq.plannedCalibrationDate || '-')}</strong></div>
        <div><span>Masa berlaku</span><strong>${esc(eq.frekuensiKalibrasi || '-')}</strong></div>
      </div>
    </div>

    <div class="m-card">
      <div class="m-label">Kondisi alat <small>— ketuk untuk mengubah</small></div>
      <div class="m-cond-seg">
        ${CONDITION_OPTIONS.map(c => `
          <button type="button" class="${conditionClass(c)} ${c === cond ? 'is-active' : ''}" data-m-cond="${esc(c)}">
            <span class="cond-dot"></span>${esc(c)}
          </button>`).join('')}
      </div>
      ${CONDITION_OPTIONS.includes(cond) ? '' : `<p class="m-note">Status saat ini: <strong>${esc(cond)}</strong></p>`}
      <form class="m-cond-note" id="mCondNote" hidden>
        <div class="m-cond-note-head" id="mCondNoteHead"></div>
        <textarea id="mCondNoteText" rows="3" placeholder="Catatan perubahan, mis. pompa bocor, menunggu sparepart"></textarea>
        <div class="m-cond-note-actions">
          <button type="button" class="m-btn m-btn-ghost" data-m-cond-cancel>Batal</button>
          <button type="submit" class="m-btn m-btn-dark">Simpan status</button>
        </div>
      </form>
      <button type="button" class="m-btn m-btn-primary m-btn-block m-pm-open" id="mPmOpen" data-m-pm-open>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L3 17.8V21h3.2l6.3-6.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.8-.7-.7-2.8z"/></svg>
        Catat Preventive Maintenance
      </button>
      <form class="m-cond-note" id="mPmForm" data-eq="${esc(eq.id)}" hidden>
        <div class="m-label">Catat Preventive Maintenance</div>
        <label class="m-field"><span>Kegiatan PM *</span><input name="title" autocomplete="off" placeholder="mis. Pembersihan lensa &amp; cek kebocoran" /></label>
        <label class="m-field"><span>Tanggal PM *</span><input type="date" name="date" value="${esc(m.todayDate)}" required /></label>
        <label class="m-field"><span>Foto / file PM (opsional)</span><input type="file" name="file" accept=".pdf,image/*,.doc,.docx,.xls,.xlsx" /></label>
        <label class="m-field"><span>Catatan / temuan</span><textarea name="notes" rows="3" placeholder="Pekerjaan yang dilakukan, part yang diganti, temuan, dll."></textarea></label>
        <div class="m-cond-note-actions">
          <button type="button" class="m-btn m-btn-ghost" data-m-pm-cancel>Batal</button>
          <button type="submit" class="m-btn m-btn-dark">Simpan PM</button>
        </div>
      </form>
    </div>

    <div class="m-card">
      <div class="m-label">Tag analisis / pengujian</div>
      <div id="mTagEditor"></div>
      <p class="m-note" id="mTagSaveState"></p>
    </div>

    <div class="m-card">
      <div class="m-label">Detail alat</div>
      ${detailRow('Type / Serial No', eq.serialNo, true)}
      ${eq.stickerNo ? detailRow('No. stiker QR', eq.stickerNo, true) : ''}
      ${detailRow('Kode scan', eq.scanCode || eq.id, true)}
      ${detailRow('Analisis', eq.analisis)}
      ${detailRow('Range', eq.range)}
      ${detailRow('Calibration point', eq.calibrationPoint)}
      ${detailRow('Posisi / Lab', eq.position)}
      ${detailRow('Costcode', eq.costcode)}
      ${detailRow('Vendor terakhir', eq.vendor)}
      ${detailRow('Pilihan vendor', eq.pilihanVendor)}
      ${detailRow('No sertifikat', eq.noCertificate, true)}
      ${eq.notes ? detailRow('Catatan', eq.notes) : ''}
    </div>

    <div class="m-card">
      <div class="m-label">Dokumen</div>
      ${eq.certificateFileUrl
        ? `<a class="m-doc" href="${esc(eq.certificateFileUrl)}" target="_blank" rel="noopener"><b>Sertifikat kalibrasi</b><span>${esc(eq.noCertificate || 'Buka file')}</span></a>`
        : '<p class="m-note">Belum ada file sertifikat.</p>'}
      ${pm.map(p => p.url
        ? `<a class="m-doc" href="${esc(p.url)}" target="_blank" rel="noopener"><b>PM · ${esc(p.title)}</b><span>${esc(p.date)} · ${esc(p.filename)}${p.notes ? ` · ${esc(p.notes)}` : ''}</span></a>`
        : `<div class="m-doc m-doc-plain"><b>PM · ${esc(p.title)}</b><span>${esc(p.date)}${p.notes ? ` · ${esc(p.notes)}` : ''}</span></div>`).join('')}
    </div>

    <div class="m-card">
      <div class="m-label">Riwayat status kondisi</div>
      ${condLog.length === 0
        ? '<p class="m-note">Belum ada perubahan status tercatat.</p>'
        : condLog.slice(0, 10).map(l => `
          <div class="m-hist">
            <div class="m-cond-log-head">
              ${l.from ? `<span class="cond-pill ${conditionClass(l.from)}"><span class="cond-dot"></span>${esc(l.from)}</span> →` : ''}
              <span class="cond-pill ${conditionClass(l.to)}"><span class="cond-dot"></span>${esc(l.to)}</span>
            </div>
            <div class="m-cond-log-note">${l.note ? esc(l.note) : '<em>Tanpa catatan</em>'}</div>
            <div class="m-row-sub">${esc(formatDateTime(l.at))}${l.user ? ` · ${esc(l.user)}` : ''}</div>
          </div>`).join('')}
    </div>

    ${hist.length ? `
    <div class="m-card">
      <div class="m-label">Riwayat kalibrasi</div>
      ${hist.map(h => `
        <div class="m-hist">
          <div><strong>${esc(h.calibrationDate)}</strong> → ${esc(h.plannedNextDate || '-')}</div>
          <div class="m-row-sub">${esc(h.vendor || '-')} · ${esc(h.noCertificate || '-')} · <span class="${h.result === 'Not Ok' ? 'tone-text-danger' : 'tone-text-success'}">${esc(h.result || 'OK')}</span></div>
        </div>`).join('')}
    </div>` : ''}

    <a class="m-btn m-btn-ghost m-btn-block" href="/?code=${encodeURIComponent(eq.scanCode || eq.internalNo || eq.id)}">Buka di tampilan desktop</a>
  `;
  if (pmDraft) {
    $('mPmForm').replaceWith(pmDraft);
    $('mPmOpen').hidden = true;
  }

  let saveTimer = null;
  m.tagEditor = createTagEditor($('mTagEditor'), {
    tags: eq.tags || [],
    suggestions: tagsByPopularity(m.equipment),
    placeholder: 'Tambah tag, mis. Viscosity',
    maxSuggestions: 8,
    onChange: (tags) => {
      $('mTagSaveState').textContent = 'Menyimpan...';
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        try {
          await saveFields(eq.id, { tags });
          $('mTagSaveState').textContent = 'Tersimpan ✓';
        } catch (err) {
          $('mTagSaveState').textContent = '';
          toast(err.message, true);
        }
      }, 400);
    }
  });
}

async function saveFields(id, patch) {
  const res = await api(`/api/equipment/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) });
  const idx = m.equipment.findIndex(e => e.id === id);
  if (idx !== -1) m.equipment[idx] = res.item;
  return res.item;
}

/* ---------------- Preventive Maintenance ---------------- */
function togglePmForm(open) {
  const form = $('mPmForm');
  if (!open) form.reset();
  form.hidden = !open;
  $('mPmOpen').hidden = open;
  if (open) form.elements.title.focus();
}

async function submitPmForm(form) {
  const id = form.dataset.eq;
  const file = form.elements.file.files?.[0];
  const title = form.elements.title.value.trim();
  if (!title && !file) {
    toast('Isi kegiatan PM atau pilih file PM.', true);
    form.elements.title.focus();
    return;
  }
  const btn = form.querySelector('[type="submit"]');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  try {
    let up = null;
    if (file) {
      const small = await shrinkImage(file);
      const name = small === file ? file.name : `${file.name.replace(/\.[^.]+$/, '') || 'foto'}.jpg`;
      up = await uploadFile('pm', small, name);
    }
    const res = await api(`/api/equipment/${encodeURIComponent(id)}/pm`, {
      method: 'POST',
      body: JSON.stringify({
        title: title || up?.filename || '',
        date: form.elements.date.value,
        notes: form.elements.notes.value,
        filename: up?.filename || '',
        url: up?.url || '',
        size: up?.size || 0
      })
    });
    const idx = m.equipment.findIndex(e => e.id === id);
    if (idx !== -1) m.equipment[idx] = res.item;
    form.hidden = true;
    toast('Preventive Maintenance tercatat.');
    const { view, arg } = parseHash();
    if (view === 'item' && arg === id) renderItemView(id);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Simpan PM';
  }
}

/* ---------------- Tambah alat ---------------- */
function fillDatalist(id, values) {
  $(id).innerHTML = [...new Set(values.map(v => String(v || '').trim()).filter(Boolean))]
    .sort().map(v => `<option value="${esc(v)}">`).join('');
}

function setAddPhoto(url) {
  const form = $('mAddForm');
  form.elements.photoUrl.value = url || '';
  $('mAddPhotoPreview').hidden = !url;
  $('mAddPhotoEmpty').hidden = Boolean(url);
  if (url) $('mAddPhotoPreview').src = url;
  else $('mAddPhotoPreview').removeAttribute('src');
}

function renderAddView() {
  const form = $('mAddForm');
  if (form.dataset.ready) return; // keep what was typed when coming back to the tab
  form.reset();
  $('mAddCondition').innerHTML = CONDITION_OPTIONS.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('mAddFreq').innerHTML = '<option value="">— Pilih masa berlaku —</option>' +
    FREQUENCY_OPTIONS.map(f => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
  fillDatalist('mPositionOptions', m.equipment.map(e => e.position));
  fillDatalist('mCostcodeOptions', m.equipment.map(e => e.costcode));
  fillDatalist('mVendorOptions', m.equipment.flatMap(e => [e.pilihanVendor, e.vendor]));
  setAddPhoto('');
  form.dataset.ready = '1';
}

function autoPlannedDate() {
  const form = $('mAddForm');
  const next = computeNextCalibrationDate(form.elements.lastCalibrationDate.value, form.elements.frekuensiKalibrasi.value);
  if (next) form.elements.plannedCalibrationDate.value = next;
}

async function submitAddForm(e) {
  e.preventDefault();
  const form = $('mAddForm');
  const data = Object.fromEntries(new FormData(form).entries());
  if (!String(data.itemName || '').trim()) {
    toast('Nama alat wajib diisi.', true);
    form.elements.itemName.focus();
    return;
  }
  data.vendor = data.pilihanVendor || '';
  const btn = $('mAddSubmit');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  try {
    const res = await api('/api/equipment', { method: 'POST', body: JSON.stringify(data) });
    m.equipment.unshift(res.item);
    delete form.dataset.ready;
    toast(`Alat ditambahkan: ${res.item.itemName}`);
    go(`#/item/${encodeURIComponent(res.item.id)}`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Simpan Alat';
  }
}

/* ---------------- Router ---------------- */
function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [view, arg] = h.split('/');
  return { view: view || 'scan', arg: arg ? decodeURIComponent(arg) : '' };
}

function route() {
  if (!m.loaded) return;
  const { view, arg } = parseHash();
  const valid = ['scan', 'search', 'due', 'item', 'add'];
  m.view = valid.includes(view) ? view : 'scan';

  for (const v of valid) $(`view-${v}`).hidden = v !== m.view;
  document.querySelectorAll('.m-tab[data-nav]').forEach(t => {
    const nav = t.dataset.nav;
    t.classList.toggle('is-active', nav === m.view || (m.view === 'item' && nav === 'scan'));
  });
  $('mBack').hidden = m.view !== 'item' && m.view !== 'add';
  if (m.view !== 'item') {
    $('mTitle').textContent = 'Petro Equipment';
    $('mSub').textContent = m.view === 'due' ? 'Alat yang perlu tindakan'
      : m.view === 'search' ? 'Cari alat & analisis'
      : m.view === 'add' ? 'Tambah alat baru'
      : 'Cek alat lab dari HP';
  }

  if (m.view === 'scan') renderScanView();
  else if (m.view === 'add') renderAddView();
  else if (m.view === 'search') renderSearchView();
  else if (m.view === 'due') {
    if (arg) m.dueTab = arg;
    renderDueView();
  } else if (m.view === 'item') {
    pushRecent(arg);
    renderItemView(arg);
  }
  window.scrollTo(0, 0);
}

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

/* ---------------- Lookup ---------------- */
function codeFromScan(raw) {
  const text = String(raw || '').trim();
  try {
    const u = new URL(text);
    const c = u.searchParams.get('code');
    if (c) return c;
  } catch { /* not a URL */ }
  return text;
}

async function lookup(rawCode) {
  const code = codeFromScan(rawCode);
  if (!code) return;
  try {
    const res = await api(`/api/lookup?code=${encodeURIComponent(code)}`);
    const matches = res.matches || [];
    for (const mt of matches) {
      const idx = m.equipment.findIndex(e => e.id === mt.id);
      if (idx === -1) m.equipment.push(mt);
      else m.equipment[idx] = mt;
    }
    if (matches.length === 0) {
      toast(`Kode "${code}" tidak ditemukan`, true);
      return;
    }
    if (matches.length === 1) {
      go(`#/item/${encodeURIComponent(matches[0].id)}`);
      return;
    }
    m.lookupResults = matches;
    go('#/search');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- Scanner ---------------- */
function loadJsQr() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('./vendor/jsQR.js', import.meta.url).href;
    s.onload = () => resolve(window.jsQR);
    s.onerror = () => reject(new Error('Gagal memuat pemindai QR.'));
    document.head.appendChild(s);
  });
}

async function createDetector() {
  if (!('BarcodeDetector' in window)) return null;
  try {
    const wanted = ['qr_code', 'code_39', 'code_128', 'ean_13', 'ean_8'];
    const supported = await window.BarcodeDetector.getSupportedFormats();
    const formats = wanted.filter(f => supported.includes(f));
    if (!formats.includes('qr_code')) return null;
    return new window.BarcodeDetector({ formats });
  } catch {
    return null;
  }
}

async function startScanner() {
  const hint = $('mScanHint');
  if (!navigator.mediaDevices?.getUserMedia) {
    toast(location.protocol === 'https:' || location.hostname === 'localhost'
      ? 'Browser ini tidak mendukung akses kamera.'
      : 'Kamera hanya bisa dipakai lewat HTTPS. Ketik kode alat atau pakai aplikasi kamera HP.', true);
    return;
  }
  $('mScanner').hidden = false;
  document.body.classList.add('m-scanning');
  hint.textContent = 'Membuka kamera...';

  try {
    m.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
  } catch (err) {
    stopScanner();
    toast(err.name === 'NotAllowedError'
      ? 'Izin kamera ditolak. Aktifkan izin kamera untuk situs ini di pengaturan browser.'
      : `Kamera tidak bisa dibuka: ${err.message}`, true);
    return;
  }

  const video = $('mVideo');
  video.srcObject = m.stream;
  await video.play().catch(() => {});

  const track = m.stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};
  $('mTorch').hidden = !caps.torch;

  m.detector = await createDetector();
  let jsQR = null;
  if (!m.detector) {
    try {
      jsQR = await loadJsQr();
    } catch (err) {
      hint.textContent = err.message;
      return;
    }
  }

  hint.textContent = 'Arahkan ke QR Code / barcode alat';
  m.scanning = true;
  const canvas = $('mCanvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const tick = async () => {
    if (!m.scanning) return;
    if (video.readyState >= 2) {
      try {
        let raw = '';
        if (m.detector) {
          const codes = await m.detector.detect(video);
          if (codes.length) raw = codes[0].rawValue || '';
        } else if (jsQR) {
          const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
          const w = Math.round(video.videoWidth * scale);
          const h = Math.round(video.videoHeight * scale);
          canvas.width = w;
          canvas.height = h;
          ctx.drawImage(video, 0, 0, w, h);
          const img = ctx.getImageData(0, 0, w, h);
          const found = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
          if (found) raw = found.data;
        }
        if (raw) {
          if (navigator.vibrate) navigator.vibrate(60);
          stopScanner();
          lookup(raw);
          return;
        }
      } catch { /* ignore frame errors */ }
    }
    m.scanTimer = setTimeout(tick, m.detector ? 180 : 220);
  };
  tick();
}

function stopScanner() {
  m.scanning = false;
  clearTimeout(m.scanTimer);
  if (m.stream) {
    m.stream.getTracks().forEach(t => t.stop());
    m.stream = null;
  }
  m.torchOn = false;
  $('mVideo').srcObject = null;
  $('mScanner').hidden = true;
  document.body.classList.remove('m-scanning');
}

async function toggleTorch() {
  const track = m.stream?.getVideoTracks()[0];
  if (!track) return;
  try {
    m.torchOn = !m.torchOn;
    await track.applyConstraints({ advanced: [{ torch: m.torchOn }] });
    $('mTorch').classList.toggle('is-on', m.torchOn);
  } catch {
    toast('Senter tidak didukung di perangkat ini.', true);
  }
}

/* ---------------- Events ---------------- */
function bindEvents() {
  window.addEventListener('hashchange', route);
  $('mBack').addEventListener('click', () => {
    if (history.length > 1) history.back();
    else go('#/scan');
  });
  $('mLogout').addEventListener('click', async () => {
    if (!confirm('Keluar dari aplikasi?')) return;
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.href = '/login?next=/m';
  });
  $('mRefresh').addEventListener('click', async () => {
    try {
      await loadData();
      route();
      toast('Data diperbarui');
    } catch (err) {
      toast(err.message, true);
    }
  });
  $('mStartScan').addEventListener('click', startScanner);
  $('mCloseScan').addEventListener('click', stopScanner);
  $('mTorch').addEventListener('click', toggleTorch);
  $('mCodeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('mCodeInput').value;
    $('mCodeInput').blur();
    lookup(v);
  });
  $('mClearRecent').addEventListener('click', () => {
    localStorage.removeItem(RECENT_KEY);
    renderScanView();
  });

  let searchTimer = null;
  $('mSearchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      m.search = e.target.value;
      m.lookupResults = null;
      renderSearchView();
    }, 120);
  });

  document.body.addEventListener('click', async (e) => {
    const tagBtn = e.target.closest('[data-m-tag]');
    if (tagBtn) {
      m.searchTag = m.searchTag === tagBtn.dataset.mTag ? '' : tagBtn.dataset.mTag;
      m.lookupResults = null;
      renderSearchView();
      return;
    }
    if (e.target.closest('[data-clear-lookup]')) {
      m.lookupResults = null;
      renderSearchView();
      return;
    }
    const dueBtn = e.target.closest('[data-due]');
    if (dueBtn) {
      go(`#/due/${dueBtn.dataset.due}`);
      return;
    }
    const condBtn = e.target.closest('[data-m-cond]');
    if (condBtn) {
      const { arg: id } = parseHash();
      const eq = findById(id);
      const cond = condBtn.dataset.mCond;
      if (!eq) return;
      const current = eq.condition || 'Baik';
      const panel = $('mCondNote');
      if (cond === current) {
        // Tapping the current status again cancels a pending change.
        m.pendingCondition = '';
        panel.hidden = true;
        document.querySelectorAll('[data-m-cond]').forEach(b => b.classList.toggle('is-active', b.dataset.mCond === current));
        return;
      }
      m.pendingCondition = cond;
      document.querySelectorAll('[data-m-cond]').forEach(b => b.classList.toggle('is-active', b === condBtn));
      $('mCondNoteHead').innerHTML = `
        <span class="cond-pill ${conditionClass(current)}"><span class="cond-dot"></span>${esc(current)}</span> →
        <span class="cond-pill ${conditionClass(cond)}"><span class="cond-dot"></span>${esc(cond)}</span>`;
      panel.hidden = false;
      $('mCondNoteText').focus();
      return;
    }
    if (e.target.closest('[data-m-cond-cancel]')) {
      const { arg: id } = parseHash();
      renderItemView(id);
      return;
    }
    if (e.target.closest('[data-m-pm-open]')) {
      togglePmForm(true);
      return;
    }
    if (e.target.closest('[data-m-pm-cancel]')) {
      togglePmForm(false);
      return;
    }
    const photo = e.target.closest('[data-m-view-photo]');
    if (photo) {
      $('mPhotoViewerImg').src = photo.getAttribute('src');
      $('mPhotoViewer').hidden = false;
    }
  });

  document.body.addEventListener('submit', async (e) => {
    if (e.target.id === 'mPmForm') {
      e.preventDefault();
      submitPmForm(e.target);
      return;
    }
    if (e.target.id !== 'mCondNote') return;
    e.preventDefault();
    const { arg: id } = parseHash();
    const cond = m.pendingCondition;
    if (!cond) return;
    const btn = e.target.querySelector('[type="submit"]');
    btn.disabled = true;
    try {
      await saveFields(id, { condition: cond, conditionNote: $('mCondNoteText').value });
      if (navigator.vibrate) navigator.vibrate(30);
      toast(`Kondisi diubah: ${cond}`);
    } catch (err) {
      toast(err.message, true);
    }
    renderItemView(id);
  });

  document.body.addEventListener('change', async (e) => {
    if (e.target.id === 'mItemPhotoInput') {
      const file = e.target.files?.[0];
      if (!file) return;
      const { arg: id } = parseHash();
      toast('Mengunggah foto...');
      try {
        const up = await uploadPhoto(file);
        await saveFields(id, { photoUrl: up.url });
        toast('Foto alat tersimpan');
      } catch (err) {
        toast(err.message, true);
      }
      renderItemView(id);
    } else if (e.target.id === 'mAddPhotoInput') {
      const file = e.target.files?.[0];
      if (!file) return;
      toast('Mengunggah foto...');
      try {
        const up = await uploadPhoto(file);
        setAddPhoto(up.url);
      } catch (err) {
        toast(err.message, true);
      }
    }
  });

  $('mAddForm').addEventListener('submit', submitAddForm);
  $('mAddForm').elements.lastCalibrationDate.addEventListener('change', autoPlannedDate);
  $('mAddForm').elements.frekuensiKalibrasi.addEventListener('change', autoPlannedDate);
  $('mPhotoViewerClose').addEventListener('click', () => { $('mPhotoViewer').hidden = true; });
  $('mPhotoViewer').addEventListener('click', (e) => {
    if (e.target.id === 'mPhotoViewer') $('mPhotoViewer').hidden = true;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && m.scanning) stopScanner();
  });
}

/* ---------------- Boot ---------------- */
(async function boot() {
  bindEvents();
  try {
    await loadData();
  } catch (err) {
    toast(`Gagal memuat data: ${err.message}`, true);
    return;
  }
  const code = new URLSearchParams(location.search).get('code');
  if (code) {
    history.replaceState(null, '', `/m${location.hash || '#/scan'}`);
    route();
    await lookup(code);
  } else {
    route();
  }
})();
