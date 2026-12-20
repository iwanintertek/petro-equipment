/**
 * Konektor Command Center (/hub-api/v1): kelola akun, umpan notifikasi, dan rekap harian.
 * Aktif hanya bila env HUB_KEY diisi (selain itu semua /hub-api/* menjawab 404).
 * Setiap request wajib ditandatangani HMAC-SHA256:
 *   kanonik = `${timestamp}\n${nonce}\n${METHOD}\n${path+query}\n${sha256hex(body)}`
 *   header  : X-Hub-Timestamp (detik unix), X-Hub-Nonce, X-Hub-Signature (hex)
 *
 * Notifikasi diturunkan dari status engine: jurnal status per alat disimpan di
 * <DATA_DIR>/hub-journal.json. Setiap kali alat MASUK ke status perhatian
 * (outdate / due ≤30 hari / rusak / perbaikan) satu notifikasi dicatat dengan id tetap.
 * Run pertama (jurnal belum ada) hanya merekam status saat ini tanpa membuat notifikasi.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeEquipmentStatus } from './statusEngine.mjs';

const APP = 'petrolab-calibration';
const APP_NAME = 'Kalibrasi Alat';
const WINDOW_SEC = 300;
const MAX_BODY = 1024 * 1024;
const DUE_DAYS = 30;
const SCAN_INTERVAL_MS = 10 * 60 * 1000;
const MAX_JOURNAL_ITEMS = 5000;
const TIME_ZONE = 'Asia/Makassar';
const ROLES = [{ value: 'user', label: 'Pengguna' }];

// Status perhatian → level & judul notifikasi.
const ATTENTION = {
  outdate: { level: 'critical', title: 'Kalibrasi lewat jadwal' },
  broken: { level: 'critical', title: 'Alat rusak' },
  due: { level: 'warning', title: 'Kalibrasi segera jatuh tempo' },
  repair: { level: 'warning', title: 'Alat dalam perbaikan' }
};

function todayIso() {
  // en-CA → YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function fmtDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return iso || '-';
  return new Date(iso + 'T00:00:00Z').toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function eqLabel(eq) {
  const clean = (v) => { const t = String(v || '').trim(); return t && t !== '-' ? t : ''; };
  const ref = clean(eq.internalNo) || clean(eq.serialNo) || eq.id;
  return `${(eq.itemName || 'Alat').trim()} (${ref})`;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Payload terlalu besar.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createHubApi({ auth, ensureDb, dataDir }) {
  const KEY = process.env.HUB_KEY || '';
  const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://petro-equipment.vectorsync.web.id').replace(/\/+$/, '');
  const journalPath = path.join(dataDir, 'hub-journal.json');
  const seen = new Map(); // nonce → kedaluwarsa (ms)

  function nonceUsed(nonce) {
    const now = Date.now();
    for (const [n, exp] of seen) if (exp < now) seen.delete(n);
    if (seen.has(nonce)) return true;
    seen.set(nonce, now + WINDOW_SEC * 2000);
    return false;
  }

  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }
  const fail = (res, status, error) => send(res, status, { error });

  // ---------- Jurnal status ----------
  function loadJournal() {
    if (!fs.existsSync(journalPath)) return null;
    const j = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    if (!j.states || typeof j.states !== 'object') j.states = {};
    if (!Array.isArray(j.items)) j.items = [];
    j.seq = Number(j.seq) || 0;
    return j;
  }

  function saveJournal(j) {
    if (j.items.length > MAX_JOURNAL_ITEMS) j.items = j.items.slice(-MAX_JOURNAL_ITEMS);
    const tmp = `${journalPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, journalPath);
  }

  function statusesNow() {
    const db = ensureDb();
    const today = todayIso();
    const ref = addDays(today, DUE_DAYS);
    return { db, today, list: db.equipment.map(eq => ({ eq, st: computeEquipmentStatus(eq, ref, today) })) };
  }

  function notificationFor(eq, st) {
    const a = ATTENTION[st.code];
    let message;
    if (st.code === 'outdate') {
      message = isFinite(st.daysLeft) && st.daysLeft !== null
        ? `${eqLabel(eq)} lewat jadwal kalibrasi ${Math.abs(st.daysLeft)} hari (rencana ${fmtDate(eq.plannedCalibrationDate)}).`
        : `${eqLabel(eq)} perlu dikalibrasi (belum pernah dikalibrasi).`;
    } else if (st.code === 'due') {
      message = `${eqLabel(eq)} jatuh tempo kalibrasi ${st.daysLeft === 0 ? 'hari ini' : `dalam ${st.daysLeft} hari`} (${fmtDate(eq.plannedCalibrationDate)}).`;
    } else if (st.code === 'broken') {
      message = `${eqLabel(eq)} ditandai Rusak.`;
    } else {
      message = `${eqLabel(eq)} sedang dalam progress perbaikan.`;
    }
    if (eq.position) message += ` Lokasi: ${eq.position}.`;
    return { level: a.level, kind: `equipment_${st.code}`, title: a.title, message };
  }

  /** Bandingkan status sekarang dengan jurnal; catat notifikasi untuk alat yang baru masuk status perhatian. */
  function scan() {
    const { list } = statusesNow();
    let j = loadJournal();
    const seeding = !j;
    if (!j) j = { seq: 0, seededAt: new Date().toISOString(), states: {}, items: [] };
    let changed = seeding;
    const nowIso = new Date().toISOString();
    const present = new Set();
    for (const { eq, st } of list) {
      present.add(eq.id);
      const prev = j.states[eq.id];
      if (prev === st.code) continue;
      changed = true;
      j.states[eq.id] = st.code;
      if (seeding || !ATTENTION[st.code]) continue;
      j.seq += 1;
      j.items.push({
        seq: j.seq,
        id: `eq-${eq.id}-${st.code}-${j.seq}`,
        ...notificationFor(eq, st),
        url: `${PUBLIC_URL}/?code=${encodeURIComponent(eq.scanCode || eq.id)}`,
        created_at: nowIso,
        equipment_id: eq.id
      });
    }
    for (const id of Object.keys(j.states)) {
      if (!present.has(id)) {
        delete j.states[id];
        changed = true;
      }
    }
    if (changed) saveJournal(j);
    return j;
  }

  let timer = null;
  if (KEY) {
    timer = setInterval(() => {
      try { scan(); } catch (err) { console.error('[hub-api] scan gagal:', err.message); }
    }, SCAN_INTERVAL_MS);
    timer.unref();
    setImmediate(() => {
      try { scan(); } catch (err) { console.error('[hub-api] scan gagal:', err.message); }
    });
  }

  // ---------- Akun ----------
  const publicUser = (u) => ({
    id: u.username,
    username: u.username,
    name: u.name || u.username,
    role: 'user',
    active: u.active !== false,
    created_at: u.createdAt || null,
    last_login_at: u.lastLoginAt || null
  });

  function verify(req, raw) {
    const ts = Number(req.headers['x-hub-timestamp']);
    const nonce = String(req.headers['x-hub-nonce'] || '');
    const sig = String(req.headers['x-hub-signature'] || '');
    if (!ts || Math.abs(Date.now() / 1000 - ts) > WINDOW_SEC || !/^[\w-]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) {
      return 'Tanda tangan tidak valid.';
    }
    const canonical = `${ts}\n${nonce}\n${req.method}\n${req.url}\n${crypto.createHash('sha256').update(raw).digest('hex')}`;
    const expected = crypto.createHmac('sha256', KEY).update(canonical).digest();
    const given = Buffer.from(sig, 'hex');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return 'Tanda tangan tidak valid.';
    if (nonceUsed(nonce)) return 'Permintaan sudah pernah dipakai.';
    return null;
  }

  async function route(req, res, url, body) {
    const p = url.pathname.replace(/^\/hub-api/, '');
    const m = req.method;

    if (p === '/v1/health' && m === 'GET') return send(res, 200, { ok: true, app: APP, version: 1 });

    if (p === '/v1/meta' && m === 'GET') {
      return send(res, 200, {
        app: APP,
        name: APP_NAME,
        url: PUBLIC_URL,
        roles: ROLES,
        features: { users: { list: true, create: true, update: true, deactivate: true, reset_password: true }, notifications: true, summary: true }
      });
    }

    if (p === '/v1/users' && m === 'GET') {
      const users = auth.listAccounts().sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name));
      return send(res, 200, users.map(publicUser));
    }

    if (p === '/v1/users' && m === 'POST') {
      const { username, name, role, password } = body;
      if (!String(name || '').trim()) return fail(res, 400, 'Nama wajib diisi.');
      if (role !== undefined && !ROLES.some(r => r.value === role)) return fail(res, 400, 'Peran tidak valid.');
      if (auth.findAccount(username)) return fail(res, 409, 'Username sudah dipakai.');
      let created;
      try {
        created = auth.createUser(username, password, { name });
      } catch (err) {
        return fail(res, 400, err.message);
      }
      return send(res, 201, publicUser(auth.listAccounts().find(u => u.username === created.username)));
    }

    const userMatch = p.match(/^\/v1\/users\/([^/]+)$/);
    if (userMatch && m === 'PATCH') {
      const u = auth.findAccount(decodeURIComponent(userMatch[1]));
      if (!u) return fail(res, 404, 'Pengguna tidak ditemukan.');
      const { name, role, active } = body;
      if (role !== undefined && !ROLES.some(r => r.value === role)) return fail(res, 400, 'Peran tidak valid.');
      if (name !== undefined && !String(name).trim()) return fail(res, 400, 'Nama wajib diisi.');
      if (active !== undefined && typeof active !== 'boolean') return fail(res, 400, 'Nilai active harus true/false.');
      if (active === false && u.active !== false && auth.activeCount() <= 1) {
        return fail(res, 400, 'Harus ada minimal satu pengguna aktif.');
      }
      auth.updateAccount(u.username, { name, active });
      return send(res, 200, publicUser(auth.listAccounts().find(x => x.username === u.username)));
    }

    const resetMatch = p.match(/^\/v1\/users\/([^/]+)\/reset-password$/);
    if (resetMatch && m === 'POST') {
      const u = auth.findAccount(decodeURIComponent(resetMatch[1]));
      if (!u) return fail(res, 404, 'Pengguna tidak ditemukan.');
      try {
        auth.setPassword(u.username, String(body.password || '')); // menaikkan versi sesi → semua sesi lama keluar
      } catch (err) {
        return fail(res, 400, err.message);
      }
      return send(res, 200, { ok: true });
    }

    // ---------- Notifikasi (cursor = nomor urut terakhir) ----------
    if (p === '/v1/notifications' && m === 'GET') {
      const j = scan();
      const toItem = (n) => ({
        id: n.id, level: n.level, kind: n.kind, title: n.title, message: n.message,
        url: n.url || null, created_at: n.created_at, read: false
      });
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw === null || sinceRaw === '') {
        const rows = j.items.slice(-50);
        return send(res, 200, { items: rows.map(toItem), cursor: String(j.seq), has_more: false });
      }
      const since = Number(sinceRaw) || 0;
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 500);
      const rows = j.items.filter(n => n.seq > since).slice(0, limit);
      return send(res, 200, {
        items: rows.map(toItem),
        cursor: String(rows.length ? rows[rows.length - 1].seq : since),
        has_more: rows.length === limit
      });
    }

    // ---------- Rekap ----------
    if (p === '/v1/summary' && m === 'GET') {
      scan();
      const { list } = statusesNow();
      const by = (code) => list.filter(x => x.st.code === code);
      // Yang paling baru lewat jadwal dulu (paling relevan untuk ditindaklanjuti hari ini).
      const outdate = by('outdate').sort((a, b) => (b.st.daysLeft ?? -Infinity) - (a.st.daysLeft ?? -Infinity));
      const due = by('due').sort((a, b) => a.st.daysLeft - b.st.daysLeft);
      const broken = by('broken');
      const repair = by('repair');
      const lvl = (n, bad) => (n > 0 ? bad : 'ok');
      const highlights = [];
      for (const { eq } of broken.slice(0, 2)) highlights.push(`${eqLabel(eq)} berstatus Rusak.`);
      for (const { eq, st } of outdate.slice(0, 3)) {
        highlights.push(st.daysLeft !== null
          ? `${eqLabel(eq)} lewat jadwal kalibrasi ${Math.abs(st.daysLeft)} hari.`
          : `${eqLabel(eq)} perlu dikalibrasi (belum pernah dikalibrasi).`);
      }
      for (const { eq, st } of due.slice(0, 2)) {
        highlights.push(`${eqLabel(eq)} jatuh tempo kalibrasi ${st.daysLeft === 0 ? 'hari ini' : `dalam ${st.daysLeft} hari`} (${fmtDate(eq.plannedCalibrationDate)}).`);
      }
      for (const { eq } of repair.slice(0, 1)) highlights.push(`${eqLabel(eq)} masih dalam progress perbaikan.`);
      if (outdate.length > 3) highlights.push(`Total ${outdate.length} alat sudah lewat jadwal kalibrasi.`);
      return send(res, 200, {
        app: APP,
        generated_at: new Date().toISOString(),
        metrics: [
          { key: 'overdue', label: 'Kalibrasi lewat jadwal', value: outdate.length, level: lvl(outdate.length, 'critical') },
          { key: 'due_30d', label: `Jatuh tempo ≤${DUE_DAYS} hari`, value: due.length, level: lvl(due.length, 'warning') },
          { key: 'broken', label: 'Alat rusak', value: broken.length, level: lvl(broken.length, 'critical') },
          { key: 'repair', label: 'Dalam perbaikan', value: repair.length, level: lvl(repair.length, 'warning') },
          { key: 'total', label: 'Total alat', value: list.length, level: 'info' }
        ],
        highlights: highlights.slice(0, 8)
      });
    }

    return fail(res, 404, 'Not found');
  }

  /** Menangani request /hub-api/*. Dipanggil server SEBELUM cek login. */
  async function handle(req, res, url) {
    if (!KEY) return fail(res, 404, 'Not found');
    try {
      const raw = await readRawBody(req);
      const err = verify(req, raw);
      if (err) return fail(res, 401, err);
      let body = {};
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return fail(res, 400, 'JSON tidak valid.');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'JSON tidak valid.');
      }
      return await route(req, res, url, body);
    } catch (err) {
      if (err.status === 413) return fail(res, 413, err.message);
      console.error('[hub-api]', err);
      return fail(res, 500, 'Terjadi kesalahan di server.');
    }
  }

  return { handle, scan, enabled: Boolean(KEY) };
}
