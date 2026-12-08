import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseCalibrationSpreadsheet, serializeCalibrationSpreadsheet } from '../lib/csvParser.mjs';
import zlib from 'node:zlib';
import {
  computeEquipmentStatus,
  computeCalibrationProgress,
  computeNextCalibrationDate,
  detectAnomalies,
  normalizeConditionLabel,
  normalizeFrequencyLabel,
  parseFrequencyMonths
} from '../lib/statusEngine.mjs';
import { generateQrSvg, generateCode39Svg } from '../lib/qrCode.mjs';
import { buildVendorPlanWorkbook } from '../lib/vendorPlanExport.mjs';
import os from 'node:os';
import path from 'node:path';
import { buildXlsx } from '../lib/xlsxWriter.mjs';
import { readXlsx, excelSerialToIso } from '../lib/xlsxReader.mjs';
import { readSpreadsheet, extractRecords, planUpdate, applyUpdatePlan, normalizeDateValue } from '../lib/importer.mjs';
import { createAuthStore } from '../lib/auth.mjs';

const raw = fs.readFileSync(new URL('../data/raw_calibration.csv', import.meta.url), 'utf8');
const parsed = parseCalibrationSpreadsheet(raw);

assert.equal(parsed.equipment.length, 293, 'Expected 293 equipment items');
assert.equal(parsed.meta.referenceDate, '2026-12-31');
assert.equal(parsed.meta.createdByName, 'Muflih Sihabudin');
assert.equal(parsed.meta.approvedByName, 'Ulfahanny Rachsetya Sandy');

// Verify multiline quoted field preservation
const gasGc = parsed.equipment.find(e => e.itemName === 'Gas Chromatography (Gas)');
assert.ok(gasGc, 'Gas Chromatography (Gas) should parse cleanly despite embedded newline');
assert.equal(gasGc.serialNo, 'US11211026');

// Verify condition & tags inference
const pecah = parsed.equipment.find(e => e.itemName.includes('(Pecah)'));
assert.ok(pecah);
assert.equal(pecah.condition, 'Rusak');

const balance = parsed.equipment.find(e => e.itemName === 'Balance');
assert.ok(balance);
assert.equal(balance.condition, 'Baik');
assert.ok(balance.tags.includes('Gravimetri'));
assert.ok(balance.tags.includes('Massa'));

// Verify validity progress bar shrinkage
const pExpired = computeCalibrationProgress({
  lastCalibrationDate: '2025-09-25',
  plannedCalibrationDate: '2026-09-25',
  frekuensiKalibrasi: '1 Tahun'
}, '2026-11-26');
assert.equal(pExpired.percent, 0);
assert.equal(pExpired.state, 'expired');

const pThinCritical = computeCalibrationProgress({
  lastCalibrationDate: '2025-12-10',
  plannedCalibrationDate: '2026-12-10',
  frekuensiKalibrasi: '1 Tahun'
}, '2026-11-26');
assert.ok(pThinCritical.percent > 0 && pThinCritical.percent <= 10, `Expected thin bar, got ${pThinCritical.percent}%`);
assert.equal(pThinCritical.state, 'critical');

const pHealthy = computeCalibrationProgress({
  lastCalibrationDate: '2026-10-12',
  plannedCalibrationDate: '2027-10-12',
  frekuensiKalibrasi: '1 Tahun'
}, '2026-11-26');
assert.ok(pHealthy.percent > 80, `Expected >80%, got ${pHealthy.percent}%`);
assert.equal(pHealthy.state, 'healthy');

// Verify QR & Barcode SVG generation
const qrSvg = generateQrSvg('http://192.168.1.5:3456/?code=EQ-0001');
assert.ok(qrSvg.startsWith('<svg') && qrSvg.includes('<rect'));
const b39Svg = generateCode39Svg('INT/PET/CHE/T.01');
assert.ok(b39Svg.startsWith('<svg') && b39Svg.includes('INT/PET/CHE/T.01'));

// Verify status engine consistency
let outdateCount = 0;
let dueCount = 0;
for (const eq of parsed.equipment) {
  const s = computeEquipmentStatus(eq, '2026-12-31', '2026-11-26');
  if (s.code === 'outdate') outdateCount++;
  if (s.code === 'due') dueCount++;
}
assert.equal(outdateCount, 115);
assert.equal(dueCount, 4);

const anomalies = detectAnomalies(parsed.equipment);
assert.equal(anomalies.length, 42);

// Verify CSV round-trip
const roundTripCsv = serializeCalibrationSpreadsheet(parsed);
const reparsed = parseCalibrationSpreadsheet(roundTripCsv);
assert.equal(reparsed.equipment.length, 293);

// Calibration interval options
assert.equal(parseFrequencyMonths('6 Bulan'), 6);
assert.equal(parseFrequencyMonths('2 tahun'), 24);
assert.equal(parseFrequencyMonths('Lifetime'), 'lifetime');
assert.equal(parseFrequencyMonths('Belum Bisa Dikalibrasi'), 'not_calibratable');
assert.equal(normalizeFrequencyLabel('2 tahun'), '2 Tahun');
assert.equal(normalizeFrequencyLabel('12 bulan'), '1 Tahun');
assert.equal(computeNextCalibrationDate('2026-08-31', '6 Bulan'), '2027-02-28');
assert.equal(computeNextCalibrationDate('2026-01-15', '4 Tahun'), '2030-01-15');
assert.equal(computeNextCalibrationDate('2026-01-15', 'Lifetime'), 'Lifetime');
assert.equal(computeNextCalibrationDate('2026-01-15', 'Belum Bisa Dikalibrasi'), '');
const notCal = computeEquipmentStatus({ itemName: 'X', frekuensiKalibrasi: 'Belum Bisa Dikalibrasi', plannedCalibrationDate: '2026-01-01' }, '2026-12-31', '2026-11-26');
assert.equal(notCal.code, 'not_calibratable');
const pHalfYear = computeCalibrationProgress({ frekuensiKalibrasi: '6 Bulan', plannedCalibrationDate: '2027-02-26' }, '2026-11-26');
assert.ok(pHalfYear.percent > 40 && pHalfYear.percent < 60, `6-month cycle half way, got ${pHalfYear.percent}%`);

// Condition options
assert.equal(normalizeConditionLabel('Rusak / Pecah'), 'Rusak');
assert.equal(computeEquipmentStatus({ itemName: 'Y', condition: 'Progress Perbaikan', plannedCalibrationDate: '2027-01-01' }, '2026-12-31', '2026-11-26').code, 'repair');
assert.equal(computeEquipmentStatus({ itemName: 'Y', condition: 'Rusak', plannedCalibrationDate: '2027-01-01' }, '2026-12-31', '2026-11-26').code, 'broken');

// Vendor plan Excel workbook is a valid zip with one sheet per vendor + summary
const wb = buildVendorPlanWorkbook(parsed, { refDate: '2026-12-31', todayDate: '2026-11-26', scope: 'actionable' });
assert.equal(wb.buffer.readUInt32LE(0), 0x04034b50, 'xlsx must start with a zip local header');
assert.equal(wb.itemCount >= outdateCount + dueCount, true);
const readZipEntry = (buf, name) => {
  let off = 0;
  while (buf.readUInt32LE(off) === 0x04034b50) {
    const csize = buf.readUInt32LE(off + 18);
    const nlen = buf.readUInt16LE(off + 26);
    const xlen = buf.readUInt16LE(off + 28);
    const entryName = buf.slice(off + 30, off + 30 + nlen).toString('utf8');
    const dataStart = off + 30 + nlen + xlen;
    if (entryName === name) return zlib.inflateRawSync(buf.slice(dataStart, dataStart + csize)).toString('utf8');
    off = dataStart + csize;
  }
  return null;
};
const workbookXml = readZipEntry(wb.buffer, 'xl/workbook.xml');
assert.ok(workbookXml.includes('Ringkasan Vendor'));
assert.equal((workbookXml.match(/<sheet /g) || []).length, wb.vendorCount + 1);
const single = buildVendorPlanWorkbook(parsed, { refDate: '2026-12-31', todayDate: '2026-11-26', vendor: 'Vendor Belum Ditentukan' });
assert.equal(single.vendorCount, 1);

// ---------- Excel reader + update import ----------
assert.equal(excelSerialToIso(46300), '2026-10-05');
assert.equal(normalizeDateValue('15/03/2026'), '2026-03-15');
assert.equal(normalizeDateValue('3 Mar 2026'), '2026-03-03');
assert.equal(normalizeDateValue('5-Agu-25'), '2025-08-05');
assert.equal(normalizeDateValue('Lifetime'), 'Lifetime');

const db2 = JSON.parse(JSON.stringify(parsed));
const target = db2.equipment.find(e => /\//.test(e.internalNo || '') && db2.equipment.filter(x => x.internalNo === e.internalNo).length === 1);
const xbuf = buildXlsx([{
  name: 'Data',
  title: 'Judul',
  columns: ['Kode Alat', 'Nama Alat', 'Kondisi', 'Tgl Kalibrasi', 'Masa Berlaku', 'Brand', 'Kolom Aneh'].map(header => ({ header })),
  rows: [
    [target.internalNo, target.itemName, 'progress perbaikan', '2026-10-05', '2 tahun', '', 'x'],
    ['INT/BARU/1', 'Alat Baru', '', '2026-01-20', '1 Tahun', 'Merk', ''],
    ['', '', 'Baik', '', '', '', '']
  ]
}]);
assert.equal(readXlsx(xbuf)[0].rows.length >= 6, true);
const extracted = extractRecords(readSpreadsheet({ filename: 'x.xlsx', buffer: xbuf }).rows);
assert.deepEqual(extracted.unknownHeaders, ['Kolom Aneh']);
const plan = planUpdate(db2, extracted, { addNew: true });
assert.equal(plan.updates.length, 1);
assert.equal(plan.additions.length, 1);
const changed = Object.fromEntries(plan.updates[0].changes.map(c => [c.field, c.to]));
assert.equal(changed.condition, 'Progress Perbaikan');
assert.equal(changed.frekuensiKalibrasi, '2 Tahun');
assert.equal(changed.plannedCalibrationDate, '2028-10-05');
assert.equal('brand' in changed, false, 'blank cells must not clear data');
const before = db2.equipment.length;
applyUpdatePlan(db2, plan);
assert.equal(db2.equipment.length, before + 1);
assert.equal(db2.equipment.find(e => e.id === target.id).lastCalibrationDate, '2026-10-05');
assert.equal(db2.history[0].notes, 'Diperbarui lewat import Excel');
// Uploading the same file again changes nothing.
assert.equal(planUpdate(db2, extracted, { addNew: true }).updates.length, 0);
// Export → import round trip of the CSV produces no changes.
const rt = planUpdate(parsed, extractRecords(readSpreadsheet({ csvText: serializeCalibrationSpreadsheet(parsed) }).rows));
assert.equal(rt.updates.length, 0, JSON.stringify(rt.updates[0]));
assert.equal(rt.additions.length, 0);

// A running-number column ("ID" 1..n) instead of ID Sistem, rows shuffled: look-alike
// instruments (same name/brand/serial) must still pair with the right record.
{
  const F = ['itemName', 'brand', 'serialNo', 'internalNo', 'range', 'calibrationPoint', 'noCertificate', 'condition'];
  const shuffled = [...parsed.equipment].reverse();
  const rows = shuffled.map((e, i) => [String(i + 1), ...F.map(f => e[f] ?? '')]);
  const buf = buildXlsx([{ name: 'D', columns: ['ID', 'Item Name', 'Brand', 'Type/Serial No', 'Internal No.', 'Range', 'Calibration Point', 'No Certificate', 'Kondisi'].map(header => ({ header })), rows }]);
  const ex = extractRecords(readSpreadsheet({ filename: 'x.xlsx', buffer: buf }).rows);
  assert.ok(ex.fields.includes('stickerNo') && !ex.fields.includes('id'), 'running numbers become the sticker number, not ID Sistem');
  const p = planUpdate(parsed, ex);
  assert.equal(p.additions.length, 0, 'no duplicates');
  assert.equal(p.skipped.length, 0);
  assert.equal(p.updates.length, parsed.equipment.length, 'every instrument gets its sticker number');
  assert.ok(p.updates.every(u => u.changes.length === 1 && u.changes[0].field === 'stickerNo'), JSON.stringify(p.updates.find(u => u.changes.length !== 1)));
  const withStickers = JSON.parse(JSON.stringify(parsed));
  applyUpdatePlan(withStickers, p);
  const eqFor250 = withStickers.equipment.find(e => e.stickerNo === '250');
  assert.equal(eqFor250.itemName, shuffled[249].itemName);
  // Re-import: now matched by No. Stiker, nothing to change.
  assert.equal(planUpdate(withStickers, ex).updates.length, 0);
}

// ---------- Auth ----------
const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-auth-'));
const authStore = createAuthStore(authDir);
assert.equal(authStore.hasUsers(), false);
assert.throws(() => authStore.createUser('ad', 'rahasia123'));
assert.throws(() => authStore.createUser('admin', 'pendek'));
authStore.createUser('admin', 'rahasia123');
assert.equal(authStore.verifyPassword('admin', 'salah'), null);
const user = authStore.verifyPassword('ADMIN', 'rahasia123');
assert.ok(user);
const { token } = authStore.issueToken(user);
assert.equal(authStore.verifyToken(token).username, 'admin');
assert.equal(authStore.verifyToken(token.slice(0, -2) + 'xx'), null);
authStore.setPassword('admin', 'passwordbaru1');
assert.equal(authStore.verifyToken(token), null, 'password change must end old sessions');
assert.equal(createAuthStore(authDir).hasUsers(), true, 'accounts persist on disk');
fs.rmSync(authDir, { recursive: true, force: true });

console.log('ALL UNIT CHECKS PASSED: 293 items, condition, tags, validity progress bar, QR/Barcode SVG, anomalies, CSV round-trip, Excel update import, login.');
