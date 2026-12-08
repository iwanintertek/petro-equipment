import { computeEquipmentStatus } from './statusEngine.mjs';
import { buildXlsx, STYLE } from './xlsxWriter.mjs';

export const ACTIONABLE_CODES = ['outdate', 'due', 'new', 'unscheduled', 'not_ok'];
export const UNASSIGNED_VENDOR = 'Vendor Belum Ditentukan';

const STATUS_ORDER = { outdate: 1, due: 2, not_ok: 3, new: 4, unscheduled: 5, repair: 6, valid: 7 };

export function vendorKey(eq) {
  return (eq.pilihanVendor || eq.vendor || '').trim() || UNASSIGNED_VENDOR;
}

/** Groups equipment per vendor, with computed status. */
export function groupPlanByVendor(equipment, { refDate, todayDate, scope = 'actionable' }) {
  const groups = new Map();
  for (const eq of equipment) {
    const status = computeEquipmentStatus(eq, refDate, todayDate);
    if (scope === 'actionable' && !ACTIONABLE_CODES.includes(status.code)) continue;
    const key = vendorKey(eq);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ eq, status });
  }
  for (const list of groups.values()) {
    list.sort((a, b) =>
      (STATUS_ORDER[a.status.code] ?? 50) - (STATUS_ORDER[b.status.code] ?? 50) ||
      String(a.eq.plannedCalibrationDate || '9999').localeCompare(String(b.eq.plannedCalibrationDate || '9999'))
    );
  }
  return new Map([...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])));
}

const COLUMNS = [
  { header: 'No', width: 5 },
  { header: 'Item Name', width: 30 },
  { header: 'Brand', width: 16 },
  { header: 'Type / Serial No', width: 20 },
  { header: 'Internal No.', width: 20 },
  { header: 'Analisis', width: 18 },
  { header: 'Range', width: 16 },
  { header: 'Calibration Point', width: 26 },
  { header: 'Posisi / Lab', width: 16 },
  { header: 'Costcode', width: 9 },
  { header: 'Masa Berlaku', width: 13 },
  { header: 'Last Calibration', width: 14 },
  { header: 'Planned Calibration', width: 14 },
  { header: 'Sisa Hari', width: 9 },
  { header: 'Status', width: 24 },
  { header: 'Kondisi', width: 16 },
  { header: 'Vendor Terakhir', width: 20 },
  { header: 'No Certificate', width: 26 },
  { header: 'Tags Analisis', width: 24 },
  { header: 'Estimasi Biaya', width: 14 },
  { header: 'Catatan PR/PO', width: 24 }
];

function rowFor(idx, { eq, status }) {
  return [
    { v: idx + 1, s: STYLE.cellCenter },
    eq.itemName,
    eq.brand,
    eq.serialNo,
    eq.internalNo,
    eq.analisis,
    eq.range,
    eq.calibrationPoint,
    eq.position,
    eq.costcode,
    eq.frekuensiKalibrasi,
    eq.lastCalibrationDate,
    eq.plannedCalibrationDate,
    typeof status.daysLeft === 'number' ? { v: status.daysLeft, s: STYLE.cellCenter } : '',
    status.label,
    eq.condition,
    eq.vendor,
    eq.noCertificate,
    (eq.tags || []).join(', '),
    '',
    eq.notes || ''
  ];
}

function rowStyleFor({ status }) {
  if (status.code === 'outdate') return STYLE.cellDanger;
  if (status.code === 'due') return STYLE.cellWarning;
  if (status.code === 'repair' || status.code === 'broken') return STYLE.cellMuted;
  return STYLE.cell;
}

/**
 * Builds the vendor calibration plan workbook.
 * Returns { buffer, vendorCount, itemCount }.
 */
export function buildVendorPlanWorkbook(db, { refDate, todayDate, scope = 'actionable', vendor = '' }) {
  let groups = groupPlanByVendor(db.equipment || [], { refDate, todayDate, scope });
  if (vendor) {
    groups = new Map([[vendor, groups.get(vendor) || []]]);
  }

  const meta = db.meta || {};
  const scopeLabel = scope === 'actionable'
    ? 'Hanya alat yang perlu kalibrasi (Outdate, Due, Baru, Belum Terjadwal, Catatan Not Ok)'
    : 'Seluruh alat';
  const subtitle = `Hari ini: ${todayDate} · Cutoff jadwal: ${refDate} · ${scopeLabel}`;

  const sheets = [];
  let itemCount = 0;

  if (!vendor) {
    const summaryRows = [];
    const summaryStyles = [];
    let i = 0;
    for (const [name, list] of groups) {
      const c = (code) => list.filter(x => x.status.code === code).length;
      summaryRows.push([
        { v: ++i, s: STYLE.cellCenter },
        name,
        { v: list.length, s: STYLE.cellCenter },
        { v: c('outdate'), s: STYLE.cellCenter },
        { v: c('due'), s: STYLE.cellCenter },
        { v: c('new') + c('unscheduled'), s: STYLE.cellCenter },
        { v: c('not_ok'), s: STYLE.cellCenter },
        list.map(x => x.eq.plannedCalibrationDate).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d || '')).sort()[0] || '-'
      ]);
      summaryStyles.push(STYLE.cell);
    }
    const total = [...groups.values()].reduce((n, l) => n + l.length, 0);
    summaryRows.push([
      '',
      { v: 'TOTAL', s: STYLE.label },
      { v: total, s: STYLE.label },
      '', '', '', '', ''
    ]);
    summaryStyles.push(STYLE.label);
    sheets.push({
      name: 'Ringkasan Vendor',
      title: `RENCANA KALIBRASI PER VENDOR — ${meta.scheduleYear || ''}`.trim(),
      subtitle,
      columns: [
        { header: 'No', width: 5 },
        { header: 'Vendor', width: 34 },
        { header: 'Jumlah Alat', width: 12 },
        { header: 'Outdate', width: 10 },
        { header: 'Due s/d Cutoff', width: 13 },
        { header: 'Baru / Belum Terjadwal', width: 14 },
        { header: 'Catatan Not Ok', width: 12 },
        { header: 'Plan Terdekat', width: 14 }
      ],
      rows: summaryRows,
      rowStyles: summaryStyles,
      autoFilter: false
    });
  }

  for (const [name, list] of groups) {
    itemCount += list.length;
    sheets.push({
      name,
      title: `Rencana Kalibrasi — ${name} (${list.length} alat)`,
      subtitle,
      columns: COLUMNS,
      rows: list.map((x, i) => rowFor(i, x)),
      rowStyles: list.map(rowStyleFor)
    });
  }

  if (sheets.length === 0) {
    sheets.push({ name: 'Rencana Kalibrasi', title: 'Tidak ada data', columns: COLUMNS, rows: [] });
  }

  return { buffer: buildXlsx(sheets), vendorCount: groups.size, itemCount };
}
