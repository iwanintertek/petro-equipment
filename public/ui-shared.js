/* Shared UI helpers for desktop (app.js) and mobile (mobile.js). */

/** Sends the browser to the login page when the session has expired. Returns true if so. */
export function redirectIfUnauthorized(res) {
  if (res.status !== 401) return false;
  const here = location.pathname + location.search + location.hash;
  location.href = `/login?next=${encodeURIComponent(here)}`;
  return true;
}

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** CSS modifier for a condition label. */
export function conditionClass(cond) {
  const low = String(cond || 'Baik').trim().toLowerCase();
  if (low.includes('rusak') || low.includes('pecah')) return 'cond-rusak';
  if (low.includes('perbaikan')) return 'cond-perbaikan';
  if (low.includes('perawatan')) return 'cond-perawatan';
  if (low.includes('tidak aktif')) return 'cond-nonaktif';
  return 'cond-baik';
}

export const SEVERITY_PILL = {
  success: 'pill-success',
  warning: 'pill-warning',
  danger: 'pill-danger',
  info: 'pill-info',
  muted: 'pill-muted',
  critical: 'pill-critical',
  repair: 'pill-repair'
};

export function statusPillHtml(statusObj, { compact = false } = {}) {
  const cls = SEVERITY_PILL[statusObj.severity] || 'pill-muted';
  let suffix = '';
  if (!compact && typeof statusObj.daysLeft === 'number') {
    if (statusObj.daysLeft < 0) suffix = ` · ${Math.abs(statusObj.daysLeft)} hr lalu`;
    else if (statusObj.daysLeft <= 60) suffix = ` · ${statusObj.daysLeft} hr lagi`;
  }
  return `<span class="pill ${cls}">${esc(statusObj.label)}${esc(suffix)}</span>`;
}

export function validityBarHtml(progressObj) {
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

export function todayIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Chip-style tag editor with autocomplete suggestions.
 * Returns { getTags, setTags, setSuggestions, focus }.
 */
export function createTagEditor(container, { tags = [], suggestions = [], onChange, placeholder, maxSuggestions = 14 } = {}) {
  let current = [];
  let pool = [];

  container.innerHTML = `
    <div class="tag-editor">
      <div class="tag-editor-box">
        <div class="tag-editor-chips"></div>
        <input type="text" class="tag-editor-input" autocomplete="off"
          placeholder="${esc(placeholder || 'Ketik tag lalu Enter — mis. Viscosity, ASTM D445')}" />
        <button type="button" class="btn btn-secondary btn-xs tag-editor-add">Tambah</button>
      </div>
      <div class="tag-editor-suggest"></div>
    </div>`;

  const chipsEl = container.querySelector('.tag-editor-chips');
  const input = container.querySelector('.tag-editor-input');
  const suggestEl = container.querySelector('.tag-editor-suggest');

  const has = (t) => current.some(x => x.toLowerCase() === t.toLowerCase());

  function emit() {
    if (onChange) onChange(current.slice());
  }

  function renderChips() {
    chipsEl.innerHTML = current.map((t, i) => `
      <span class="tag-chip tag-chip-edit">#${esc(t)}
        <button type="button" data-remove-idx="${i}" aria-label="Hapus tag ${esc(t)}">&times;</button>
      </span>`).join('');
  }

  function renderSuggestions() {
    const q = input.value.trim().toLowerCase().replace(/^#/, '');
    const list = pool
      .filter(t => !has(t) && (!q || t.toLowerCase().includes(q)))
      .slice(0, maxSuggestions);
    suggestEl.innerHTML = list.length === 0
      ? ''
      : `<span class="tag-editor-suggest-label">${q ? 'Cocok:' : 'Tag yang sering dipakai:'}</span>` +
        list.map(t => `<button type="button" class="tag-chip tag-chip-suggest" data-suggest="${esc(t)}">+ ${esc(t)}</button>`).join('');
  }

  function addTag(raw) {
    const parts = String(raw || '').split(/[,|]+/).map(s => s.trim().replace(/^#+/, '')).filter(Boolean);
    let changed = false;
    for (const p of parts) {
      if (!has(p)) {
        // reuse the existing spelling if the tag already exists elsewhere
        const canonical = pool.find(t => t.toLowerCase() === p.toLowerCase()) || p;
        current.push(canonical.slice(0, 60));
        changed = true;
      }
    }
    input.value = '';
    renderChips();
    renderSuggestions();
    if (changed) emit();
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(input.value);
    } else if (e.key === 'Backspace' && !input.value && current.length) {
      current.pop();
      renderChips();
      renderSuggestions();
      emit();
    }
  });
  input.addEventListener('input', renderSuggestions);
  container.querySelector('.tag-editor-add').addEventListener('click', () => {
    addTag(input.value);
    input.focus();
  });
  container.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove-idx]');
    if (rm) {
      current.splice(Number(rm.dataset.removeIdx), 1);
      renderChips();
      renderSuggestions();
      emit();
      return;
    }
    const sg = e.target.closest('[data-suggest]');
    if (sg) addTag(sg.dataset.suggest);
  });

  const api = {
    /** Includes text still typed in the input, so nothing is lost on save. */
    getTags() {
      if (input.value.trim()) addTag(input.value);
      return current.slice();
    },
    setTags(next) {
      current = [];
      input.value = '';
      for (const t of next || []) if (t && !has(t)) current.push(t);
      renderChips();
      renderSuggestions();
    },
    setSuggestions(next) {
      pool = next || [];
      renderSuggestions();
    },
    focus() {
      input.focus();
    }
  };
  api.setSuggestions(suggestions);
  api.setTags(tags);
  return api;
}

/** All tags across equipment, most used first. */
export function collectTagCounts(equipment) {
  const counts = new Map();
  for (const eq of equipment) {
    for (const t of eq.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return counts;
}

export function tagsByPopularity(equipment) {
  return [...collectTagCounts(equipment).entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t]) => t);
}
