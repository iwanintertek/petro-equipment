/**
 * Spreadsheet import: reads .xlsx / .csv, maps columns by header name, and plans an
 * "update" import that matches rows to existing equipment and only changes the
 * columns present in the file. Photos, certificates, PM files and history stay intact.
 */
import { parseCSVRows } from './csvParser.mjs';
import { readXlsx } from './xlsxReader.mjs';
import {
  computeNextCalibrationDate,
  inferInitialCondition,
  inferInitialTags,
  normalizeConditionLabel,
  normalizeFrequencyLabel
} from './statusEngine.mjs';

export const FIELD_LABELS = {
  id: 'ID Sistem',
  itemName: 'Item Name',
  brand: 'Brand',
  serialNo: 'Type/Serial No',
  internalNo: 'Internal No.',
  analisis: 'Analisis',
  range: 'Range',
  calibrationPoint: 'Calibration Point',
  position: 'Position (Status)',
  costcode: 'Costcode',
  frekuensiKalibrasi: 'Frekuensi Kalibrasi',
  lastCalibrationDate: 'Last Calibration Date',
  plannedCalibrationDate: 'Planned Calibration Date',
  vendor: 'Vendor',
  noCertificate: 'No Certificate',
  pilihanVendor: 'Pilihan Vendor',
  statusCalibrate: 'Status Calibrate',
  condition: 'Kondisi',
  tags: 'Tags Analisis',
  notes: 'Catatan'
};

// Header text (normalized: lowercase, non-alphanumerics → space) → field.
const HEADER_ALIASES = {
  id: ['id sistem', 'id system', 'system id', 'id'],
  itemName: ['item name', 'nama alat', 'nama item', 'item', 'nama instrumen', 'instrument', 'equipment'],
  brand: ['brand', 'merk', 'merek', 'manufacturer'],
  serialNo: ['type serial no', 'type serial number', 'serial no', 'serial number', 'no seri', 'nomor seri', 'sn', 'type'],
  internalNo: ['internal no', 'internal number', 'no internal', 'nomor internal', 'kode alat', 'kode internal'],
  analisis: ['analisis', 'analysis', 'pengujian'],
  range: ['range', 'rentang'],
  calibrationPoint: ['calibration point', 'titik kalibrasi', 'calibration points'],
  position: ['position status', 'position', 'posisi', 'lokasi', 'location'],
  costcode: ['costcode', 'cost code'],
  frekuensiKalibrasi: ['frekuensi kalibrasi', 'frekuensi', 'masa berlaku', 'masa berlaku kalibrasi', 'calibration frequency', 'frequency', 'interval kalibrasi'],
  lastCalibrationDate: ['last calibration date', 'last calibration', 'tanggal kalibrasi terakhir', 'tgl kalibrasi terakhir', 'tanggal kalibrasi', 'tgl kalibrasi', 'calibration date'],
  plannedCalibrationDate: ['planned calibration date', 'planned calibration', 'next calibration date', 'next calibration', 'rencana kalibrasi', 'tanggal rencana kalibrasi', 'due date', 'jatuh tempo'],
  vendor: ['vendor', 'vendor kalibrasi terakhir'],
  noCertificate: ['no certificate', 'no sertifikat', 'nomor sertifikat', 'certificate no', 'certificate number', 'no certificate number'],
  pilihanVendor: ['pilihan vendor', 'vendor pilihan', 'rencana vendor'],
  statusCalibrate: ['status calibrate', 'status kalibrasi', 'calibration status'],
  condition: ['kondisi', 'condition', 'kondisi alat'],
  tags: ['tags analisis', 'tags', 'tag', 'tag analisis'],
  notes: ['catatan', 'notes', 'keterangan', 'remarks']
};

const ALIAS_TO_FIELD = new Map();
for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
  for (const a of aliases) ALIAS_TO_FIELD.set(a, field);
}

const DATE_FIELDS = new Set(['lastCalibrationDate', 'plannedCalibrationDate']);
const MULTILINE_FIELDS = new Set(['serialNo', 'calibrationPoint', 'notes']);
// Values that cannot identify one instrument.
const JUNK_KEYS = new Set(['', '-', '--', 'nan', 'na', 'n a', 'n/a', 'tidak jelas', 'tidak ada', 'none', 'null', '0']);

const normHeader = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const normKey = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const cleanStr = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const MONTHS = {
  jan: 1, januari: 1, january: 1,
  feb: 2, februari: 2, february: 2, peb: 2,
  mar: 3, maret: 3, march: 3,
  apr: 4, april: 4,
  may: 5, mei: 5,
  jun: 6, juni: 6, june: 6,
  jul: 7, juli: 7, july: 7,
  aug: 8, agu: 8, agt: 8, agustus: 8, august: 8, ags: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, okt: 10, oktober: 10, october: 10,
  nov: 11, nop: 11, november: 11, nopember: 11,
  dec: 12, des: 12, desember: 12, december: 12
};

function isoFrom(y, m, d) {
  y = Number(y); m = Number(m); d = Number(d);
  if (y < 100) y += 2000;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1950 && y <= 2150)) return '';
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return '';
  return dt.toISOString().slice(0, 10);
}

/** Converts common date spellings to YYYY-MM-DD; other text (Lifetime, -) is kept. */
export function normalizeDateValue(raw) {
  const v = cleanStr(raw);
  if (!v) return '';
  let m;
  if ((m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/))) return isoFrom(m[1], m[2], m[3]) || v;
  if ((m = v.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/))) return isoFrom(m[1], m[2], m[3]) || v;
  // Day first (Indonesian convention): 31/01/2025, 31-01-2025, 31.01.25
  if ((m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) return isoFrom(m[3], m[2], m[1]) || v;
  // 31 Jan 2025, 31-Jan-25, 31 Januari 2025
  if ((m = v.match(/^(\d{1,2})[\s-]+([A-Za-z]+)\.?[\s-]+(\d{2,4})$/)) && MONTHS[m[2].toLowerCase()]) {
    return isoFrom(m[3], MONTHS[m[2].toLowerCase()], m[1]) || v;
  }
  // Jan 31, 2025
  if ((m = v.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/)) && MONTHS[m[1].toLowerCase()]) {
    return isoFrom(m[3], MONTHS[m[1].toLowerCase()], m[2]) || v;
  }
  // Excel serial number left over in a CSV
  if (/^\d{5}(\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (n > 20000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);
  }
  return v;
}

function decodeText(buffer) {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function findHeader(rows) {
  let best = null;
  const limit = Math.min(rows.length, 40);
  for (let i = 0; i < limit; i++) {
    const cols = [];
    const seen = new Set();
    (rows[i] || []).forEach((cell, col) => {
      const field = ALIAS_TO_FIELD.get(normHeader(cell));
      if (field && !seen.has(field)) {
        seen.add(field);
        cols.push({ col, field, header: cleanStr(cell) });
      }
    });
    const identifying = seen.has('itemName') || seen.has('internalNo') || seen.has('serialNo') || seen.has('id');
    if (identifying && cols.length >= 2 && (!best || cols.length > best.cols.length)) {
      best = { idx: i, cols };
    }
  }
  return best;
}

/**
 * Reads an uploaded spreadsheet into rows.
 * @param {{ filename?: string, buffer?: Buffer, csvText?: string }} input
 */
export function readSpreadsheet({ filename = '', buffer, csvText }) {
  const lower = filename.toLowerCase();
  if (buffer && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    const sheets = readXlsx(buffer);
    if (sheets.length === 0) throw new Error('File Excel tidak berisi sheet.');
    // The first sheet that has a recognizable header row wins.
    const ranked = sheets
      .map(s => ({ ...s, header: findHeader(s.rows) }))
      .filter(s => s.header);
    if (ranked.length === 0) {
      throw new Error('Tidak menemukan baris judul kolom (mis. "Item Name", "Internal No.") di file Excel.');
    }
    const pick = ranked.sort((a, b) => b.header.cols.length - a.header.cols.length)[0];
    return { rows: pick.rows, sheetName: pick.name, format: 'xlsx' };
  }
  if (lower.endsWith('.xls') && buffer && buffer.length >= 4 && buffer.readUInt32LE(0) === 0xe011cfd0) {
    throw new Error('Format .xls (Excel 97-2003) belum didukung. Buka di Excel lalu simpan sebagai .xlsx.');
  }
  const text = csvText !== undefined ? String(csvText) : decodeText(buffer || Buffer.alloc(0));
  if (!text.trim()) throw new Error('File kosong.');
  // Semicolon-separated CSV (Excel with Indonesian regional settings)
  const firstLines = text.split(/\r?\n/).slice(0, 15).join('\n');
  const semi = (firstLines.match(/;/g) || []).length > (firstLines.match(/,/g) || []).length;
  const rows = semi
    ? parseCSVRows(text.replace(/;/g, '\u0000').replace(/,/g, '\u0001').replace(/\u0000/g, ',')).map(r => r.map(c => c.replace(/\u0001/g, ',')))
    : parseCSVRows(text);
  return { rows, sheetName: null, format: 'csv' };
}

/** Serializes rows back to CSV for the positional replace/append parser. */
export function rowsToCsv(rows) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map(r => (r || []).map(esc).join(',')).join('\n') + '\n';
}

function fieldValue(field, raw) {
  if (field === 'tags') {
    const seen = new Set();
    const out = [];
    for (const t of String(raw ?? '').split(/[|,;]+/)) {
      const tag = t.trim().replace(/^#+/, '').slice(0, 60);
      if (tag && !seen.has(tag.toLowerCase())) {
        seen.add(tag.toLowerCase());
        out.push(tag);
      }
    }
    return out;
  }
  if (DATE_FIELDS.has(field)) return normalizeDateValue(raw);
  if (field === 'frekuensiKalibrasi') return normalizeFrequencyLabel(cleanStr(raw));
  if (field === 'condition') return normalizeConditionLabel(cleanStr(raw));
  if (MULTILINE_FIELDS.has(field)) return String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  return cleanStr(raw);
}

function isBlank(v) {
  return Array.isArray(v) ? v.length === 0 : !String(v ?? '').trim();
}

function sameValue(field, a, b) {
  if (field === 'tags') {
    const A = (a || []).map(t => t.toLowerCase()).sort().join('|');
    const B = (b || []).map(t => t.toLowerCase()).sort().join('|');
    return A === B;
  }
  return cleanStr(a) === cleanStr(b);
}

/** Header-mapped records from spreadsheet rows. */
export function extractRecords(rows) {
  const header = findHeader(rows);
  if (!header) {
    throw new Error('Tidak menemukan baris judul kolom. Pastikan ada kolom seperti "Item Name" dan "Internal No.".');
  }
  const headerCells = rows[header.idx] || [];
  const mappedCols = new Set(header.cols.map(c => c.col));
  const unknownHeaders = headerCells
    .map((h, col) => ({ h: cleanStr(h), col }))
    .filter(x => x.h && !mappedCols.has(x.col))
    .map(x => x.h);

  const records = [];
  for (let i = header.idx + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const values = {};
    let any = false;
    for (const { col, field } of header.cols) {
      const raw = r[col];
      if (raw === undefined || String(raw).trim() === '') continue;
      values[field] = fieldValue(field, raw);
      if (!isBlank(values[field])) any = true;
    }
    if (!any) continue;
    // Report footer rows (signature block) have no identifying columns.
    if (!values.itemName && !values.internalNo && !values.serialNo && !values.id) continue;
    records.push({ rowNum: i + 1, values });
  }
  return {
    headerRow: header.idx + 1,
    fields: header.cols.map(c => c.field),
    columns: header.cols.map(c => ({ header: c.header, field: c.field, label: FIELD_LABELS[c.field] })),
    unknownHeaders,
    records
  };
}

function buildIndexes(equipment) {
  const byId = new Map();
  const byInternal = new Map();
  const bySerial = new Map();
  const push = (map, key, eq) => {
    const k = normKey(key);
    if (JUNK_KEYS.has(k)) return;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(eq);
  };
  for (const eq of equipment) {
    byId.set(String(eq.id), eq);
    push(byInternal, eq.internalNo, eq);
    push(bySerial, eq.serialNo, eq);
  }
  return { byId, byInternal, bySerial };
}

function matchEquipment(values, idx) {
  if (values.id && idx.byId.has(values.id)) return { eq: idx.byId.get(values.id), by: 'ID Sistem' };
  const ik = normKey(values.internalNo);
  const sk = normKey(values.serialNo);
  if (values.internalNo && !JUNK_KEYS.has(ik)) {
    const list = idx.byInternal.get(ik) || [];
    if (list.length === 1) return { eq: list[0], by: 'Internal No.' };
    if (list.length > 1) {
      const narrowed = sk ? list.filter(e => normKey(e.serialNo) === sk) : [];
      if (narrowed.length === 1) return { eq: narrowed[0], by: 'Internal No. + Serial No.' };
      return { ambiguous: `Internal No. "${values.internalNo}" dipakai ${list.length} alat — tambahkan kolom ID Sistem atau Serial No. yang berbeda` };
    }
  }
  if (values.serialNo && !JUNK_KEYS.has(sk)) {
    const list = idx.bySerial.get(sk) || [];
    if (list.length === 1) return { eq: list[0], by: 'Serial No.' };
    if (list.length > 1) {
      return { ambiguous: `Serial No. "${values.serialNo}" dipakai ${list.length} alat — tambahkan kolom ID Sistem` };
    }
  }
  return null;
}

/**
 * Plans an update import. Nothing is changed here.
 * Blank cells never clear existing data.
 */
export function planUpdate(db, extracted, { addNew = true } = {}) {
  const idx = buildIndexes(db.equipment);
  const updates = [];
  const additions = [];
  const skipped = [];
  let unchanged = 0;
  const touched = new Map(); // equipment id → row number

  for (const { rowNum, values } of extracted.records) {
    const label = values.itemName || values.internalNo || values.serialNo || values.id;
    const match = matchEquipment(values, idx);

    if (match?.ambiguous) {
      skipped.push({ rowNum, label, reason: match.ambiguous });
      continue;
    }

    if (!match) {
      if (values.id) {
        skipped.push({ rowNum, label, reason: `ID Sistem "${values.id}" tidak ditemukan` });
        continue;
      }
      if (!values.itemName) {
        skipped.push({ rowNum, label, reason: 'Alat tidak ditemukan dan kolom Item Name kosong' });
        continue;
      }
      if (!addNew) {
        skipped.push({ rowNum, label, reason: 'Alat belum terdaftar (opsi tambah alat baru tidak dicentang)' });
        continue;
      }
      additions.push({ rowNum, values });
      continue;
    }

    const eq = match.eq;
    if (touched.has(eq.id)) {
      skipped.push({ rowNum, label, reason: `Alat yang sama sudah diperbarui oleh baris ${touched.get(eq.id)}` });
      continue;
    }
    touched.set(eq.id, rowNum);

    const patch = {};
    const changes = [];
    for (const [field, to] of Object.entries(values)) {
      if (field === 'id' || isBlank(to)) continue;
      const from = eq[field] ?? (field === 'tags' ? [] : '');
      if (!sameValue(field, from, to)) {
        patch[field] = to;
        changes.push({ field, label: FIELD_LABELS[field], from, to });
      }
    }

    // A planned date that is not after the last calibration date is stale (e.g. the same
    // file uploaded again after its new calibration date already recomputed the plan).
    const ISO = /^\d{4}-\d{2}-\d{2}$/;
    const effLast = patch.lastCalibrationDate || eq.lastCalibrationDate;
    if (ISO.test(patch.plannedCalibrationDate || '') && ISO.test(effLast || '') && patch.plannedCalibrationDate <= effLast) {
      delete patch.plannedCalibrationDate;
      changes.splice(changes.findIndex(ch => ch.field === 'plannedCalibrationDate'), 1);
    }

    // New calibration date or frequency while the planned date was left as it was → recompute.
    if ((patch.lastCalibrationDate || patch.frekuensiKalibrasi) && !patch.plannedCalibrationDate) {
      const next = computeNextCalibrationDate(
        patch.lastCalibrationDate || eq.lastCalibrationDate,
        patch.frekuensiKalibrasi || eq.frekuensiKalibrasi
      );
      if (next && next !== eq.plannedCalibrationDate) {
        patch.plannedCalibrationDate = next;
        changes.push({ field: 'plannedCalibrationDate', label: FIELD_LABELS.plannedCalibrationDate, from: eq.plannedCalibrationDate || '', to: next, auto: true });
      }
    }

    if (changes.length === 0) {
      unchanged++;
      continue;
    }
    updates.push({ rowNum, id: eq.id, itemName: eq.itemName, internalNo: eq.internalNo, matchedBy: match.by, changes, patch });
  }

  return {
    columns: extracted.columns,
    unknownHeaders: extracted.unknownHeaders,
    totalRows: extracted.records.length,
    updates,
    additions,
    skipped,
    unchanged
  };
}

function nextIdNumber(equipment) {
  let max = 0;
  for (const e of equipment) {
    const m = String(e.id || '').match(/^EQ-(\d+)$/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max + 1;
}

/** Applies a plan from planUpdate to db (mutates). */
export function applyUpdatePlan(db, plan) {
  if (!Array.isArray(db.history)) db.history = [];
  const byId = new Map(db.equipment.map(e => [e.id, e]));
  const stamp = Date.now();
  let n = 0;

  for (const u of plan.updates) {
    const eq = byId.get(u.id);
    if (!eq) continue;
    const oldInternal = eq.internalNo;
    const oldLast = eq.lastCalibrationDate;
    Object.assign(eq, u.patch);
    if (u.patch.internalNo && (!eq.scanCode || eq.scanCode === oldInternal)) eq.scanCode = u.patch.internalNo;
    if (u.patch.lastCalibrationDate && /^\d{4}-\d{2}-\d{2}$/.test(u.patch.lastCalibrationDate) &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(oldLast || '') || u.patch.lastCalibrationDate > oldLast)) {
      db.history.unshift({
        id: `HIST-${eq.id}-${stamp}-${n++}`,
        equipmentId: eq.id,
        itemName: eq.itemName,
        internalNo: eq.internalNo,
        calibrationDate: eq.lastCalibrationDate,
        plannedNextDate: eq.plannedCalibrationDate,
        vendor: eq.vendor || eq.pilihanVendor || '-',
        noCertificate: eq.noCertificate || '-',
        certificateFileUrl: '',
        result: (eq.noCertificate || '').toLowerCase().includes('not ok') ? 'Not Ok' : 'OK',
        notes: 'Diperbarui lewat import Excel'
      });
    }
  }

  let next = nextIdNumber(db.equipment);
  const added = [];
  for (const a of plan.additions) {
    const id = `EQ-${String(next++).padStart(4, '0')}`;
    const eq = {
      id,
      scanCode: '',
      itemName: '', brand: '', serialNo: '', internalNo: '', analisis: '', range: '',
      calibrationPoint: '', position: '', costcode: '', frekuensiKalibrasi: '',
      lastCalibrationDate: '', plannedCalibrationDate: '', vendor: '', noCertificate: '',
      pilihanVendor: '', statusCalibrate: '', condition: '', tags: [],
      photoUrl: '', certificateFileUrl: '', pmFiles: [], notes: ''
    };
    for (const [field, v] of Object.entries(a.values)) {
      if (field !== 'id') eq[field] = v;
    }
    eq.scanCode = eq.internalNo || id;
    if (!eq.plannedCalibrationDate && /^\d{4}-\d{2}-\d{2}$/.test(eq.lastCalibrationDate)) {
      eq.plannedCalibrationDate = computeNextCalibrationDate(eq.lastCalibrationDate, eq.frekuensiKalibrasi);
    }
    eq.condition = normalizeConditionLabel(inferInitialCondition(eq)) || 'Baik';
    if (eq.tags.length === 0) eq.tags = inferInitialTags(eq);
    db.equipment.push(eq);
    added.push(eq);
  }
  return { updatedCount: plan.updates.length, addedCount: added.length };
}

/** Plan without the internal patch objects, sized for the browser. */
export function summarizePlan(plan, { maxRows = 400 } = {}) {
  return {
    columns: plan.columns,
    unknownHeaders: plan.unknownHeaders,
    totalRows: plan.totalRows,
    unchanged: plan.unchanged,
    counts: { updates: plan.updates.length, additions: plan.additions.length, skipped: plan.skipped.length },
    updates: plan.updates.slice(0, maxRows).map(({ patch, ...rest }) => rest),
    additions: plan.additions.slice(0, maxRows).map(a => ({
      rowNum: a.rowNum,
      itemName: a.values.itemName,
      internalNo: a.values.internalNo || '',
      serialNo: a.values.serialNo || ''
    })),
    skipped: plan.skipped.slice(0, maxRows)
  };
}
