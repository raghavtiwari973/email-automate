const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { getSetting, setSetting, deleteSetting, getSettingsByPrefix } = require('./db_auth');
const { sanitizeEmailHtml } = require('./email_reader');
const { getSmtpConfig } = require('./smtp_sender');

/**
 * IMAP inbox reading with an app password (no OAuth).
 *
 * Settings come from the Settings UI (SQLite app_settings key "imap_config")
 * or from environment variables; saved UI settings take precedence.
 *
 * Environment fallback:
 *   IMAP_HOST, IMAP_PORT (default 993), IMAP_SECURE (default true),
 *   IMAP_USER, IMAP_PASS, IMAP_MAILBOX (default INBOX)
 *
 * Yahoo: imap.mail.yahoo.com:993 (SSL) | Gmail: imap.gmail.com:993 (SSL)
 */

const SETTING_KEY = 'imap_config';
let _dbConfig = null;
const _userConfigs = new Map();

function imapKey(userId) {
  return userId ? `${SETTING_KEY}:u${userId}` : SETTING_KEY;
}

/** The user's own saved record. When userId is given, strictly isolated to that user. */
function storedConfig(userId = null) {
  if (userId) {
    const rec = _userConfigs.get(Number(userId));
    return normalizeConfig(rec) ? rec : null;
  }
  if (normalizeConfig(_dbConfig)) return _dbConfig;
  // Single-user installs save settings per user (imap_config:u<id>) with no
  // global record. Background jobs (auto-scan) run without a user id, so fall
  // back to the only loaded user config when there is exactly one.
  if (_userConfigs.size === 1) {
    const [rec] = _userConfigs.values();
    if (normalizeConfig(rec)) return rec;
  }
  return _dbConfig;
}

/** The sole loaded mail user id, or null when zero/several are loaded. */
function getOnlyLoadedUserId() {
  return _userConfigs.size === 1 ? Number(_userConfigs.keys().next().value) : null;
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = String(raw.host || '').trim().toLowerCase();
  const user = String(raw.user || '').trim();
  const pass = String(raw.pass || '');
  if (!host || !user || !pass) return null;

  const port = Number.parseInt(raw.port || '993', 10) || 993;
  const secure =
    raw.secure === undefined || raw.secure === null || raw.secure === ''
      ? port === 993
      : /^(1|true|yes|on)$/i.test(String(raw.secure).trim());

  return {
    host,
    port,
    secure,
    auth: { user, pass },
    mailbox: String(raw.mailbox || 'INBOX').trim() || 'INBOX',
  };
}

function getEnvConfig() {
  const host = (process.env.IMAP_HOST || '').trim().toLowerCase();
  const user = (process.env.IMAP_USER || '').trim();
  const pass = process.env.IMAP_PASS || '';
  if (!host || !user || !pass) return null;

  const port = Number.parseInt(process.env.IMAP_PORT || '993', 10) || 993;
  const secure = process.env.IMAP_SECURE
    ? /^(1|true|yes|on)$/i.test(String(process.env.IMAP_SECURE).trim())
    : port === 993;

  return {
    host,
    port,
    secure,
    auth: { user, pass },
    mailbox: (process.env.IMAP_MAILBOX || 'INBOX').trim() || 'INBOX',
  };
}

async function loadImapSettings(userId = null) {
  const key = imapKey(userId);
  try {
    const stored = await getSetting(key);
    const record = stored ? (typeof stored === 'string' ? JSON.parse(stored) : stored) : null;
    if (userId) {
      if (record) _userConfigs.set(Number(userId), record);
      else _userConfigs.delete(Number(userId));
    } else {
      _dbConfig = record;
      // Prime per-user records too, so background jobs (which have no user id)
      // can resolve the saved mailbox after a restart, before any sign-in.
      try {
        const prefixed = typeof getSettingsByPrefix === 'function'
          ? await getSettingsByPrefix(`${SETTING_KEY}:u`)
          : [];
        for (const entry of prefixed) {
          const uid = Number(String(entry.key || '').slice(`${SETTING_KEY}:u`.length));
          if (!uid) continue;
          const rec = entry.value ? (typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value) : null;
          if (rec) _userConfigs.set(uid, rec);
        }
      } catch (_) {}
    }
  } catch (err) {
    console.warn('loadImapSettings failed:', err.message);
    if (userId) _userConfigs.delete(Number(userId));
    else _dbConfig = null;
  }
}

async function ensureUserImapLoaded(userId) {
  if (!userId) return;
  const uid = Number(userId);
  if (_userConfigs.has(uid)) return;
  await loadImapSettings(uid);
}

function getImapConfig(userId = null) {
  if (userId) {
    return normalizeConfig(storedConfig(userId)) || deriveImapFromSmtp(userId);
  }
  return normalizeConfig(storedConfig(null)) || getEnvConfig() || deriveImapFromSmtp(null);
}

/**
 * If IMAP is not configured separately, reuse the saved SMTP account:
 * same address and app password, with the provider's IMAP host.
 */
function deriveImapFromSmtp(userId = null) {
  const smtp = getSmtpConfig(userId);
  if (!smtp) return null;
  return {
    host: mapSmtpHostToImap(smtp.host),
    port: 993,
    secure: true,
    auth: { user: smtp.auth.user, pass: smtp.auth.pass },
    mailbox: 'INBOX',
  };
}

function mapSmtpHostToImap(host) {
  const h = String(host || '').trim().toLowerCase();
  const known = {
    'smtp.mail.yahoo.com': 'imap.mail.yahoo.com',
    'smtp.gmail.com': 'imap.gmail.com',
    'smtp.office365.com': 'outlook.office365.com',
    'smtp.zoho.com': 'imap.zoho.com',
    'smtp.zoho.in': 'imap.zoho.in',
  };
  if (known[h]) return known[h];
  if (h.startsWith('smtp.')) return 'imap.' + h.slice(5);
  return 'imap.' + h;
}

function isImapConfigured(userId = null) {
  return Boolean(getImapConfig(userId));
}

function getPublicImapSettings(userId = null) {
  const cfg = getImapConfig(userId);
  let source = null;
  if (normalizeConfig(storedConfig(userId))) source = 'settings';
  else if (getEnvConfig()) source = 'env';
  else if (cfg) source = 'smtp';

  return {
    configured: Boolean(cfg),
    source,
    perUser: Boolean(userId),
    host: cfg ? cfg.host : '',
    port: cfg ? cfg.port : 993,
    secure: cfg ? cfg.secure : true,
    user: cfg ? cfg.auth.user : '',
    mailbox: cfg ? cfg.mailbox : 'INBOX',
    hasPassword: Boolean(cfg),
  };
}

async function saveImapSettings(input = {}, userId = null) {
  const host = String(input.host || '').trim().toLowerCase();
  const user = String(input.user || '').trim();
  if (!host) return { success: false, message: 'IMAP host is required (e.g. imap.mail.yahoo.com).' };
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) {
    return { success: false, message: 'IMAP host looks invalid. Enter the mail server, e.g. imap.mail.yahoo.com.' };
  }
  if (!user) return { success: false, message: 'IMAP username (email) is required.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user)) {
    return { success: false, message: `IMAP username must be a full email address (got "${user}").` };
  }

  // Only the user's own saved password is kept - never another user's.
  const ownRecord = userId ? _userConfigs.get(Number(userId)) : _dbConfig;
  const existingPass = (ownRecord && ownRecord.pass) || '';
  const pass = String(input.pass || '').trim() || existingPass;
  if (!pass) return { success: false, message: 'App password is required the first time you save.' };

  const port = Number.parseInt(input.port || '993', 10);
  if (!port || port < 1 || port > 65535) {
    return { success: false, message: 'IMAP port must be between 1 and 65535.' };
  }

  const record = {
    host,
    port,
    secure:
      input.secure === undefined || input.secure === null || input.secure === ''
        ? port === 993
        : Boolean(input.secure),
    user,
    pass,
    mailbox: String(input.mailbox || 'INBOX').trim() || 'INBOX',
  };

  const ok = await setSetting(imapKey(userId), record);
  if (!ok) return { success: false, message: 'Could not save IMAP settings to the database.' };

  if (userId) _userConfigs.set(Number(userId), record);
  else _dbConfig = record;
  return { success: true, message: 'IMAP settings saved.', imap: getPublicImapSettings(userId) };
}

async function clearImapSettings(userId = null) {
  await deleteSetting(imapKey(userId));
  if (userId) _userConfigs.delete(Number(userId));
  else _dbConfig = null;
  return { success: true, message: 'IMAP settings cleared.', imap: getPublicImapSettings(userId) };
}

function createClient(cfg) {
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.auth,
    logger: false,
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 45000,
  });
  // Never let a socket reset crash the whole server.
  client.on('error', (err) => {
    console.warn('IMAP client error:', err.message);
  });
  return client;
}

/** Verify the IMAP connection and return the inbox message count. */
async function testImapConnection(userId = null) {
  const cfg = getImapConfig(userId);
  if (!cfg) return { success: false, message: 'IMAP is not configured.' };

  const client = createClient(cfg);
  try {
    await client.connect();
    const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
    try {
      return {
        success: true,
        message: `IMAP connected to ${cfg.host} (${cfg.mailbox} has ${client.mailbox.exists} messages).`,
        count: client.mailbox.exists,
      };
    } finally {
      lock.release();
    }
  } catch (err) {
    console.error('IMAP test error:', err.message);
    return { success: false, message: friendlyImapError(err, cfg) };
  } finally {
    try {
      await client.logout();
    } catch (_) {}
  }
}

// Serialize IMAP connections so the inbox UI and the background scanner never
// hit the mail server at the same time (that made both appear to hang).
let _imapChain = Promise.resolve();
function withImapLock(fn) {
  const run = _imapChain.then(fn, fn);
  _imapChain = run.then(() => {}, () => {});
  return run;
}

// Reusable IMAP connections (one per mail account): reconnecting for every
// scan took ~9 seconds.
const _sharedClients = new Map();

function configKey(cfg) {
  return `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.auth.user}:${cfg.mailbox}`;
}

async function acquireSharedClient(cfg) {
  const key = configKey(cfg);
  const existing = _sharedClients.get(key);
  if (existing && existing.usable) return existing;
  if (existing) {
    try {
      await existing.logout();
    } catch (_) {}
    _sharedClients.delete(key);
  }
  const client = createClient(cfg);
  await client.connect();
  _sharedClients.set(key, client);
  client.on('close', () => {
    if (_sharedClients.get(key) === client) _sharedClients.delete(key);
  });
  return client;
}

function dropSharedClient(client) {
  for (const [key, c] of _sharedClients) {
    if (c === client) _sharedClients.delete(key);
  }
  try {
    client.close();
  } catch (_) {}
}

/** Close reusable IMAP connection(s): one account on logout, all when no userId. */
async function closeImapConnection(userId = null) {
  let keys;
  if (userId) {
    const cfg = getImapConfig(userId);
    keys = cfg ? [configKey(cfg)] : [];
  } else {
    keys = [..._sharedClients.keys()];
  }

  let closed = 0;
  for (const key of keys) {
    const client = _sharedClients.get(key);
    if (!client) continue;
    _sharedClients.delete(key);
    closed++;
    try {
      await client.logout();
    } catch (_) {
      try {
        client.close();
      } catch (_) {}
    }
  }
  return closed > 0;
}

/** Run an operation on the shared client, reconnecting once if it dropped. */
async function runOnShared(cfg, fn) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    let client;
    try {
      client = await acquireSharedClient(cfg);
      return await fn(client);
    } catch (err) {
      lastErr = err;
      if (client) dropSharedClient(client);
    }
  }
  throw lastErr;
}

function friendlyImapError(err, cfg) {
  const detail = `${err.code || ''} ${err.message || ''}`;
  if (/EAI_FAIL|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(detail)) {
    return `Could not find the IMAP server "${cfg.host}". Check the IMAP Host in Settings - for Yahoo use imap.mail.yahoo.com.`;
  }
  if (/AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|EAUTH/i.test(detail)) {
    return 'IMAP login failed. Check the email/username and the app password (use an app password, not your normal password).';
  }
  if (/ETIMEDOUT|ESOCKET|ECONNECTION|ECONNREFUSED/i.test(detail)) {
    return `Could not connect to ${cfg.host}:${cfg.port}. Check the host, port and SSL setting (993 with SSL).`;
  }
  return `IMAP error: ${err.message}`;
}

async function parseMessageSource(source, uid, baseMeta = {}) {
  const parsed = await simpleParser(source);
  const fromEntry = parsed.from && parsed.from.value && parsed.from.value[0];
  const fromEmail = baseMeta.from_email || (fromEntry && fromEntry.address) || '';
  const fromName = baseMeta.from_name || (fromEntry && fromEntry.name) || '';
  const bodyText = parsed.text || '';
  return {
    ...baseMeta,
    id: String(uid),
    threadId: null,
    thread_id: null,
    message_id: parsed.messageId || baseMeta.message_id || '',
    in_reply_to: parsed.inReplyTo || baseMeta.in_reply_to || parsed.messageId || '',
    references: Array.isArray(parsed.references) ? parsed.references.join(' ') : parsed.references || '',
    from: fromName ? `${fromName} <${fromEmail}>` : fromEmail,
    from_name: fromName,
    from_email: fromEmail,
    to: parsed.to ? parsed.to.text : baseMeta.to || '',
    cc: parsed.cc ? parsed.cc.text : baseMeta.cc || '',
    subject: parsed.subject || baseMeta.subject || '(No Subject)',
    date: parsed.date ? parsed.date.toISOString() : baseMeta.date || '',
    snippet: (bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    preview: (bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    body: bodyText || '',
    html: parsed.html ? sanitizeEmailHtml(parsed.html) : '',
  };
}

/** Lightweight envelope-only listing - used by the reply scanner (fast). */
async function fetchImapMetadata(limit = 10, userId = null) {
  const cfg = getImapConfig(userId);
  if (!cfg) return [];

  return withImapLock(async () => {
    const max = Math.min(Math.max(Number(limit) || 10, 1), 50);
    try {
      return await runOnShared(cfg, async (client) => {
        const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
        try {
          const exists = client.mailbox.exists;
          if (!exists) return [];
          const start = Math.max(1, exists - max + 1);
          const metas = [];
          for await (const msg of client.fetch(`${start}:*`, { uid: true, envelope: true, size: true, internalDate: true, flags: true })) {
            const env = msg.envelope || {};
            const fromEntry = env.from && env.from[0];
            const dateValue = env.date || msg.internalDate || '';
            metas.push({
              id: String(msg.uid),
              message_id: env.messageId || '',
              from_name: (fromEntry && fromEntry.name) || '',
              from_email: (fromEntry && fromEntry.address) || '',
              subject: env.subject || '(No Subject)',
              date: dateValue ? new Date(dateValue).toISOString() : '',
              size: msg.size || 0,
              seen: msg.flags ? msg.flags.has('\\Seen') : true,
              to: env.to ? env.to.map((t) => t.address).filter(Boolean).join(', ') : '',
              cc: env.cc ? env.cc.map((t) => t.address).filter(Boolean).join(', ') : '',
            });
          }
          return metas;
        } finally {
          try {
            lock.release();
          } catch (_) {}
        }
      });
    } catch (err) {
      console.error('fetchImapMetadata error:', err.message);
      return [];
    }
  });
}

/** Download and parse one message by UID. */
async function fetchImapEmailByUid(uid, userId = null) {
  const cfg = getImapConfig(userId);
  if (!cfg) return null;

  return withImapLock(async () => {
    try {
      return await runOnShared(cfg, async (client) => {
        const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
        try {
          const full = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!full || !full.source) return null;
          return await parseMessageSource(full.source, uid);
        } finally {
          try {
            lock.release();
          } catch (_) {}
        }
      });
    } catch (err) {
      console.error(`fetchImapEmailByUid(${uid}) error:`, err.message);
      return null;
    }
  });
}

/** Fetch the latest inbox emails over IMAP and map them to the app's shape. */
async function fetchRecentImapEmails(limit = 10, userId = null) {
  return withImapLock(() => _fetchRecentImapEmails(limit, userId));
}

async function _fetchRecentImapEmails(limit = 10, userId = null) {
  const cfg = getImapConfig(userId);
  if (!cfg) return [];

  const max = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const MAX_SOURCE_BYTES = 600 * 1024; // skip bodies of huge messages (attachments)
  const results = [];

  try {
    await runOnShared(cfg, async (client) => {
      const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
      try {
        const exists = client.mailbox.exists;
        if (!exists) return;
        const start = Math.max(1, exists - max + 1);

        // Phase 1: lightweight metadata for the newest messages.
        const metas = [];
        for await (const msg of client.fetch(`${start}:*`, { uid: true, envelope: true, size: true, internalDate: true, flags: true })) {
          metas.push(msg);
        }

        // Phase 2: download and parse bodies, skipping oversized messages.
        for (const meta of metas) {
          const env = meta.envelope || {};
          const fromEntry = env.from && env.from[0];
          const fromEmail = (fromEntry && fromEntry.address) || '';
          const fromName = (fromEntry && fromEntry.name) || '';
          const from = fromEntry ? (fromName ? `${fromName} <${fromEmail}>` : fromEmail) : '';
          const dateValue = env.date || meta.internalDate || '';

          const base = {
            id: String(meta.uid),
            threadId: null,
            thread_id: null,
            message_id: env.messageId || '',
            in_reply_to: env.inReplyTo || env.messageId || '',
            references: env.inReplyTo || '',
            from,
            from_name: fromName,
            from_email: fromEmail,
            to: env.to ? env.to.map((t) => t.address).filter(Boolean).join(', ') : '',
            subject: env.subject || '(No Subject)',
            date: dateValue ? new Date(dateValue).toISOString() : '',
            seen: meta.flags ? meta.flags.has('\\Seen') : true,
            snippet: '',
            preview: '',
            body: '',
            html: '',
          };

          if (meta.size && meta.size > MAX_SOURCE_BYTES) {
            base.preview = '(large message - open it in your mail app)';
            results.push(base);
            continue;
          }

          try {
            const full = await client.fetchOne(meta.uid, { source: true }, { uid: true });
            if (!full || !full.source) {
              results.push(base);
              continue;
            }
            results.push(await parseMessageSource(full.source, meta.uid, base));
          } catch (parseErr) {
            console.warn(`IMAP fetch/parse error for uid ${meta.uid}:`, parseErr.message);
            results.push(base);
          }
        }
      } finally {
        try {
          lock.release();
        } catch (_) {}
      }
    });
  } catch (err) {
    console.error('fetchRecentImapEmails error:', err.message);
    return [];
  }

  // Newest first.
  return results.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

module.exports = {
  loadImapSettings,
  ensureUserImapLoaded,
  getImapConfig,
  isImapConfigured,
  getPublicImapSettings,
  saveImapSettings,
  clearImapSettings,
  testImapConnection,
  fetchRecentImapEmails,
  fetchImapMetadata,
  fetchImapEmailByUid,
  closeImapConnection,
  getOnlyLoadedUserId,
};
