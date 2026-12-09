// Bulk calibration-certificate upload: read the calibration date from each file name,
// match the file to an instrument by its serial / internal number, and apply the result
// the same way a single "Catat Kalibrasi" does.
import { computeNextCalibrationDate } from './statusEngine.mjs';

const MONTHS = {
  jan: 1, feb: 2, peb: 2, mar: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7,
  aug: 8, agu: 8, ags: 8, agt: 8, sep: 9, oct: 10, okt: 10, nov: 11, nop: 11, dec: 12, des: 12
};

function isoDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  if (y < 2000 || y > 2100) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * All dates written in a file name, in the order they appear.
 * Understands 21APR2026, 20 April 2026, 3 Agustus 2026, 2026-04-20 and 20-04-2026 / 20.04.2026.
 */
export function findDatesInFilename(filename) {
  const name = String(filename || '');
  const found = [];
  const add = (index, iso) => { if (iso) found.push({ index, iso }); };

  const monthRe = /(?<![0-9])(\d{1,2})[\s._-]*([A-Za-z]{3,9})[\s._-]*(\d{4})(?![0-9])/g;
  for (const m of name.matchAll(monthRe)) {
    const word = m[2].toLowerCase();
    const month = MONTHS[word.slice(0, 3)];
    // "april", "apr", "agustus", "mei" ... but not some random word that starts like a month.
    if (!month || (word.length > 3 && !isMonthWord(word))) continue;
    add(m.index, isoDate(Number(m[3]), month, Number(m[1])));
  }
  for (const m of name.matchAll(/(?<![A-Za-z0-9])(20\d{2})[-.](\d{1,2})[-.](\d{1,2})(?![A-Za-z0-9])/g)) {
    add(m.index, isoDate(Number(m[1]), Number(m[2]), Number(m[3])));
  }
  for (const m of name.matchAll(/(?<![A-Za-z0-9])(\d{1,2})[-.](\d{1,2})[-.](20\d{2})(?![A-Za-z0-9])/g)) {
    add(m.index, isoDate(Number(m[3]), Number(m[2]), Number(m[1])));
  }
  return found.sort((a, b) => a.index - b.index).map(f => f.iso);
}

const MONTH_WORDS = [
  'january', 'januari', 'february', 'februari', 'pebruari', 'march', 'maret', 'april', 'may', 'mei',
  'june', 'juni', 'july', 'juli', 'august', 'agustus', 'september', 'october', 'oktober',
  'november', 'nopember', 'december', 'desember', 'sept', 'agust'
];
function isMonthWord(word) {
  return MONTH_WORDS.includes(word);
}

/** Lowercase alphanumeric runs of a text: "ASTM S5C-11 ; 2204650" -> [astm, s5c, 11, 2204650]. */
function runs(text) {
  return String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
}

const compact = (text) => runs(text).join('');

/** Every join of 1..6 consecutive runs of the file name, so "WB-1210175" matches serial "WB1210175". */
function filenameGrams(filename) {
  const r = runs(filename.replace(/\.[a-z0-9]{2,5}$/i, ''));
  const grams = new Set();
  for (let i = 0; i < r.length; i++) {
    let s = '';
    for (let n = 0; n < 6 && i + n < r.length; n++) {
      s += r[i + n];
      grams.add(s);
    }
  }
  return grams;
}

const GENERIC_TOKENS = new Set(['na', 'nan', 'none', 'null', 'classa', 'classb', 'astm', 'int', 'pet', 'che']);

/** Identifying pieces of an instrument: its serial number split on ; / , | plus the internal number. */
function identifierTokens(eq) {
  const parts = String(eq.serialNo || '').split(/[;,|/]+|\s-\s/);
  const tokens = new Set();
  for (const p of parts) {
    const c = compact(p);
    if (!c || GENERIC_TOKENS.has(c)) continue;
    // A token must look like an identifier: has a digit and is not tiny, or is long.
    if ((/\d/.test(c) && c.length >= 4) || c.length >= 7) tokens.add(c);
    // "S/N 701041", "SN : 56056", "#15089": the bare number is the serial on its own.
    for (const num of p.match(/\d{5,}/g) || []) tokens.add(num);
  }
  const internal = compact(eq.internalNo);
  if (internal.length >= 4) tokens.add(internal);
  return [...tokens];
}

const digitCount = (s) => (s.match(/\d/g) || []).length;

/**
 * Build the matcher once for the whole database. Token weights favour identifiers that
 * belong to one instrument only and look like a real serial (many digits).
 */
export function buildCertificateMatcher(equipment) {
  const tokenOwners = new Map();
  const entries = equipment.map((eq) => {
    const tokens = identifierTokens(eq);
    for (const t of tokens) {
      if (!tokenOwners.has(t)) tokenOwners.set(t, new Set());
      tokenOwners.get(t).add(eq.id);
    }
    const nameKey = compact(String(eq.itemName || '').replace(/\(.*?\)/g, ''));
    return { eq, tokens, nameKey };
  });

  return function match(filename) {
    const grams = filenameGrams(String(filename || ''));
    const scored = [];
    for (const { eq, tokens, nameKey } of entries) {
      let score = 0;
      const matched = [];
      let strong = false;
      for (const t of tokens) {
        if (!grams.has(t)) continue;
        const unique = tokenOwners.get(t).size === 1;
        const serialLike = digitCount(t) >= 3;
        score += unique ? (serialLike ? 10 : 5) : 2;
        if (unique && serialLike) strong = true;
        matched.push(t);
      }
      const nameMatch = nameKey.length >= 3 && grams.has(nameKey);
      if (score === 0 && !nameMatch) continue;
      if (nameMatch) score += 3;
      scored.push({ eq, score, strong, matched, nameMatch });
    }
    scored.sort((a, b) => b.score - a.score);

    const candidates = scored.slice(0, 8).map(s => ({
      id: s.eq.id,
      score: s.score,
      matchedBy: s.matched.length ? 'serial' : 'nama'
    }));
    const [best, second] = scored;
    let status = 'none';
    if (best) {
      const clearWinner = !second || best.score > second.score;
      status = best.strong && clearWinner ? 'match' : 'ambiguous';
    }
    return { status, equipmentId: status === 'match' ? best.eq.id : '', candidates };
  };
}

function eqSummary(eq) {
  return {
    id: eq.id,
    itemName: eq.itemName || '',
    serialNo: eq.serialNo || '',
    internalNo: eq.internalNo || '',
    frekuensiKalibrasi: eq.frekuensiKalibrasi || '',
    lastCalibrationDate: eq.lastCalibrationDate || '',
    noCertificate: eq.noCertificate || ''
  };
}

/** Preview rows for a list of file names; nothing is changed. */
export function planCertificateBatch(db, filenames) {
  const match = buildCertificateMatcher(db.equipment || []);
  const byId = new Map((db.equipment || []).map(eq => [eq.id, eq]));
  return filenames.map((filename, index) => {
    const name = String(filename || '');
    const dates = findDatesInFilename(name);
    const m = match(name);
    return {
      index,
      filename: name,
      // When a name carries two dates (e.g. issue date ..._21APR2026_... and a calibration date
      // appended at the end) the last one is the calibration date.
      calibrationDate: dates.length ? dates[dates.length - 1] : '',
      datesFound: dates,
      result: /not[\s_-]*ok/i.test(name) ? 'Not Ok' : 'OK',
      status: m.status,
      equipmentId: m.equipmentId,
      candidates: m.candidates.map(c => ({ ...c, ...eqSummary(byId.get(c.id)) }))
    };
  });
}

/** Days a certificate may be older than the current data and still count as the same calibration. */
export const SAME_CYCLE_DAYS = 120;

/**
 * True when `date` belongs to an earlier calibration cycle than `current`: more than
 * SAME_CYCLE_DAYS older (the shortest validity is 6 months). A few days older is a
 * correction of the same calibration, e.g. issue date 21 Apr recorded, calibrated 20 Apr.
 */
export function isPreviousCycle(date, current) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(String(date || '')) || !re.test(String(current || ''))) return false;
  const days = (Date.parse(`${current}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86400000;
  return days > SAME_CYCLE_DAYS;
}

/**
 * Record one calibration on an instrument and add it to the history.
 * With keepNewer, a certificate from an earlier cycle only goes into the history and the
 * current date / schedule / certificate stay as they are.
 */
export function applyCalibration(db, item, input) {
  const calDate = String(input.calibrationDate || '').trim();
  const vendorUsed = String(input.vendor || item.pilihanVendor || item.vendor || '').trim();
  const certNo = String(input.noCertificate || '').trim();
  const certUrl = String(input.certificateFileUrl || '').trim();
  const result = String(input.result || 'OK').trim() === 'Not Ok' ? 'Not Ok' : 'OK';
  const notes = String(input.notes || '').trim();
  const current = String(item.lastCalibrationDate || '');
  const historyOnly = Boolean(input.keepNewer) && isPreviousCycle(calDate, current);

  let plannedNext = String(input.plannedNextDate || '').trim() || computeNextCalibrationDate(calDate, item.frekuensiKalibrasi);
  if (!historyOnly) {
    item.lastCalibrationDate = calDate;
    if (plannedNext) item.plannedCalibrationDate = plannedNext;
    if (vendorUsed) item.vendor = vendorUsed;
    if (certNo) item.noCertificate = certNo;
    if (certUrl) item.certificateFileUrl = certUrl;
    item.statusCalibrate = result === 'Not Ok' ? 'Needs Calibrate' : '';
    plannedNext = item.plannedCalibrationDate;
  }

  const histEntry = {
    id: `HIST-${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    equipmentId: item.id,
    itemName: item.itemName,
    internalNo: item.internalNo,
    calibrationDate: calDate,
    plannedNextDate: plannedNext || '',
    vendor: vendorUsed || '-',
    noCertificate: certNo || '-',
    certificateFileUrl: certUrl || '',
    result,
    notes
  };
  if (!Array.isArray(db.history)) db.history = [];
  db.history.unshift(histEntry);
  return { item, historyEntry: histEntry, historyOnly };
}
