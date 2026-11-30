import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseCalibrationSpreadsheet, serializeCalibrationSpreadsheet } from '../lib/csvParser.mjs';
import {
  computeEquipmentStatus,
  computeCalibrationProgress,
  detectAnomalies
} from '../lib/statusEngine.mjs';
import { generateQrSvg, generateCode39Svg } from '../lib/qrCode.mjs';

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
assert.equal(pecah.condition, 'Rusak / Pecah');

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

console.log('ALL UNIT CHECKS PASSED: 293 items, condition, tags, validity progress bar, QR/Barcode SVG, anomalies, CSV round-trip.');
