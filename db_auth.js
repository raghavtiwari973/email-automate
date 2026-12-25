const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');

const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
const DB_PATH = isServerless ? path.join('/tmp', 'users.db') : path.join(__dirname, 'users.db');

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

let db = null;
let SQL = null;
let initPromise = null;
let blobStore = null;

// On Netlify, /tmp is wiped between cold starts. If @netlify/blobs is
// available, persist the SQLite snapshot there so data survives.
if (isServerless) {
  try {
    // eslint-disable-next-line global-require
    const { getStore } = require('@netlify/blobs');
    blobStore = getStore('sapcon-data');
  } catch (_) {
    console.warn('Netlify Blobs unavailable; database will be ephemeral on this host.');
  }
}

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

async function loadPersistedDb() {
  if (blobStore) {
    try {
      // eslint-disable-next-line no-undef
      const data = await blobStore.get('users.db', { type: 'arrayBuffer' });
      if (data && data.byteLength) return Buffer.from(data);
    } catch (err) {
      console.warn('Could not read database from Netlify Blobs:', err.message);
    }
  }
  if (fs.existsSync(DB_PATH)) {
    try {
      return fs.readFileSync(DB_PATH);
    } catch (_) {}
  }
  return null;
}

async function initDb() {
  if (db) return db;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const wasmCandidates = [
        path.join(__dirname, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
        path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
        path.join('/var', 'task', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
        path.join('/var', 'task', 'src', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
      ];
      const foundWasm = wasmCandidates.find((p) => fs.existsSync(p));

      if (foundWasm) {
        SQL = await initSqlJs({ locateFile: () => foundWasm });
      } else {
        SQL = await initSqlJs();
      }
    } catch (err) {
      console.error('Failed to initialize sql.js WASM engine:', err.message);
      return null;
    }

    if (!SQL) return null;

    const persisted = await loadPersistedDb();
    db = persisted ? new SQL.Database(persisted) : new SQL.Database();

    db.run(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        is_active INTEGER DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS leads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_name TEXT NOT NULL,
        contact_person TEXT DEFAULT '',
        email TEXT NOT NULL,
        demand TEXT DEFAULT '',
        subject TEXT DEFAULT '',
        body TEXT DEFAULT '',
        status TEXT DEFAULT 'Waiting for Approval',
        sent_timestamp TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS reply_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inbox_uid TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        from_name TEXT DEFAULT '',
        from_email TEXT NOT NULL,
        subject TEXT DEFAULT '',
        incoming_body TEXT DEFAULT '',
        reply_subject TEXT DEFAULT '',
        reply_body TEXT DEFAULT '',
        status TEXT DEFAULT 'Pending Approval',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        sent_at TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS cloud_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type TEXT DEFAULT 'application/pdf',
        original_size INTEGER DEFAULT 0,
        size INTEGER DEFAULT 0,
        uploaded_by TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await saveDb();
    return db;
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

let blobSaveChain = Promise.resolve();

async function saveDb() {
  if (!db) return;
  let buf = null;
  try {
    buf = Buffer.from(db.export());
    fs.writeFileSync(DB_PATH, buf);
  } catch (err) {
    console.warn('saveDb local write warning:', err.message);
  }
  if (blobStore && buf) {
    // Chain writes so an older snapshot can never land after a newer one.
    const snapshot = toArrayBuffer(buf);
    blobSaveChain = blobSaveChain
      .catch(() => {})
      .then(() => blobStore.set('users.db', snapshot))
      .catch((err) => {
        console.warn('saveDb blob write warning:', err.message);
      });
    await blobSaveChain;
  }
}

// ──────────────────────────────────────────────
// Password hashing (scrypt, with legacy SHA-256 upgrade)
// ──────────────────────────────────────────────

function scryptHash(password, salt) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${derived}`;
}

function legacyHash(password, salt) {
  return crypto.createHash('sha256').update(password + salt).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function verifyPassword(password, salt, storedHash) {
  if (!storedHash) return { ok: false, needsUpgrade: false };
  if (storedHash.startsWith('scrypt$')) {
    const expected = scryptHash(password, salt);
    return { ok: safeEqual(expected, storedHash), needsUpgrade: false };
  }
  // Legacy unsalted-strength SHA-256 hash: verify, then upgrade to scrypt.
  const legacy = legacyHash(password, salt);
  return { ok: safeEqual(legacy, storedHash), needsUpgrade: true };
}

// ──────────────────────────────────────────────
// Users & sessions
// ──────────────────────────────────────────────

async function registerUser(name, email, password) {
  await initDb();
  if (!db) {
    return { success: false, message: 'Database initialization failed', user: null };
  }
  email = (email || '').trim().toLowerCase();
  name = (name || '').trim();

  if (!email || !email.includes('@')) {
    return { success: false, message: 'Invalid email address', user: null };
  }
  if (!password || password.length < 6) {
    return { success: false, message: 'Password must be at least 6 characters long', user: null };
  }
  if (!name) {
    name = email.split('@')[0];
    name = name.charAt(0).toUpperCase() + name.slice(1);
  }

  const existing = await getUserByEmail(email);
  if (existing) {
    return { success: false, message: 'An account with this email already exists. Please sign in.', user: null };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const pwHash = scryptHash(password, salt);

  try {
    db.run(
      'INSERT INTO users (name, email, password_hash, salt) VALUES (?, ?, ?, ?)',
      [name, email, pwHash, salt]
    );

    // NOTE: read last_insert_rowid() *before* saveDb(), because db.export()
    // resets it to 0.
    const res = db.exec('SELECT last_insert_rowid() as id');
    const userId = res[0] && res[0].values[0] ? res[0].values[0][0] : null;
    await saveDb();

    const user = { id: userId, name, email };
    return { success: true, message: 'Account created successfully!', user };
  } catch (err) {
    return { success: false, message: 'Registration failed: ' + err.message, user: null };
  }
}

async function authenticateUser(email, password) {
  await initDb();
  if (!db) {
    return { success: false, message: 'Database initialization failed', user: null };
  }
  email = (email || '').trim().toLowerCase();
  if (!email || !password) {
    return { success: false, message: 'Email and password are required', user: null };
  }

  const stmt = db.prepare('SELECT * FROM users WHERE email = ?');
  stmt.bind([email]);

  if (!stmt.step()) {
    stmt.free();
    return { success: false, message: 'No account found with this email. Please sign up first.', user: null };
  }

  const row = stmt.getAsObject();
  stmt.free();

  const verify = verifyPassword(password, row.salt, row.password_hash);
  if (!verify.ok) {
    return { success: false, message: 'Incorrect password. Please try again.', user: null };
  }

  // Opportunistically upgrade legacy hashes to scrypt.
  if (verify.needsUpgrade) {
    try {
      db.run('UPDATE users SET password_hash = ? WHERE id = ?', [scryptHash(password, row.salt), row.id]);
      await saveDb();
    } catch (_) {}
  }

  const user = {
    id: row.id,
    name: row.name,
    email: row.email,
    created_at: row.created_at
  };
  return { success: true, message: 'Login successful!', user };
}

async function getUserByEmail(email) {
  await initDb();
  if (!db) return null;
  email = (email || '').trim().toLowerCase();
  const stmt = db.prepare('SELECT id, name, email, created_at FROM users WHERE email = ?');
  stmt.bind([email]);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return null;
}

async function upsertGoogleUser(email, name = null) {
  await initDb();
  email = (email || '').trim().toLowerCase();
  if (!email) return null;
  const existing = await getUserByEmail(email);
  if (existing) return existing;

  let displayName = name || email.split('@')[0];
  displayName = displayName.charAt(0).toUpperCase() + displayName.slice(1);
  const dummyPass = crypto.randomBytes(20).toString('hex');

  const reg = await registerUser(displayName, email, dummyPass);
  if (reg.success && reg.user) {
    return reg.user;
  }
  return { name: displayName, email };
}

// Sessions are stateless HMAC-signed tokens so they keep working across
// serverless cold starts (and DB resets). Set SESSION_SECRET in production.
const SESSION_SECRET = process.env.SESSION_SECRET || '';

if (!SESSION_SECRET) {
  console.warn(
    'SESSION_SECRET is not set. Using a random per-process key, so sessions will ' +
      'not survive a restart or serverless cold start. Configure SESSION_SECRET ' +
      'in the hosting environment.'
  );
}

// Random per-process fallback keeps tokens unguessable even when the operator
// forgot SESSION_SECRET (the trade-off is that sessions do not survive restart).
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function sessionSigningKey() {
  return SESSION_SECRET || EPHEMERAL_SESSION_SECRET;
}

function b64urlEncode(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function b64urlDecode(str) {
  return JSON.parse(Buffer.from(str, 'base64url').toString('utf8'));
}

function signSessionPayload(payloadB64) {
  return crypto.createHmac('sha256', sessionSigningKey()).update(payloadB64).digest('base64url');
}

async function createSession(userOrId) {
  let user = typeof userOrId === 'object' && userOrId ? userOrId : { id: userOrId };
  if ((!user.email || !user.name) && user.id != null) {
    await initDb();
    if (db) {
      try {
        const stmt = db.prepare('SELECT id, name, email, created_at FROM users WHERE id = ?');
        stmt.bind([user.id]);
        if (stmt.step()) user = { ...user, ...stmt.getAsObject() };
        stmt.free();
      } catch (_) {}
    }
  }
  if (!user.id && !user.email) return null;

  const payload = {
    uid: user.id != null ? user.id : null,
    name: user.name || (user.email ? user.email.split('@')[0] : 'User'),
    email: user.email || null,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const payloadB64 = b64urlEncode(payload);
  return `${payloadB64}.${signSessionPayload(payloadB64)}`;
}

async function getSessionUser(token) {
  if (!token || typeof token !== 'string') return null;
  const [payloadB64, signature] = token.split('.');
  if (!payloadB64 || !signature) return null;
  try {
    const expected = signSessionPayload(payloadB64);
    if (!safeEqual(expected, signature)) return null;
    const payload = b64urlDecode(payloadB64);
    if (!payload || !payload.exp || payload.exp < Date.now()) return null;
    return {
      id: payload.uid,
      name: payload.name || '',
      email: payload.email || '',
      created_at: null,
    };
  } catch (err) {
    return null;
  }
}

async function destroySession() {
  // Stateless tokens cannot be revoked server-side; clearing the cookie is the
  // logout mechanism. Rotate SESSION_SECRET to invalidate all sessions.
  return true;
}

// ──────────────────────────────────────────────
// Settings
// ──────────────────────────────────────────────

async function supabaseSettingsFetch(path, options = {}) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  try {
    const resp = await fetch(`${url}/rest/v1${path}`, {
      ...options,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  } catch (err) {
    console.warn('supabaseSettingsFetch failed:', err.message);
    return null;
  }
}

async function setSetting(key, value) {
  await initDb();
  const valStr = typeof value === 'string' ? value : JSON.stringify(value);
  let ok = false;
  if (db) {
    try {
      db.run(
        'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP',
        [key, valStr]
      );
      await saveDb();
      ok = true;
    } catch (err) {
      console.warn(`setSetting(${key}) failed:`, err.message);
    }
  }
  await supabaseSettingsFetch('/app_settings?on_conflict=key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key, value: valStr, updated_at: new Date().toISOString() }),
  });
  return ok || Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
}

async function getSetting(key) {
  await initDb();
  if (db) {
    try {
      const stmt = db.prepare('SELECT value FROM app_settings WHERE key = ?');
      stmt.bind([key]);
      if (stmt.step()) {
        const row = stmt.getAsObject();
        stmt.free();
        if (row.value !== undefined && row.value !== null) return row.value;
      } else {
        stmt.free();
      }
    } catch (err) {
      console.warn(`getSetting(${key}) failed:`, err.message);
    }
  }
  const rows = await supabaseSettingsFetch(`/app_settings?key=eq.${encodeURIComponent(key)}&select=value&limit=1`);
  if (Array.isArray(rows) && rows.length > 0 && rows[0].value !== undefined) {
    if (db) {
      try {
        db.run(
          'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP',
          [key, rows[0].value]
        );
        await saveDb();
      } catch (_) {}
    }
    return rows[0].value;
  }
  return null;
}

async function getSettingsByPrefix(prefix) {
  await initDb();
  const map = new Map();
  if (db) {
    try {
      const stmt = db.prepare('SELECT key, value FROM app_settings WHERE key LIKE ?');
      stmt.bind([`${String(prefix || '')}%`]);
      while (stmt.step()) {
        const row = stmt.getAsObject();
        map.set(row.key, row.value);
      }
      stmt.free();
    } catch (err) {
      console.warn(`getSettingsByPrefix(${prefix}) failed:`, err.message);
    }
  }
  const remote = await supabaseSettingsFetch(`/app_settings?key=like.${encodeURIComponent(String(prefix || '') + '*')}&select=key,value`);
  if (Array.isArray(remote)) {
    for (const row of remote) {
      if (row && row.key && !map.has(row.key)) {
        map.set(row.key, row.value);
      }
    }
  }
  return Array.from(map.entries()).map(([key, value]) => ({ key, value }));
}

async function deleteSetting(key) {
  await initDb();
  let ok = false;
  if (db) {
    try {
      db.run('DELETE FROM app_settings WHERE key = ?', [key]);
      await saveDb();
      ok = true;
    } catch (err) {
      console.warn(`deleteSetting(${key}) failed:`, err.message);
    }
  }
  await supabaseSettingsFetch(`/app_settings?key=eq.${encodeURIComponent(key)}`, {
    method: 'DELETE',
  });
  return ok || Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
}

// ──────────────────────────────────────────────
// Leads
// ──────────────────────────────────────────────

async function getAllLeads() {
  await initDb();
  if (!db) return [];
  try {
    const stmt = db.prepare('SELECT * FROM leads ORDER BY id ASC');
    const results = [];
    while (stmt.step()) {
      results.push(stmt.getAsObject());
    }
    stmt.free();
    return results;
  } catch (err) {
    console.warn('getAllLeads failed:', err.message);
    return [];
  }
}

async function getLeadById(id) {
  await initDb();
  if (!db) return null;
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return null;
  try {
    const stmt = db.prepare('SELECT * FROM leads WHERE id = ?');
    stmt.bind([numericId]);
    if (stmt.step()) {
      const row = stmt.getAsObject();
      stmt.free();
      return row;
    }
    stmt.free();
    return null;
  } catch (err) {
    console.warn(`getLeadById(${id}) failed:`, err.message);
    return null;
  }
}

async function getQueueLeads() {
  await initDb();
  if (!db) return [];
  try {
    const stmt = db.prepare(
      `SELECT * FROM leads
        WHERE lower(status) NOT LIKE 'sent%'
          AND lower(status) NOT LIKE 'discarded%'
          AND lower(status) NOT LIKE 'cancelled%'
        ORDER BY id ASC`
    );
    const results = [];
    while (stmt.step()) results.push(stmt.getAsObject());
    stmt.free();
    return results;
  } catch (err) {
    console.warn('getQueueLeads failed:', err.message);
    return [];
  }
}

async function insertLead({ company_name, contact_person = '', email, demand = '', subject = '', body = '', status = 'Waiting for Approval', sent_timestamp = '' }) {
  await initDb();
  if (!db) return null;
  try {
    db.run(
      `INSERT INTO leads (company_name, contact_person, email, demand, subject, body, status, sent_timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [company_name || '', contact_person || '', email || '', demand || '', subject || '', body || '', status || 'Waiting for Approval', sent_timestamp || '']
    );
    // NOTE: read last_insert_rowid() *before* saveDb(), because db.export()
    // resets it to 0.
    const idStmt = db.prepare('SELECT last_insert_rowid() AS id');
    let newId = null;
    if (idStmt.step()) {
      newId = idStmt.getAsObject().id;
    }
    idStmt.free();
    await saveDb();
    return newId;
  } catch (err) {
    console.error('insertLead failed:', err.message);
    return null;
  }
}

async function updateLeadStatus(id, status, sentTimestamp = '') {
  await initDb();
  if (!db) return false;
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return false;
  try {
    db.run('UPDATE leads SET status = ?, sent_timestamp = ? WHERE id = ?', [status, sentTimestamp, numericId]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn(`updateLeadStatus(${id}) failed:`, err.message);
    return false;
  }
}

async function updateLeadContent(id, subject, body, status = null) {
  await initDb();
  if (!db) return false;
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return false;
  try {
    if (status) {
      db.run('UPDATE leads SET subject = ?, body = ?, status = ? WHERE id = ?', [subject, body, status, numericId]);
    } else {
      db.run('UPDATE leads SET subject = ?, body = ? WHERE id = ?', [subject, body, numericId]);
    }
    await saveDb();
    return true;
  } catch (err) {
    console.warn(`updateLeadContent(${id}) failed:`, err.message);
    return false;
  }
}

async function deleteLead(id) {
  await initDb();
  if (!db) return false;
  const numericId = Number(id);
  if (!Number.isFinite(numericId)) return false;
  try {
    db.run('DELETE FROM leads WHERE id = ?', [numericId]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn(`deleteLead(${id}) failed:`, err.message);
    return false;
  }
}

// ──────────────────────────────────────────────
// Inbox reply queue
// ──────────────────────────────────────────────

async function insertReplyDraft({
  inbox_uid = '',
  message_id = '',
  from_name = '',
  from_email = '',
  subject = '',
  incoming_body = '',
  reply_subject = '',
  reply_body = '',
  status = 'Pending Approval',
} = {}) {
  await initDb();
  if (!db) return null;
  try {
    db.run(
      `INSERT INTO reply_queue (inbox_uid, message_id, from_name, from_email, subject, incoming_body, reply_subject, reply_body, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [String(inbox_uid), String(message_id), from_name, from_email, subject, incoming_body, reply_subject, reply_body, status]
    );
    const stmt = db.prepare('SELECT last_insert_rowid() AS id');
    stmt.step();
    const id = stmt.getAsObject().id;
    stmt.free();
    await saveDb();
    return id;
  } catch (err) {
    console.warn('insertReplyDraft failed:', err.message);
    return null;
  }
}

async function getReplyQueue(limit = 200) {
  await initDb();
  if (!db) return [];
  try {
    const stmt = db.prepare('SELECT * FROM reply_queue ORDER BY id DESC LIMIT ?');
    stmt.bind([Number(limit) || 200]);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  } catch (err) {
    console.warn('getReplyQueue failed:', err.message);
    return [];
  }
}

async function getReplyById(id) {
  await initDb();
  if (!db) return null;
  try {
    const stmt = db.prepare('SELECT * FROM reply_queue WHERE id = ?');
    stmt.bind([Number(id)]);
    if (stmt.step()) {
      const row = stmt.getAsObject();
      stmt.free();
      return row;
    }
    stmt.free();
    return null;
  } catch (err) {
    console.warn('getReplyById failed:', err.message);
    return null;
  }
}

async function findReplyByMessageId(messageId) {
  await initDb();
  if (!db || !messageId) return null;
  try {
    const stmt = db.prepare('SELECT id FROM reply_queue WHERE message_id = ? LIMIT 1');
    stmt.bind([String(messageId)]);
    let id = null;
    if (stmt.step()) id = stmt.getAsObject().id;
    stmt.free();
    return id;
  } catch (err) {
    console.warn('findReplyByMessageId failed:', err.message);
    return null;
  }
}

async function updateReplyDraft(id, { reply_subject, reply_body }) {
  await initDb();
  if (!db) return false;
  try {
    db.run('UPDATE reply_queue SET reply_subject = ?, reply_body = ? WHERE id = ?', [
      String(reply_subject ?? ''),
      String(reply_body ?? ''),
      Number(id),
    ]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn('updateReplyDraft failed:', err.message);
    return false;
  }
}

async function setReplyStatus(id, status, sentAt = null) {
  await initDb();
  if (!db) return false;
  try {
    db.run('UPDATE reply_queue SET status = ?, sent_at = ? WHERE id = ?', [
      String(status),
      sentAt || (status === 'Sent' ? new Date().toISOString() : ''),
      Number(id),
    ]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn('setReplyStatus failed:', err.message);
    return false;
  }
}

async function deleteReply(id) {
  await initDb();
  if (!db) return false;
  try {
    db.run('DELETE FROM reply_queue WHERE id = ?', [Number(id)]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn('deleteReply failed:', err.message);
    return false;
  }
}

// ──────────────────────────────────────────────
// Cloud storage files
// ──────────────────────────────────────────────

async function insertCloudFile({
  original_name = '',
  stored_name = '',
  mime_type = 'application/pdf',
  original_size = 0,
  size = 0,
  uploaded_by = '',
} = {}) {
  await initDb();
  if (!db) return null;
  try {
    db.run(
      `INSERT INTO cloud_files (original_name, stored_name, mime_type, original_size, size, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [String(original_name), String(stored_name), String(mime_type), Number(original_size) || 0, Number(size) || 0, String(uploaded_by)]
    );
    const stmt = db.prepare('SELECT last_insert_rowid() AS id');
    stmt.step();
    const id = stmt.getAsObject().id;
    stmt.free();
    await saveDb();
    return id;
  } catch (err) {
    console.warn('insertCloudFile failed:', err.message);
    return null;
  }
}

async function getCloudFiles(query = '') {
  await initDb();
  if (!db) return [];
  try {
    const q = String(query || '').trim();
    const stmt = q
      ? db.prepare('SELECT * FROM cloud_files WHERE original_name LIKE ? ORDER BY id DESC')
      : db.prepare('SELECT * FROM cloud_files ORDER BY id DESC');
    stmt.bind(q ? [`%${q}%`] : []);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  } catch (err) {
    console.warn('getCloudFiles failed:', err.message);
    return [];
  }
}

async function getCloudFileById(id) {
  await initDb();
  if (!db) return null;
  try {
    const stmt = db.prepare('SELECT * FROM cloud_files WHERE id = ?');
    stmt.bind([Number(id)]);
    if (stmt.step()) {
      const row = stmt.getAsObject();
      stmt.free();
      return row;
    }
    stmt.free();
    return null;
  } catch (err) {
    console.warn('getCloudFileById failed:', err.message);
    return null;
  }
}

async function updateCloudFileStorage(id, storedName, size) {
  await initDb();
  if (!db) return false;
  try {
    db.run('UPDATE cloud_files SET stored_name = ?, size = ? WHERE id = ?', [String(storedName), Number(size) || 0, Number(id)]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn('updateCloudFileStorage failed:', err.message);
    return false;
  }
}

async function deleteCloudFile(id) {
  await initDb();
  if (!db) return false;
  try {
    db.run('DELETE FROM cloud_files WHERE id = ?', [Number(id)]);
    await saveDb();
    return true;
  } catch (err) {
    console.warn('deleteCloudFile failed:', err.message);
    return false;
  }
}

module.exports = {
  initDb,
  registerUser,
  authenticateUser,
  getUserByEmail,
  upsertGoogleUser,
  createSession,
  getSessionUser,
  destroySession,
  setSetting,
  getSetting,
  getSettingsByPrefix,
  deleteSetting,
  getAllLeads,
  getLeadById,
  getQueueLeads,
  insertLead,
  updateLeadStatus,
  updateLeadContent,
  deleteLead,
  insertReplyDraft,
  getReplyQueue,
  getReplyById,
  findReplyByMessageId,
  updateReplyDraft,
  setReplyStatus,
  deleteReply,
  insertCloudFile,
  getCloudFiles,
  getCloudFileById,
  deleteCloudFile,
  updateCloudFileStorage,
};
