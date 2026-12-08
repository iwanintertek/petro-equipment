import {
  inferInitialCondition,
  inferInitialTags,
  normalizeConditionLabel,
  normalizeFrequencyLabel
} from './statusEngine.mjs';

/**
 * RFC-4180 CSV parser & serializer for Petroleum Laboratory Calibration data.
 */

export function parseCSVRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  const src = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function cleanStr(val) {
  return (val ?? '').replace(/\s+/g, ' ').trim();
}

function cleanMultiline(val) {
  return (val ?? '').trim();
}

export function parseCalibrationSpreadsheet(csvText) {
  const rows = parseCSVRows(csvText);

  const meta = {
    title: 'LIST & SCHEDULE CALIBRATION INSTRUMENT PETROLEUM LABORATORY',
    subtitle: 'LIST OF EQUIPMENT',
    scheduleYear: '2026',
    referenceDate: '2026-12-31',
    todayDate: '2026-11-26',
    locationDate: 'Jakarta , March 3rd 2026',
    createdByName: 'Muflih Sihabudin',
    createdByRole: 'QAQC Coordinator',
    approvedByName: 'Ulfahanny Rachsetya Sandy',
    approvedByRole: 'Petroleum Chemistry Manager'
  };

  // Locate header row containing "Item Name"
  let headerIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    const first = (rows[i][0] || '').trim().toLowerCase();
    if (first === 'item name') {
      headerIdx = i;
      break;
    }
    const joined = rows[i].map(c => c.trim()).filter(Boolean);
    if (joined.some(c => c.includes('LIST & SCHEDULE CALIBRATION'))) {
      meta.title = joined.find(c => c.includes('LIST & SCHEDULE')) || meta.title;
    }
    if (rows[i][10] && /^\d{4}$/.test(rows[i][10].trim())) {
      meta.scheduleYear = rows[i][10].trim();
    }
    if (rows[i][15] && /^\d{4}-\d{2}-\d{2}$/.test(rows[i][15].trim())) {
      meta.referenceDate = rows[i][15].trim();
    }
  }

  if (headerIdx === -1) {
    throw new Error('Header row "Item Name" tidak ditemukan dalam file CSV.');
  }

  const equipment = [];
  let seq = 1;

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const nonEmpty = r.filter(c => c && c.trim() !== '');
    if (nonEmpty.length === 0) continue;

    const itemNameRaw = (r[0] || '').trim();
    const rowJoined = nonEmpty.join(' ');

    // Detect footer section
    if (!itemNameRaw && (
      rowJoined.includes('Jakarta') ||
      rowJoined.includes('Created By') ||
      rowJoined.includes('Approved By') ||
      rowJoined.includes('Muflih') ||
      rowJoined.includes('QAQC') ||
      rowJoined === 'NaN NaN'
    )) {
      if (rowJoined.includes('Jakarta')) {
        meta.locationDate = nonEmpty[0].trim();
      }
      continue;
    }

    if (!itemNameRaw) continue;

    const id = `EQ-${String(seq).padStart(4, '0')}`;
    seq++;

    const eqObj = {
      id,
      scanCode: cleanStr(r[3]) || id,
      itemName: cleanStr(r[0]),
      brand: cleanStr(r[1]),
      serialNo: cleanMultiline(r[2]),
      internalNo: cleanStr(r[3]),
      analisis: cleanStr(r[4]),
      range: cleanStr(r[5]),
      calibrationPoint: cleanMultiline(r[6]),
      position: cleanStr(r[7]),
      costcode: cleanStr(r[8]),
      frekuensiKalibrasi: normalizeFrequencyLabel(cleanStr(r[9])),
      lastCalibrationDate: cleanStr(r[10]),
      plannedCalibrationDate: cleanStr(r[11]),
      vendor: cleanStr(r[12]),
      noCertificate: cleanStr(r[13]),
      pilihanVendor: cleanStr(r[14]),
      statusCalibrate: cleanStr(r[15]),
      condition: cleanStr(r[16]) || '',
      tags: cleanStr(r[17]) ? cleanStr(r[17]).split('|').map(t => t.trim()).filter(Boolean) : [],
      photoUrl: '',
      certificateFileUrl: '',
      pmFiles: [],
      notes: ''
    };
    eqObj.condition = normalizeConditionLabel(inferInitialCondition(eqObj));
    eqObj.tags = inferInitialTags(eqObj);
    equipment.push(eqObj);
  }

  // Build initial calibration history from existing lastCalibrationDate records
  const history = [];
  for (const eq of equipment) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(eq.lastCalibrationDate)) {
      history.push({
        id: `HIST-${eq.id}-INIT`,
        equipmentId: eq.id,
        itemName: eq.itemName,
        internalNo: eq.internalNo,
        calibrationDate: eq.lastCalibrationDate,
        plannedNextDate: eq.plannedCalibrationDate,
        vendor: eq.vendor || eq.pilihanVendor || '-',
        noCertificate: eq.noCertificate || '-',
        result: (eq.noCertificate || '').toLowerCase().includes('not ok') ? 'Not Ok' : 'OK',
        notes: 'Data awal dari lembar kerja QAQC'
      });
    }
  }

  return { meta, equipment, history };
}

function escapeCsvCell(val) {
  const s = val == null ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

export function serializeCalibrationSpreadsheet({ meta, equipment }) {
  const lines = [];
  const blank16 = ','.repeat(15);
  lines.push(blank16);
  lines.push(blank16);
  lines.push(blank16);
  lines.push(`${escapeCsvCell(meta.title)},,,,,,,,,,,,,,,`);
  lines.push(`${escapeCsvCell(meta.subtitle || 'LIST OF EQUIPMENT')},,,,,,,,,,Schedule,,,,,`);
  lines.push(`,,,,,,,,,,${escapeCsvCell(meta.scheduleYear)},,,,,${escapeCsvCell(meta.referenceDate)}`);
  lines.push(
    'Item Name,Brand,Type/Serial No,Internal No.,Analisis,Range,Calibration Point,Position (Status),Costcode,Frekuensi Kalibrasi,Last Calibration Date ,Planned Calibration Date, Vendor,No Certificate,Pilihan Vendor,Status Calibrate,Kondisi,Tags Analisis,ID Sistem,No. Stiker'
  );

  for (const eq of equipment) {
    lines.push(
      [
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
        eq.vendor,
        eq.noCertificate,
        eq.pilihanVendor,
        eq.statusCalibrate,
        eq.condition,
        (eq.tags || []).join('|'),
        eq.id,
        eq.stickerNo
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  lines.push(blank16);
  lines.push(`,,,,,,,,,,,,${escapeCsvCell(meta.locationDate)},,,`);
  lines.push(',,,,,,,,,Created By,,,Approved By,,,');
  lines.push(',,,,,,,,,NaN,,,NaN,,,');
  lines.push(`,,,,,,,,,${escapeCsvCell(meta.createdByName)},,,${escapeCsvCell(meta.approvedByName)},,,`);
  lines.push(`,,,,,,,,,${escapeCsvCell(meta.createdByRole)},,,${escapeCsvCell(meta.approvedByRole)},,,`);

  return lines.join('\n') + '\n';
}
