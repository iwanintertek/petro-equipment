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
import { findDatesInFilename, planCertificateBatch, applyCalibration } from '../lib/certificateBulk.mjs';
import { legacyRedirectTarget } from '../lib/domainRedirect.mjs';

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

// ---------- Bulk certificate upload ----------
{
  const sample = 'THERMOMETER 5 C_ASTM S 5 C - 11_2204650_21APR2026_EKI - 260380 V_20 April 2026.pdf';
  assert.deepEqual(findDatesInFilename(sample), ['2026-04-21', '2026-04-20']);
  assert.deepEqual(findDatesInFilename('PRESSURE GAUGE_E2016-01-1B_23JAN2026.pdf'), ['2026-01-23']);
  assert.deepEqual(findDatesInFilename('Oven 3 Agustus 2026.pdf'), ['2026-08-03']);
  assert.deepEqual(findDatesInFilename('x 2026-04-20.pdf'), ['2026-04-20']);
  assert.deepEqual(findDatesInFilename('x 31-02-2026.pdf'), [], 'impossible dates are ignored');
  assert.deepEqual(findDatesInFilename('Memmert UN 200 - EKI - 260096 B.pdf'), []);

  const certDb = {
    equipment: [
      { id: 'EQ-0172', itemName: 'Thermometer 5C', serialNo: 'ASTM S5C-11 ; 2204650', internalNo: 'INT/PET/CHE/T.06', frekuensiKalibrasi: '1 Tahun', lastCalibrationDate: '2025-04-21' },
      { id: 'EQ-0168', itemName: 'Thermometer 5C', serialNo: 'ASTM S5C-11 ; 2204651', internalNo: '', frekuensiKalibrasi: '1 Tahun', lastCalibrationDate: '' },
      { id: 'EQ-0068', itemName: 'Hydrometer', serialNo: 'Cat No 11-556C; S/N 701041', internalNo: '', frekuensiKalibrasi: '1 Tahun' },
      { id: 'EQ-0039', itemName: 'Flowmeter', serialNo: '56056', internalNo: '' },
      { id: 'EQ-0103', itemName: 'Micro Carbon Residue (Oven)', serialNo: 'ACR-M3;SN : 56056', internalNo: '' },
      { id: 'EQ-0090', itemName: 'Buret', serialNo: 'Class A/ N/A', internalNo: '' }
    ],
    history: []
  };
  const [thermo, hydro, shared, buret, nothing] = planCertificateBatch(certDb, [
    sample,
    'Hydrometer 0.820-0.890 - 701041 (B12251075).pdf',
    '02. Flowmeter MCRT (56056) - ES.11289.25122619.pdf',
    'Buret 25 mL - EKI-250816 A (Not Ok).pdf',
    'Random scan.pdf'
  ]);
  assert.equal(thermo.status, 'match');
  assert.equal(thermo.equipmentId, 'EQ-0172', 'serial number in the name picks the instrument, not the sibling with the same name');
  assert.equal(thermo.calibrationDate, '2026-04-20', 'the last date in the name is the calibration date');
  assert.equal(hydro.equipmentId, 'EQ-0068', '"S/N 701041" matches the bare number');
  assert.equal(shared.status, 'ambiguous', 'a serial shared by two instruments is never guessed');
  assert.deepEqual(shared.candidates.slice(0, 2).map(c => c.id).sort(), ['EQ-0039', 'EQ-0103']);
  assert.notEqual(buret.status, 'match', 'N/A serials never match automatically');
  assert.equal(buret.result, 'Not Ok');
  assert.equal(nothing.status, 'none');

  const eq = certDb.equipment[0];
  const applied = applyCalibration(certDb, eq, { calibrationDate: '2026-04-20', noCertificate: sample, certificateFileUrl: '/uploads/certificate/x.pdf', keepNewer: true });
  assert.equal(applied.historyOnly, false);
  assert.equal(eq.lastCalibrationDate, '2026-04-20');
  assert.equal(eq.plannedCalibrationDate, '2027-04-20');
  assert.equal(eq.noCertificate, sample);
  assert.equal(eq.certificateFileUrl, '/uploads/certificate/x.pdf');
  // A few days older = correction of the same calibration (issue date vs calibration date): applied.
  const corrected = applyCalibration(certDb, eq, { calibrationDate: '2026-04-18', noCertificate: sample, certificateFileUrl: '/uploads/certificate/x.pdf', keepNewer: true });
  assert.equal(corrected.historyOnly, false);
  assert.equal(eq.lastCalibrationDate, '2026-04-18');
  assert.equal(eq.plannedCalibrationDate, '2027-04-18');
  applyCalibration(certDb, eq, { calibrationDate: '2026-04-20', noCertificate: sample, certificateFileUrl: '/uploads/certificate/x.pdf', keepNewer: true });
  const older = applyCalibration(certDb, eq, { calibrationDate: '2025-04-21', noCertificate: 'old.pdf', certificateFileUrl: '/uploads/certificate/old.pdf', keepNewer: true });
  assert.equal(older.historyOnly, true, 'an older certificate does not replace a newer one');
  assert.equal(eq.lastCalibrationDate, '2026-04-20');
  assert.equal(eq.noCertificate, sample);
  assert.equal(certDb.history.length, 4, 'every certificate is in the history');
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

// Legacy domain redirect keeps path and query
assert.equal(legacyRedirectTarget('equipment.vector-intertek.web.id', '/m?code=ABC%20123&x=1'),
  'https://petro-equipment.vectorsync.web.id/m?code=ABC%20123&x=1');
assert.equal(legacyRedirectTarget('Equipment.Vector-Intertek.web.id:443', '/'), 'https://petro-equipment.vectorsync.web.id/');
assert.equal(legacyRedirectTarget('petro-equipment.vectorsync.web.id', '/m'), null);
assert.equal(legacyRedirectTarget('localhost:3456', '/'), null);
assert.equal(legacyRedirectTarget(undefined, '/'), null);

console.log('ALL UNIT CHECKS PASSED: 293 items, condition, tags, validity progress bar, QR/Barcode SVG, anomalies, CSV round-trip, Excel update import, bulk certificates, login, domain redirect.');
