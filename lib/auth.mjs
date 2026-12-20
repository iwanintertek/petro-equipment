/**
 * Username/password login with signed session cookies.
 * Accounts live in <DATA_DIR>/auth.json (scrypt hashes), next to the database,
 * so they survive redeploys on the persistent volume.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SESSION_COOKIE = 'pe_session';
const SESSION_DAYS = 30;
const MAX_FAILS = 8;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function createAuthStore(dataDir) {
  const file = path.join(dataDir, 'auth.json');
  let cache = null;

  function load() {
    if (cache) return cache;
    if (fs.existsSync(file)) {
      cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    } else {
      cache = { secret: b64url(crypto.randomBytes(32)), users: [] };
    }
    if (!cache.secret) cache.secret = b64url(crypto.randomBytes(32));
    if (!Array.isArray(cache.users)) cache.users = [];
    return cache;
  }

  function save() {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function hashPassword(password, salt = b64url(crypto.randomBytes(16))) {
    const hash = crypto.scryptSync(String(password), salt, 64).toString('base64url');
    return { salt, hash };
  }

  const findUser = (username) => load().users.find(u => u.username.toLowerCase() === String(username || '').trim().toLowerCase());
  // Accounts without the flag (created before it existed) count as active.
  const isActive = (u) => u.active !== false;

  function validateNew(username, password) {
    const u = String(username || '').trim();
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(u)) {
      throw new Error('Username 3–32 karakter: huruf, angka, titik, minus atau garis bawah.');
    }
    if (String(password || '').length < 8) throw new Error('Password minimal 8 karakter.');
    return u;
  }

  function sign(payload) {
    return crypto.createHmac('sha256', load().secret).update(payload).digest('base64url');
  }

  const fails = new Map(); // ip → { count, first }

  return {
    hasUsers: () => load().users.length > 0,

    listUsers: () => load().users.map(u => ({ username: u.username, createdAt: u.createdAt })),

    createUser(username, password, extra = {}) {
      const u = validateNew(username, password);
      if (findUser(u)) throw new Error('Username sudah dipakai.');
      const user = { username: u, ...hashPassword(password), ver: 1, createdAt: new Date().toISOString() };
      if (extra.name) user.name = String(extra.name).trim();
      load().users.push(user);
      save();
      return { username: u };
    },

    /** Full account records (without hashes) for the Command Center connector. */
    listAccounts: () => load().users.map(u => ({
      username: u.username,
      name: u.name || u.username,
      active: isActive(u),
      createdAt: u.createdAt || null,
      lastLoginAt: u.lastLoginAt || null
    })),

    findAccount: (username) => findUser(username) || null,

    activeCount: () => load().users.filter(isActive).length,

    /** Updates display name and/or active flag. Deactivating signs out every session of the user. */
    updateAccount(username, { name, active } = {}) {
      const user = findUser(username);
      if (!user) throw new Error('Pengguna tidak ditemukan.');
      if (name !== undefined) user.name = String(name).trim();
      if (active !== undefined) {
        const next = Boolean(active);
        if (!next && isActive(user)) user.ver = (user.ver || 1) + 1;
        user.active = next;
      }
      save();
      return user;
    },

    recordLogin(user) {
      user.lastLoginAt = new Date().toISOString();
      save();
    },

    deleteUser(username) {
      const db = load();
      const idx = db.users.findIndex(x => x.username.toLowerCase() === String(username).toLowerCase());
      if (idx === -1) throw new Error('Pengguna tidak ditemukan.');
      if (db.users.length === 1) throw new Error('Minimal harus ada satu pengguna.');
      if (isActive(db.users[idx]) && db.users.filter(isActive).length === 1) {
        throw new Error('Minimal harus ada satu pengguna aktif.');
      }
      db.users.splice(idx, 1);
      save();
    },

    setPassword(username, newPassword) {
      const user = findUser(username);
      if (!user) throw new Error('Pengguna tidak ditemukan.');
      validateNew(user.username, newPassword);
      Object.assign(user, hashPassword(newPassword));
      user.ver = (user.ver || 1) + 1; // signs out every other session of this user
      save();
      return user;
    },

    verifyPassword(username, password) {
      const user = findUser(username);
      // Hash even when the user does not exist, so timing does not reveal valid usernames.
      const { hash } = hashPassword(password, user ? user.salt : 'no-such-user-salt');
      if (!user) return null;
      const a = Buffer.from(hash);
      const b = Buffer.from(user.hash);
      // Deactivated accounts cannot log in.
      return a.length === b.length && crypto.timingSafeEqual(a, b) && isActive(user) ? user : null;
    },

    issueToken(user) {
      const exp = Date.now() + SESSION_DAYS * 86400000;
      const payload = `${b64url(user.username)}.${user.ver || 1}.${exp}`;
      return { token: `${payload}.${sign(payload)}`, maxAge: SESSION_DAYS * 86400 };
    },

    verifyToken(token) {
      const parts = String(token || '').split('.');
      if (parts.length !== 4) return null;
      const payload = parts.slice(0, 3).join('.');
      const expected = Buffer.from(sign(payload));
      const given = Buffer.from(parts[3]);
      if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
      if (Number(parts[2]) < Date.now()) return null;
      const user = findUser(Buffer.from(parts[0], 'base64url').toString('utf8'));
      if (!user || !isActive(user) || String(user.ver || 1) !== parts[1]) return null;
      return user;
    },

    /** Returns seconds to wait when this IP failed too often, else 0. */
    lockedFor(ip) {
      const f = fails.get(ip);
      if (!f) return 0;
      if (Date.now() - f.first > FAIL_WINDOW_MS) {
        fails.delete(ip);
        return 0;
      }
      return f.count >= MAX_FAILS ? Math.ceil((f.first + FAIL_WINDOW_MS - Date.now()) / 1000) : 0;
    },
    recordFail(ip) {
      const f = fails.get(ip);
      if (!f || Date.now() - f.first > FAIL_WINDOW_MS) fails.set(ip, { count: 1, first: Date.now() });
      else f.count++;
    },
    clearFails(ip) {
      fails.delete(ip);
    }
  };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token, maxAge, secure) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(secure) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}
