/**
 * Shared calibration status engine, validity progress bar calculator, and anomaly detector.
 */

/** Pilihan baku masa berlaku kalibrasi. */
export const FREQUENCY_OPTIONS = [
  '6 Bulan',
  '1 Tahun',
  '2 Tahun',
  '3 Tahun',
  '4 Tahun',
  '5 Tahun',
  'Lifetime',
  'Belum Bisa Dikalibrasi'
];

/** Pilihan baku kondisi alat. */
export const CONDITION_OPTIONS = ['Baik', 'Rusak', 'Progress Perbaikan'];

const NOT_CALIBRATABLE_RE = /(belum|tidak)\s*(bisa|dapat)\s*di\s*kalibrasi|not\s*calibratable/;

export function isNotCalibratableFrequency(freqStr) {
  return NOT_CALIBRATABLE_RE.test(String(freqStr || '').trim().toLowerCase());
}

/**
 * Parses a calibration interval into months.
 * Returns a number of months, 'lifetime', 'daily', 'not_calibratable', or null.
 */
export function parseFrequencyMonths(freqStr) {
  if (!freqStr) return null;
  const trimmed = String(freqStr).trim().toLowerCase();
  if (trimmed === 'lifetime') return 'lifetime';
  if (trimmed === 'daily') return 'daily';
  if (isNotCalibratableFrequency(trimmed)) return 'not_calibratable';
  const years = trimmed.match(/(\d+(?:[.,]\d+)?)\s*(tahun|thn|years?|yrs?)\b/);
  if (years) return Math.round(parseFloat(years[1].replace(',', '.')) * 12);
  const months = trimmed.match(/(\d+)\s*(bulan|bln|months?)\b/);
  if (months) return parseInt(months[1], 10);
  return null;
}

/** Backwards-compatible: interval in (possibly fractional) years. */
export function parseFrequencyYears(freqStr) {
  const m = parseFrequencyMonths(freqStr);
  if (typeof m === 'number') return m / 12;
  return m;
}

/** Normalises free-text interval ("2 tahun", "12 bulan") to a canonical label. */
export function normalizeFrequencyLabel(freqStr) {
  const raw = String(freqStr ?? '').trim();
  if (!raw) return '';
  const m = parseFrequencyMonths(raw);
  if (m === 'lifetime') return 'Lifetime';
  if (m === 'daily') return 'Daily';
  if (m === 'not_calibratable') return 'Belum Bisa Dikalibrasi';
  if (typeof m === 'number' && m > 0) {
    return m % 12 === 0 ? `${m / 12} Tahun` : `${m} Bulan`;
  }
  return raw;
}

/** Normalises legacy condition labels to the current set. */
export function normalizeConditionLabel(cond) {
  const c = String(cond ?? '').trim();
  if (!c) return '';
  const low = c.toLowerCase();
  if (low === 'rusak / pecah' || low === 'rusak/pecah' || low === 'rusak' || low === 'pecah') return 'Rusak';
  if (low === 'progress perbaikan' || low === 'dalam perbaikan' || low === 'perbaikan') return 'Progress Perbaikan';
  if (low === 'baik') return 'Baik';
  return c;
}

export function isIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

/** Adds calendar months, clamping to the last day of the target month (31 Jan + 1 bln = 28/29 Feb). */
export function addMonthsToIso(isoDate, months) {
  if (!isIsoDate(isoDate) || !Number.isFinite(months)) return '';
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

export function addYearsToIso(isoDate, years) {
  if (!Number.isFinite(years)) return '';
  return addMonthsToIso(isoDate, Math.round(years * 12));
}

/**
 * Next planned calibration date from a calibration date and interval label.
 * Returns ISO date, 'Lifetime', or '' (not applicable / unknown).
 */
export function computeNextCalibrationDate(calDate, freqStr) {
  const m = parseFrequencyMonths(freqStr);
  if (m === 'lifetime') return 'Lifetime';
  if (typeof m === 'number' && m > 0) return addMonthsToIso(calDate, m);
  return '';
}

export function daysBetween(dateA, dateB) {
  if (!isIsoDate(dateA) || !isIsoDate(dateB)) return null;
  const a = new Date(dateA + 'T00:00:00Z').getTime();
  const b = new Date(dateB + 'T00:00:00Z').getTime();
  return Math.round((b - a) / 86400000);
}

export function inferInitialCondition(item) {
  if (item.condition) return item.condition;
  const nameLower = (item.itemName || '').toLowerCase();
  const certLower = (item.noCertificate || '').toLowerCase();
  const calPointLower = (item.calibrationPoint || '').toLowerCase();
  if (nameLower.includes('pecah') || nameLower.includes('rusak')) return 'Rusak';
  if (nameLower.includes('tidak dikalibrasi')) return 'Tidak Aktif';
  if (certLower.includes('not ok') || calPointLower.includes('not ok')) return 'Perlu Perawatan';
  return 'Baik';
}

export function inferInitialTags(item) {
  if (Array.isArray(item.tags) && item.tags.length > 0) return item.tags;
  const tags = new Set();
  const analisis = (item.analisis || '').trim();
  if (analisis && analisis !== '-') {
    for (const part of analisis.split(/[,;/]+/)) {
      const cleaned = part.trim();
      if (cleaned && cleaned !== '-') tags.add(cleaned);
    }
  }
  const pos = (item.position || '').trim();
  if (pos && ['PVT', 'PETCHEM', 'OCM', 'Geoscience'].some(k => pos.toUpperCase().includes(k.toUpperCase()))) {
    if (pos.includes('Jadestone')) tags.add('Jadestone');
    if (pos.includes('Bangkanai')) tags.add('Medco Bangkanai');
  }
  if (pos.toLowerCase().includes('bangkanai')) tags.add('Medco Bangkanai');
  const name = (item.itemName || '').trim();
  if (name.toLowerCase().includes('thermometer')) tags.add('Thermometer');
  if (name.toLowerCase().includes('hydrometer')) tags.add('Hydrometer');
  if (name.toLowerCase().includes('pressure gauge')) tags.add('Pressure');
  if (name.toLowerCase().includes('balance')) tags.add('Massa');
  return Array.from(tags);
}

/**
 * Computes effective calibration status relative to referenceDate (YYYY-MM-DD)
 * and todayDate (YYYY-MM-DD).
 */
export function computeEquipmentStatus(item, referenceDate = '2026-12-31', todayDate = '2026-11-26') {
  const nameLower = (item.itemName || '').toLowerCase();
  const condLower = (item.condition || '').toLowerCase();
  const freqLower = (item.frekuensiKalibrasi || '').trim().toLowerCase();
  const lastLower = (item.lastCalibrationDate || '').trim().toLowerCase();
  const planned = (item.plannedCalibrationDate || '').trim();
  const plannedLower = planned.toLowerCase();
  const certLower = (item.noCertificate || '').trim().toLowerCase();
  const calPointLower = (item.calibrationPoint || '').trim().toLowerCase();

  if (nameLower.includes('pecah') || nameLower.includes('rusak') || condLower.includes('rusak') || condLower.includes('pecah')) {
    return {
      code: 'broken',
      label: 'Rusak',
      severity: 'critical',
      daysLeft: null
    };
  }

  if (condLower.includes('perbaikan')) {
    const planned0 = (item.plannedCalibrationDate || '').trim();
    return {
      code: 'repair',
      label: 'Progress Perbaikan',
      severity: 'repair',
      daysLeft: isIsoDate(planned0) ? daysBetween(todayDate, planned0) : null
    };
  }

  if (isNotCalibratableFrequency(freqLower)) {
    return {
      code: 'not_calibratable',
      label: 'Belum Bisa Dikalibrasi',
      severity: 'muted',
      daysLeft: null
    };
  }

  if (nameLower.includes('tidak dikalibrasi') || condLower === 'tidak aktif') {
    return {
      code: 'inactive',
      label: 'Tidak Dikalibrasi',
      severity: 'muted',
      daysLeft: null
    };
  }

  if (freqLower === 'lifetime' || plannedLower === 'lifetime') {
    return {
      code: 'lifetime',
      label: 'Lifetime',
      severity: 'info',
      daysLeft: null
    };
  }

  if (lastLower === 'daily') {
    return {
      code: 'daily',
      label: 'Daily Check',
      severity: 'info',
      daysLeft: null
    };
  }

  if (lastLower === 'new' || lastLower === 'baru') {
    if (!isIsoDate(planned)) {
      if (item.statusCalibrate && item.statusCalibrate.toLowerCase().includes('outdate')) {
        return {
          code: 'outdate',
          label: 'Needs Calibrate (Baru / Belum Kalibrasi)',
          severity: 'danger',
          daysLeft: null
        };
      }
      return {
        code: 'new',
        label: 'Baru (Belum Terjadwal)',
        severity: 'warning',
        daysLeft: null
      };
    }
  }

  if (!isIsoDate(planned)) {
    return {
      code: 'unscheduled',
      label: 'Belum Ada Jadwal',
      severity: 'warning',
      daysLeft: null
    };
  }

  const daysFromToday = daysBetween(todayDate, planned);
  const daysFromRef = daysBetween(referenceDate, planned);

  if (daysFromToday < 0) {
    return {
      code: 'outdate',
      label: 'Needs Calibrate (Outdate)',
      severity: 'danger',
      daysLeft: daysFromToday
    };
  }

  if (daysFromRef <= 0) {
    return {
      code: 'due',
      label: 'Needs Calibrate',
      severity: 'warning',
      daysLeft: daysFromToday
    };
  }

  if (certLower.includes('not ok') || calPointLower.includes('not ok')) {
    return {
      code: 'not_ok',
      label: 'Valid (Catatan Not Ok)',
      severity: 'warning',
      daysLeft: daysFromToday
    };
  }

  return {
    code: 'valid',
    label: 'Terkalibrasi / Valid',
    severity: 'success',
    daysLeft: daysFromToday
  };
}

/**
 * Computes validity countdown bar percentage & color.
 * Bar shrinks (100% -> 0%) and shifts green -> yellow -> orange -> red as expiry approaches.
 */
export function computeCalibrationProgress(item, todayDate = '2026-11-26') {
  const statusObj = computeEquipmentStatus(item, todayDate, todayDate);
  if (statusObj.code === 'broken' || statusObj.code === 'inactive' || statusObj.code === 'not_calibratable') {
    return {
      applicable: false,
      percent: 0,
      color: '#7a8196',
      text: statusObj.label,
      state: statusObj.code
    };
  }
  if (statusObj.code === 'lifetime' || statusObj.code === 'daily') {
    return {
      applicable: true,
      percent: 100,
      color: '#282F44',
      text: statusObj.code === 'lifetime' ? 'Berlaku Lifetime' : 'Verifikasi Harian',
      state: 'infinite'
    };
  }

  const planned = (item.plannedCalibrationDate || '').trim();
  if (!isIsoDate(planned)) {
    return {
      applicable: false,
      percent: 0,
      color: '#A9AEBC',
      text: 'Belum terjadwal',
      state: 'unscheduled'
    };
  }

  const remainingDays = daysBetween(todayDate, planned);
  if (remainingDays <= 0) {
    return {
      applicable: true,
      percent: 0,
      color: '#CC4141',
      text: remainingDays === 0 ? 'Habis hari ini' : `Lewat ${Math.abs(remainingDays)} hari`,
      state: 'expired'
    };
  }

  // Determine cycle length from lastCalibrationDate -> plannedCalibrationDate, fallback to frequency years
  let totalDays = null;
  const last = (item.lastCalibrationDate || '').trim();
  if (isIsoDate(last)) {
    const span = daysBetween(last, planned);
    if (span && span > 0) totalDays = span;
  }
  if (!totalDays) {
    const months = parseFrequencyMonths(item.frekuensiKalibrasi);
    totalDays = typeof months === 'number' && months > 0 ? Math.round(months * 30.44) : 365;
  }

  const rawPct = Math.round((remainingDays / totalDays) * 100);
  const percent = Math.max(4, Math.min(100, rawPct));

  let color = '#1E9566'; // green > 50%
  let state = 'healthy';
  if (percent <= 15 || remainingDays <= 30) {
    color = '#CC4141'; // critical red, very thin bar
    state = 'critical';
  } else if (percent <= 30 || remainingDays <= 60) {
    color = '#D9792B'; // orange
    state = 'warning-high';
  } else if (percent <= 55) {
    color = '#E6AF2E'; // Intertek gold
    state = 'warning';
  }

  return {
    applicable: true,
    percent,
    color,
    text: `Sisa ${remainingDays} hari (${percent}%)`,
    state
  };
}

export function detectAnomalies(items) {
  const internalCounts = new Map();
  for (const item of items) {
    const key = (item.internalNo || '').trim();
    if (key && key.toLowerCase() !== 'tidak jelas') {
      internalCounts.set(key, (internalCounts.get(key) || 0) + 1);
    }
  }

  const issues = [];
  for (const item of items) {
    const itemIssues = [];
    const nameLower = (item.itemName || '').toLowerCase();
    const condLower = (item.condition || '').toLowerCase();
    const last = (item.lastCalibrationDate || '').trim();
    const planned = (item.plannedCalibrationDate || '').trim();
    const cert = (item.noCertificate || '').trim();
    const internal = (item.internalNo || '').trim();
    const calPoint = (item.calibrationPoint || '').trim();

    if (nameLower.includes('pecah') || nameLower.includes('rusak') || condLower.includes('rusak') || condLower.includes('pecah')) {
      itemIssues.push({ type: 'condition', message: 'Alat ditandai Rusak / Pecah' });
    }
    if (cert.toLowerCase().includes('not ok') || calPoint.toLowerCase().includes('not ok')) {
      itemIssues.push({ type: 'cert_not_ok', message: 'Sertifikat / titik kalibrasi mengandung keterangan (Not Ok)' });
    }
    if (cert.toLowerCase() === 'd') {
      itemIssues.push({ type: 'placeholder_cert', message: 'No Certificate berisi placeholder "d"' });
    }
    if (last.toLowerCase() === 'nan') {
      itemIssues.push({ type: 'missing_date', message: 'Last Calibration Date bernilai "NaN"' });
    }
    if ((last.toLowerCase() === 'new' || last.toLowerCase() === 'baru') && !isIsoDate(planned)) {
      itemIssues.push({ type: 'new_uncalibrated', message: 'Alat baru belum memiliki tanggal rencana kalibrasi' });
    }
    if (internal && internalCounts.get(internal) > 1) {
      itemIssues.push({ type: 'duplicate_internal', message: `Internal No. duplikat (${internal})` });
    }
    if (internal.toLowerCase() === 'tidak jelas' || (item.serialNo || '').trim().toLowerCase() === 'tidak jelas') {
      itemIssues.push({ type: 'unclear_id', message: 'Serial No. atau Internal No. tercatat "Tidak Jelas"' });
    }
    if (itemIssues.length > 0) {
      issues.push({
        id: item.id,
        itemName: item.itemName,
        internalNo: item.internalNo,
        serialNo: item.serialNo,
        position: item.position,
        issues: itemIssues
      });
    }
  }
  return issues;
}
