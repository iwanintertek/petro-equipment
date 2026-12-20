import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCalibrationSpreadsheet, serializeCalibrationSpreadsheet } from './lib/csvParser.mjs';
import {
  inferInitialCondition,
  inferInitialTags,
  normalizeConditionLabel,
  normalizeFrequencyLabel
} from './lib/statusEngine.mjs';
import { seedDatabase, getDataDir } from './lib/seed.mjs';
import { buildVendorPlanWorkbook } from './lib/vendorPlanExport.mjs';
import { buildXlsx } from './lib/xlsxWriter.mjs';
import {
  readSpreadsheet,
  rowsToCsv,
  extractRecords,
  planUpdate,
  applyUpdatePlan,
  summarizePlan
} from './lib/importer.mjs';
import { planCertificateBatch, applyCalibration } from './lib/certificateBulk.mjs';
import { legacyRedirectTarget } from './lib/domainRedirect.mjs';
import { createHubApi } from './lib/hubApi.mjs';
import {
  createAuthStore,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
  SESSION_COOKIE
} from './lib/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const dataDir = getDataDir();
const uploadsDir = path.join(dataDir, 'uploads');
const dbPath = path.join(dataDir, 'calibration-db.json');
const PORT = Number(process.env.PORT) || 3456;
// Changes on every start (= every deploy). HTML references assets under /v/<ASSET_VERSION>/,
// so browsers and the CDN never keep serving a stale CSS/JS after a deploy.
const ASSET_VERSION = Date.now().toString(36);
const HOST = process.env.HOST || '0.0.0.0';

const auth = createAuthStore(dataDir);
if (!auth.hasUsers() && process.env.APP_USERNAME && process.env.APP_PASSWORD) {
  auth.createUser(process.env.APP_USERNAME, process.env.APP_PASSWORD);
  console.log(`Created login account "${process.env.APP_USERNAME}" from APP_USERNAME/APP_PASSWORD.`);
}

// Command Center connector (/hub-api/*): HMAC-signed, bypasses the login check below. Disabled unless HUB_KEY is set.
const hubApi = createHubApi({ auth, ensureDb, dataDir });

// Reachable without logging in. Versioned /v/<ver>/ assets (CSS/JS, no data) are public too.
const PUBLIC_PATHS = new Set([
  '/health', '/login', '/icon.svg', '/manifest.webmanifest', '/favicon.ico',
  '/api/auth/status', '/api/auth/login', '/api/auth/setup', '/api/auth/logout'
]);

function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim();
}

function isHttps(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || Boolean(req.socket.encrypted);
}

function safeNext(raw) {
  const v = String(raw || '');
  return v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/login') ? v : '/';
}

function backupDb(reason) {
  if (!fs.existsSync(dbPath)) return;
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(dbPath, path.join(dir, `calibration-db-${stamp}-${reason}.json`));
  const files = fs.readdirSync(dir).filter(f => f.startsWith('calibration-db-')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 20))) fs.unlinkSync(path.join(dir, f));
}

const ALLOWED_UPLOAD_CATEGORIES = new Set(['photo', 'certificate', 'pm']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ico': 'image/x-icon'
};

for (const cat of ALLOWED_UPLOAD_CATEGORIES) {
  fs.mkdirSync(path.join(uploadsDir, cat), { recursive: true });
}

function normalizeEquipmentRecord(item) {
  const out = { ...item };
  if (!out.condition) out.condition = inferInitialCondition(out);
  if (!Array.isArray(out.tags)) {
    out.tags = typeof out.tags === 'string'
      ? out.tags.split(/[,|]+/).map(t => t.trim()).filter(Boolean)
      : inferInitialTags(out);
  }
  if (!out.scanCode) out.scanCode = out.internalNo || out.id;
  if (out.photoUrl === undefined) out.photoUrl = '';
  if (out.certificateFileUrl === undefined) out.certificateFileUrl = '';
  if (!Array.isArray(out.pmFiles)) out.pmFiles = [];
  out.condition = normalizeConditionLabel(out.condition) || 'Baik';
  out.frekuensiKalibrasi = normalizeFrequencyLabel(out.frekuensiKalibrasi);
  return out;
}

function needsNormalization(eq) {
  return eq.condition === undefined ||
    !Array.isArray(eq.tags) ||
    !Array.isArray(eq.pmFiles) ||
    !eq.scanCode ||
    normalizeConditionLabel(eq.condition) !== eq.condition ||
    normalizeFrequencyLabel(eq.frekuensiKalibrasi) !== (eq.frekuensiKalibrasi ?? '');
}

function ensureDb() {
  if (!fs.existsSync(dbPath)) {
    return seedDatabase();
  }
  const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  let migrated = false;
  db.equipment = (db.equipment || []).map((eq) => {
    if (needsNormalization(eq)) {
      migrated = true;
      return normalizeEquipmentRecord(eq);
    }
    return eq;
  });
  if (migrated) saveDb(db);
  return db;
}

function saveDb(db) {
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error('Payload terlalu besar (maks 10MB).'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Format JSON tidak valid.'));
      }
    });
    req.on('error', reject);
  });
}

function readBinaryBody(req, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Ukuran file terlalu besar (maks 15MB).'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function nextEquipmentId(equipment) {
  let maxNum = 0;
  for (const item of equipment) {
    const m = String(item.id || '').match(/^EQ-(\d+)$/);
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }
  return `EQ-${String(maxNum + 1).padStart(4, '0')}`;
}

function sanitizeEquipmentInput(body, existing = {}) {
  const strFields = [
    'itemName', 'brand', 'serialNo', 'internalNo', 'analisis',
    'range', 'calibrationPoint', 'position', 'costcode',
    'frekuensiKalibrasi', 'lastCalibrationDate', 'plannedCalibrationDate',
    'vendor', 'noCertificate', 'pilihanVendor', 'statusCalibrate',
    'condition', 'photoUrl', 'certificateFileUrl', 'scanCode', 'stickerNo', 'notes'
  ];
  const out = { ...existing };
  for (const key of strFields) {
    if (body[key] !== undefined) {
      out[key] = String(body[key] ?? '').trim();
    } else if (out[key] === undefined) {
      out[key] = '';
    }
  }
  if (body.tags !== undefined) {
    const rawTags = Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(/[,|]+/);
    const seen = new Set();
    out.tags = [];
    for (const t of rawTags) {
      const tag = String(t).trim().replace(/^#+/, '').slice(0, 60);
      if (tag && !seen.has(tag.toLowerCase())) {
        seen.add(tag.toLowerCase());
        out.tags.push(tag);
      }
    }
  } else if (!Array.isArray(out.tags)) {
    out.tags = [];
  }
  if (body.pmFiles !== undefined && Array.isArray(body.pmFiles)) {
    out.pmFiles = body.pmFiles;
  } else if (!Array.isArray(out.pmFiles)) {
    out.pmFiles = [];
  }
  out.condition = normalizeConditionLabel(out.condition) || 'Baik';
  out.frekuensiKalibrasi = normalizeFrequencyLabel(out.frekuensiKalibrasi);
  return out;
}

/** Appends a record of a condition change (Baik / Rusak / Progress Perbaikan) to the instrument. */
function logConditionChange(eq, from, note, user) {
  if (!Array.isArray(eq.conditionLog)) eq.conditionLog = [];
  eq.conditionLog.unshift({
    id: `CL-${Date.now()}`,
    at: new Date().toISOString(),
    from: from || '',
    to: eq.condition,
    note: String(note || '').trim().slice(0, 1000),
    user: user || ''
  });
  eq.conditionLog = eq.conditionLog.slice(0, 200);
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        addrs.push(net.address);
      }
    }
  }
  return addrs;
}

const stickerKey = (v) => {
  const t = String(v ?? '').trim();
  return /^\d+$/.test(t) ? String(Number(t)) : t.toLowerCase();
};

function lookupEquipmentByCode(equipment, rawCode) {
  const q = String(rawCode || '').trim().toLowerCase();
  if (!q) return [];
  // Number-only QR stickers (1, 2, ... 296): the instrument's "No. Stiker" first;
  // while no sticker numbers are recorded at all, fall back to EQ-0001, EQ-0002, ...
  if (/^\d{1,6}$/.test(q)) {
    const n = String(Number(q));
    const bySticker = equipment.filter(eq => stickerKey(eq.stickerNo) === n);
    if (bySticker.length > 0) return bySticker;
    if (!equipment.some(eq => String(eq.stickerNo ?? '').trim())) {
      const id = `EQ-${n.padStart(4, '0')}`;
      const byId = equipment.filter(eq => eq.id === id);
      if (byId.length > 0) return byId;
    }
    // A sticker number must never fall through to a partial text search
    // (that would open an unrelated instrument); only exact codes count.
    return equipment.filter(eq =>
      (eq.scanCode || '').toLowerCase() === q ||
      (eq.internalNo || '').toLowerCase() === q ||
      (eq.serialNo || '').toLowerCase() === q
    );
  }
  const exact = equipment.filter((eq) =>
    (eq.id || '').toLowerCase() === q ||
    (eq.scanCode || '').toLowerCase() === q ||
    (eq.internalNo || '').toLowerCase() === q ||
    (eq.serialNo || '').toLowerCase() === q
  );
  if (exact.length > 0) return exact;
  return equipment.filter((eq) =>
    (eq.id || '').toLowerCase().includes(q) ||
    (eq.scanCode || '').toLowerCase().includes(q) ||
    (eq.internalNo || '').toLowerCase().includes(q) ||
    (eq.serialNo || '').toLowerCase().includes(q) ||
    (eq.itemName || '').toLowerCase().includes(q)
  ).slice(0, 20);
}

const server = http.createServer(async (req, res) => {
  const redirectTo = legacyRedirectTarget(req.headers.host, req.url);
  if (redirectTo) {
    res.writeHead(301, { Location: redirectTo, 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const versioned = /^\/v\/[\w-]+(?=\/)/.test(urlObj.pathname);
  const pathname = versioned ? urlObj.pathname.replace(/^\/v\/[\w-]+/, '') : urlObj.pathname;
  const assetCache = versioned ? 'public, max-age=31536000, immutable' : 'no-cache';

  if (urlObj.pathname === '/hub-api' || urlObj.pathname.startsWith('/hub-api/')) {
    return hubApi.handle(req, res, urlObj);
  }

  try {
    let currentUser = null;
    if (!versioned && !PUBLIC_PATHS.has(pathname)) {
      currentUser = auth.verifyToken(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
      if (!currentUser) {
        if (pathname.startsWith('/api/') || pathname.startsWith('/uploads/')) {
          return sendJson(res, 401, { error: 'Sesi berakhir. Silakan login kembali.', needLogin: true });
        }
        res.writeHead(302, {
          Location: `/login?next=${encodeURIComponent(urlObj.pathname + urlObj.search)}`,
          'Cache-Control': 'no-store'
        });
        return res.end();
      }
    }

    // ---------- Auth ----------
    if (pathname === '/api/auth/status' && req.method === 'GET') {
      const user = auth.verifyToken(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
      return sendJson(res, 200, { needsSetup: !auth.hasUsers(), username: user ? user.username : null });
    }

    if ((pathname === '/api/auth/login' || pathname === '/api/auth/setup') && req.method === 'POST') {
      const ip = clientIp(req);
      const wait = auth.lockedFor(ip);
      if (wait) return sendJson(res, 429, { error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${Math.ceil(wait / 60)} menit.` });
      const body = await readJsonBody(req);
      let user;
      if (pathname === '/api/auth/setup') {
        if (auth.hasUsers()) return sendJson(res, 403, { error: 'Akun sudah dibuat. Silakan login.' });
        try {
          auth.createUser(body.username, body.password);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        user = auth.verifyPassword(body.username, body.password);
      } else {
        user = auth.verifyPassword(body.username, body.password);
        if (!user) {
          auth.recordFail(ip);
          return sendJson(res, 401, { error: 'Username atau password salah.' });
        }
      }
      auth.clearFails(ip);
      auth.recordLogin(user);
      const { token, maxAge } = auth.issueToken(user);
      res.setHeader('Set-Cookie', sessionCookie(token, maxAge, isHttps(req)));
      return sendJson(res, 200, { ok: true, username: user.username, next: safeNext(body.next) });
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', clearSessionCookie(isHttps(req)));
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/auth/me' && req.method === 'GET') {
      return sendJson(res, 200, { username: currentUser.username, users: auth.listUsers() });
    }

    if (pathname === '/api/auth/password' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!auth.verifyPassword(currentUser.username, body.currentPassword)) {
        return sendJson(res, 400, { error: 'Password lama salah.' });
      }
      try {
        const user = auth.setPassword(currentUser.username, body.newPassword);
        const { token, maxAge } = auth.issueToken(user);
        res.setHeader('Set-Cookie', sessionCookie(token, maxAge, isHttps(req)));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/auth/users' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        auth.createUser(body.username, body.password);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      return sendJson(res, 201, { users: auth.listUsers() });
    }

    const userDel = pathname.match(/^\/api\/auth\/users\/([^/]+)$/);
    if (userDel && req.method === 'DELETE') {
      const name = decodeURIComponent(userDel[1]);
      if (name.toLowerCase() === currentUser.username.toLowerCase()) {
        return sendJson(res, 400, { error: 'Tidak bisa menghapus akun yang sedang dipakai.' });
      }
      try {
        auth.deleteUser(name);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      return sendJson(res, 200, { users: auth.listUsers() });
    }

    if (pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'petro-equipment' });
    }

    if (pathname === '/api/data' && req.method === 'GET') {
      const db = ensureDb();
      return sendJson(res, 200, db);
    }

    if (pathname === '/api/server-info' && req.method === 'GET') {
      return sendJson(res, 200, {
        port: PORT,
        lanAddresses: getLanAddresses()
      });
    }

    if (pathname === '/api/lookup' && req.method === 'GET') {
      const code = urlObj.searchParams.get('code') || '';
      const db = ensureDb();
      const matches = lookupEquipmentByCode(db.equipment, code);
      return sendJson(res, 200, { code, matches });
    }

    if (pathname === '/api/upload' && req.method === 'POST') {
      const category = urlObj.searchParams.get('category') || 'pm';
      if (!ALLOWED_UPLOAD_CATEGORIES.has(category)) {
        return sendJson(res, 400, { error: 'Kategori upload tidak valid.' });
      }
      const rawName = urlObj.searchParams.get('filename') || 'file.bin';
      const safeBase = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
      const uniqueName = `${Date.now()}-${safeBase}`;
      const buf = await readBinaryBody(req);
      if (buf.length === 0) {
        return sendJson(res, 400, { error: 'File kosong.' });
      }
      const destPath = path.join(uploadsDir, category, uniqueName);
      fs.writeFileSync(destPath, buf);
      return sendJson(res, 201, {
        category,
        filename: safeBase,
        storedName: uniqueName,
        size: buf.length,
        url: `/uploads/${category}/${encodeURIComponent(uniqueName)}`
      });
    }

    if (pathname === '/api/equipment' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.itemName || !String(body.itemName).trim()) {
        return sendJson(res, 400, { error: 'Nama item (Item Name) wajib diisi.' });
      }
      const db = ensureDb();
      const newEq = sanitizeEquipmentInput(body);
      newEq.conditionLog = [];
      newEq.id = nextEquipmentId(db.equipment);
      if (!newEq.scanCode) newEq.scanCode = newEq.internalNo || newEq.id;
      db.equipment.unshift(newEq);
      saveDb(db);
      return sendJson(res, 201, { item: newEq });
    }

    const eqMatch = pathname.match(/^\/api\/equipment\/([^/]+)$/);
    if (eqMatch && req.method === 'PUT') {
      const id = decodeURIComponent(eqMatch[1]);
      const body = await readJsonBody(req);
      const db = ensureDb();
      const idx = db.equipment.findIndex(e => e.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Instrumen tidak ditemukan.' });
      if (body.itemName !== undefined && !String(body.itemName).trim()) {
        return sendJson(res, 400, { error: 'Nama item (Item Name) wajib diisi.' });
      }
      const prevCondition = db.equipment[idx].condition || 'Baik';
      const updated = sanitizeEquipmentInput(body, db.equipment[idx]);
      if (!updated.scanCode) updated.scanCode = updated.internalNo || updated.id;
      if (updated.condition !== prevCondition) {
        logConditionChange(updated, prevCondition, body.conditionNote, currentUser?.username);
      }
      db.equipment[idx] = updated;
      saveDb(db);
      return sendJson(res, 200, { item: db.equipment[idx] });
    }

    if (eqMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(eqMatch[1]);
      const db = ensureDb();
      const idx = db.equipment.findIndex(e => e.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Instrumen tidak ditemukan.' });
      const [removed] = db.equipment.splice(idx, 1);
      saveDb(db);
      return sendJson(res, 200, { removed });
    }

    const calMatch = pathname.match(/^\/api\/equipment\/([^/]+)\/calibrate$/);
    if (calMatch && req.method === 'POST') {
      const id = decodeURIComponent(calMatch[1]);
      const body = await readJsonBody(req);
      const db = ensureDb();
      const idx = db.equipment.findIndex(e => e.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Instrumen tidak ditemukan.' });

      const item = db.equipment[idx];
      const calDate = String(body.calibrationDate || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(calDate)) {
        return sendJson(res, 400, { error: 'Tanggal kalibrasi harus berformat YYYY-MM-DD.' });
      }

      const { historyEntry } = applyCalibration(db, item, body);
      saveDb(db);

      return sendJson(res, 200, { item, historyEntry });
    }

    // Bulk certificate upload: preview by file name, then apply after the files are uploaded.
    if (pathname === '/api/certificates/bulk-preview' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const filenames = Array.isArray(body.filenames) ? body.filenames.map(f => String(f || '')) : [];
      if (filenames.length === 0) return sendJson(res, 400, { error: 'Pilih file sertifikat terlebih dahulu.' });
      if (filenames.length > 500) return sendJson(res, 400, { error: 'Maksimal 500 file sekali upload.' });
      return sendJson(res, 200, { rows: planCertificateBatch(ensureDb(), filenames) });
    }

    if (pathname === '/api/certificates/bulk-apply' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return sendJson(res, 400, { error: 'Tidak ada sertifikat untuk disimpan.' });
      const db = ensureDb();
      const byId = new Map(db.equipment.map(e => [e.id, e]));
      for (const [i, it] of items.entries()) {
        if (!byId.has(String(it.equipmentId || ''))) {
          return sendJson(res, 400, { error: `File ke-${i + 1}: alat belum dipilih atau tidak ditemukan.` });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(it.calibrationDate || ''))) {
          return sendJson(res, 400, { error: `File ke-${i + 1}: tanggal kalibrasi belum diisi.` });
        }
        if (!/^\/uploads\/certificate\/[^/]+$/.test(String(it.certificateFileUrl || ''))) {
          return sendJson(res, 400, { error: `File ke-${i + 1}: file sertifikat belum terunggah.` });
        }
      }
      backupDb('before-bulk-certificates');
      // Oldest first, so when one instrument gets several certificates the newest one ends up current.
      const ordered = [...items].sort((a, b) => String(a.calibrationDate).localeCompare(String(b.calibrationDate)));
      let currentCount = 0;
      let historyOnlyCount = 0;
      for (const it of ordered) {
        const { historyOnly } = applyCalibration(db, byId.get(String(it.equipmentId)), {
          calibrationDate: it.calibrationDate,
          noCertificate: it.noCertificate,
          certificateFileUrl: it.certificateFileUrl,
          result: it.result,
          notes: 'Upload sertifikat massal',
          keepNewer: true
        });
        if (historyOnly) historyOnlyCount++; else currentCount++;
      }
      saveDb(db);
      return sendJson(res, 200, { applied: { total: items.length, currentCount, historyOnlyCount } });
    }

    // Preventive Maintenance attachments
    const pmAddMatch = pathname.match(/^\/api\/equipment\/([^/]+)\/pm$/);
    if (pmAddMatch && req.method === 'POST') {
      const id = decodeURIComponent(pmAddMatch[1]);
      const body = await readJsonBody(req);
      const db = ensureDb();
      const idx = db.equipment.findIndex(e => e.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Instrumen tidak ditemukan.' });
      const pmUrl = String(body.url || '').trim();
      if (pmUrl && !/^\/uploads\/pm\/[^/]+$/.test(pmUrl)) {
        return sendJson(res, 400, { error: 'File PM tidak valid.' });
      }
      const pmTitle = String(body.title || body.filename || '').trim();
      if (!pmTitle && !pmUrl) {
        return sendJson(res, 400, { error: 'Isi kegiatan PM atau unggah file PM.' });
      }
      const pmEntry = {
        id: `PM-${Date.now()}`,
        title: pmTitle || 'Preventive Maintenance',
        date: String(body.date || new Date().toISOString().slice(0, 10)).trim(),
        filename: pmUrl ? String(body.filename || '').trim() : '',
        url: pmUrl,
        user: currentUser?.username || '',
        size: Number(body.size || 0),
        notes: String(body.notes || '').trim()
      };
      if (!Array.isArray(db.equipment[idx].pmFiles)) db.equipment[idx].pmFiles = [];
      db.equipment[idx].pmFiles.unshift(pmEntry);
      saveDb(db);
      return sendJson(res, 201, { item: db.equipment[idx], pmEntry });
    }

    const pmDelMatch = pathname.match(/^\/api\/equipment\/([^/]+)\/pm\/([^/]+)$/);
    if (pmDelMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(pmDelMatch[1]);
      const pmId = decodeURIComponent(pmDelMatch[2]);
      const db = ensureDb();
      const idx = db.equipment.findIndex(e => e.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Instrumen tidak ditemukan.' });
      db.equipment[idx].pmFiles = (db.equipment[idx].pmFiles || []).filter(p => p.id !== pmId);
      saveDb(db);
      return sendJson(res, 200, { item: db.equipment[idx] });
    }

    if (pathname === '/api/meta' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const db = ensureDb();
      db.meta = { ...db.meta, ...body };
      saveDb(db);
      return sendJson(res, 200, { meta: db.meta });
    }

    if (pathname === '/api/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const mode = ['update', 'replace', 'append'].includes(body.mode) ? body.mode : 'update';
      const buffer = body.fileBase64 ? Buffer.from(String(body.fileBase64), 'base64') : undefined;
      if (!buffer && !String(body.csvText || '').trim()) return sendJson(res, 400, { error: 'Pilih file Excel/CSV atau tempel isi CSV.' });
      let sheet;
      try {
        sheet = readSpreadsheet({ filename: String(body.filename || ''), buffer, csvText: buffer ? undefined : body.csvText });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }

      if (mode === 'update') {
        let plan;
        try {
          plan = planUpdate(ensureDb(), extractRecords(sheet.rows), { addNew: body.addNew !== false });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        const summary = { mode, sheetName: sheet.sheetName, ...summarizePlan(plan) };
        if (body.dryRun) return sendJson(res, 200, { preview: summary });
        if (plan.updates.length === 0 && plan.additions.length === 0) {
          return sendJson(res, 200, { applied: { updatedCount: 0, addedCount: 0 }, preview: summary });
        }
        backupDb('before-update-import');
        const db = ensureDb();
        // Re-plan on the freshly loaded db so the apply matches what is stored now.
        const freshPlan = planUpdate(db, extractRecords(sheet.rows), { addNew: body.addNew !== false });
        const applied = applyUpdatePlan(db, freshPlan);
        saveDb(db);
        return sendJson(res, 200, { applied, preview: summary });
      }

      // replace / append use the positional QAQC layout (same as Export)
      let parsed;
      try {
        parsed = parseCalibrationSpreadsheet(rowsToCsv(sheet.rows));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (body.dryRun) {
        return sendJson(res, 200, { preview: { mode, sheetName: sheet.sheetName, totalRows: parsed.equipment.length } });
      }
      backupDb(`before-${mode}-import`);
      const db = ensureDb();
      if (mode === 'replace') {
        saveDb(parsed);
        return sendJson(res, 200, { applied: { replacedCount: parsed.equipment.length } });
      }
      let nextNum = 1;
      for (const item of db.equipment) {
        const m = String(item.id || '').match(/^EQ-(\d+)$/);
        if (m) nextNum = Math.max(nextNum, parseInt(m[1], 10) + 1);
      }
      for (const item of parsed.equipment) {
        const newId = `EQ-${String(nextNum++).padStart(4, '0')}`;
        db.equipment.push({ ...item, id: newId, scanCode: item.internalNo || newId });
      }
      saveDb(db);
      return sendJson(res, 200, { applied: { addedCount: parsed.equipment.length } });
    }

    if (pathname === '/api/export/database.xlsx' && req.method === 'GET') {
      const db = ensureDb();
      const headers = [
        ['Item Name', 30], ['Brand', 16], ['Type/Serial No', 20], ['Internal No.', 20], ['Analisis', 22],
        ['Range', 16], ['Calibration Point', 20], ['Position (Status)', 18], ['Costcode', 10],
        ['Frekuensi Kalibrasi', 16], ['Last Calibration Date', 14], ['Planned Calibration Date', 14],
        ['Vendor', 22], ['No Certificate', 22], ['Pilihan Vendor', 22], ['Status Calibrate', 16],
        ['Kondisi', 16], ['Tags Analisis', 28], ['ID Sistem', 11], ['No. Stiker', 10]
      ];
      const rows = db.equipment.map(eq => [
        eq.itemName, eq.brand, eq.serialNo, eq.internalNo, eq.analisis, eq.range, eq.calibrationPoint,
        eq.position, eq.costcode, eq.frekuensiKalibrasi, eq.lastCalibrationDate, eq.plannedCalibrationDate,
        eq.vendor, eq.noCertificate, eq.pilihanVendor, eq.statusCalibrate, eq.condition,
        (eq.tags || []).join('|'), eq.id, eq.stickerNo
      ].map(v => v ?? ''));
      const buffer = buildXlsx([{
        name: 'Daftar Alat',
        title: db.meta?.title || 'Daftar Alat',
        subtitle: 'Edit lalu upload lewat Data → Import / Update Excel. Kolom "ID Sistem" jangan diubah. Tanggal: YYYY-MM-DD.',
        columns: headers.map(([header, width]) => ({ header, width })),
        rows,
        autoFilter: true
      }]);
      const filename = `Database-Alat-${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.writeHead(200, {
        'Content-Type': MIME_TYPES['.xlsx'],
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store'
      });
      return res.end(buffer);
    }

    if (pathname === '/api/import-csv' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const csvText = String(body.csvText || '');
      const mode = body.mode === 'append' ? 'append' : 'replace';
      if (!csvText.trim()) return sendJson(res, 400, { error: 'Konten CSV kosong.' });
      const parsed = parseCalibrationSpreadsheet(csvText);
      const db = ensureDb();

      if (mode === 'replace') {
        saveDb(parsed);
        return sendJson(res, 200, { importedCount: parsed.equipment.length, db: parsed });
      } else {
        let nextNum = 1;
        for (const item of db.equipment) {
          const m = String(item.id || '').match(/^EQ-(\d+)$/);
          if (m) nextNum = Math.max(nextNum, parseInt(m[1], 10) + 1);
        }
        const added = parsed.equipment.map((item) => {
          const newId = `EQ-${String(nextNum++).padStart(4, '0')}`;
          return { ...item, id: newId, scanCode: item.internalNo || newId };
        });
        db.equipment.push(...added);
        saveDb(db);
        return sendJson(res, 200, { importedCount: added.length, db });
      }
    }

    if (pathname === '/api/export-csv' && req.method === 'GET') {
      const db = ensureDb();
      const csvOut = serializeCalibrationSpreadsheet(db);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="calibration-schedule-petrolab.csv"'
      });
      return res.end(csvOut);
    }

    if (pathname === '/api/export/vendor-plan.xlsx' && req.method === 'GET') {
      const db = ensureDb();
      const isoOr = (v, fallback) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : fallback);
      const todayDate = isoOr(urlObj.searchParams.get('today'), db.meta?.todayDate || new Date().toISOString().slice(0, 10));
      const refDate = isoOr(urlObj.searchParams.get('ref'), db.meta?.referenceDate || todayDate);
      const scope = urlObj.searchParams.get('scope') === 'all' ? 'all' : 'actionable';
      const vendor = (urlObj.searchParams.get('vendor') || '').trim();
      const { buffer } = buildVendorPlanWorkbook(db, { refDate, todayDate, scope, vendor });
      const slug = (vendor || 'Semua-Vendor').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'Vendor';
      const filename = `Rencana-Kalibrasi-${slug}-${todayDate}.xlsx`;
      res.writeHead(200, {
        'Content-Type': MIME_TYPES['.xlsx'],
        'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store'
      });
      return res.end(buffer);
    }

    if (pathname === '/api/reset' && req.method === 'POST') {
      backupDb('before-reset');
      const db = seedDatabase();
      return sendJson(res, 200, db);
    }

    // Shared ES modules
    if (pathname === '/statusEngine.mjs' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': assetCache });
      return fs.createReadStream(path.join(__dirname, 'lib', 'statusEngine.mjs')).pipe(res);
    }
    if (pathname === '/qrCode.mjs' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': assetCache });
      return fs.createReadStream(path.join(__dirname, 'lib', 'qrCode.mjs')).pipe(res);
    }

    // Serve uploaded files
    const uploadMatch = pathname.match(/^\/uploads\/(photo|certificate|pm)\/([^/]+)$/);
    if (uploadMatch && req.method === 'GET') {
      const cat = uploadMatch[1];
      const fname = path.basename(decodeURIComponent(uploadMatch[2]));
      const filePath = path.join(uploadsDir, cat, fname);
      if (!filePath.startsWith(path.join(uploadsDir, cat)) || !fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('File Not Found');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${fname}"`
      });
      return fs.createReadStream(filePath).pipe(res);
    }

    // Static files
    if (pathname === '/login' && auth.verifyToken(parseCookies(req.headers.cookie)[SESSION_COOKIE])) {
      res.writeHead(302, { Location: safeNext(urlObj.searchParams.get('next')), 'Cache-Control': 'no-store' });
      return res.end();
    }
    const reqPath = pathname === '/' ? '/index.html'
      : (pathname === '/m' || pathname === '/m/') ? '/mobile.html'
      : pathname === '/login' ? '/login.html'
      : pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const filePath = path.join(publicDir, safePath);

    if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }

    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html') {
      const html = fs.readFileSync(filePath, 'utf8').replaceAll('__ASSET_V__', ASSET_VERSION);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext],
        'Cache-Control': 'no-store'
      });
      return res.end(html);
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': assetCache
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

ensureDb();
server.listen(PORT, HOST, () => {
  console.log(`Petro Equipment server running at http://127.0.0.1:${PORT}`);
});
