const nodemailer = require('nodemailer');
const { getSetting, setSetting, deleteSetting, getSettingsByPrefix } = require('./db_auth');

/**
 * SMTP app-password dispatch (no OAuth).
 *
 * Settings can come from the Settings UI (stored in the SQLite app_settings
 * table under "smtp_config") or from environment variables. Saved UI settings
 * take precedence over the environment.
 *
 * Environment fallback:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE (default: true when port is 465),
 *   SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_FROM_NAME, SMTP_REPLY_TO
 */

const SETTING_KEY = 'smtp_config';
let _dbConfig = null;
const _userConfigs = new Map();

function smtpKey(userId) {
  return userId ? `${SETTING_KEY}:u${userId}` : SETTING_KEY;
}

/** The user's own saved record. When userId is given, strictly isolated to that user. */
function storedConfig(userId = null) {
  if (userId) {
    const rec = _userConfigs.get(Number(userId));
    return normalizeConfig(rec) ? rec : null;
  }
  if (normalizeConfig(_dbConfig)) return _dbConfig;
  // Background jobs run without a user id; with exactly one loaded user
  // config (single-user installs), fall back to it. See imap_reader.js.
  if (_userConfigs.size === 1) {
    const [rec] = _userConfigs.values();
    if (normalizeConfig(rec)) return rec;
  }
  return _dbConfig;
}

// Common mail providers: email domain -> SMTP server.
const PROVIDER_HOSTS = {
  'gmail.com': 'smtp.gmail.com',
  'googlemail.com': 'smtp.gmail.com',
  'yahoo.com': 'smtp.mail.yahoo.com',
  'yahoo.co.in': 'smtp.mail.yahoo.com',
  'yahoo.co.uk': 'smtp.mail.yahoo.com',
  'outlook.com': 'smtp.office365.com',
  'hotmail.com': 'smtp.office365.com',
  'live.com': 'smtp.office365.com',
  'msn.com': 'smtp.office365.com',
  'zoho.com': 'smtp.zoho.com',
  'zoho.in': 'smtp.zoho.in',
};

/**
 * The SMTP host must be a server name, never an email address.
 * If someone enters an email address (a common mistake), derive the
 * provider's SMTP server from its domain instead of failing DNS.
 */
function resolveSmtpHost(hostValue) {
  const raw = String(hostValue || '').trim().toLowerCase();
  if (!raw) return '';
  if (!raw.includes('@')) return raw;

  const domain = raw.split('@').pop();
  if (!domain) return '';
  return PROVIDER_HOSTS[domain] || 'smtp.' + domain;
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = resolveSmtpHost(raw.host);
  const user = String(raw.user || '').trim();
  const pass = String(raw.pass || '');
  if (!host || !user || !pass) return null;

  const port = Number.parseInt(raw.port || '465', 10) || 465;
  const secure =
    raw.secure === undefined || raw.secure === null || raw.secure === ''
      ? port === 465
      : /^(1|true|yes|on)$/i.test(String(raw.secure).trim());

  // The From address must be a real email; fall back to the login address.
  const rawFrom = String(raw.fromEmail || '').trim();
  const fromEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rawFrom) ? rawFrom : user;

  return {
    host,
    port,
    secure,
    auth: { user, pass },
    fromEmail,
    fromName: String(raw.fromName || 'SAPCON Instruments').trim(),
    replyTo: String(raw.replyTo || '').trim() || null,
  };
}

function getEnvConfig() {
  const host = resolveSmtpHost(process.env.SMTP_HOST);
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  if (!host || !user || !pass) return null;

  const port = Number.parseInt(process.env.SMTP_PORT || '465', 10) || 465;
  const secure = process.env.SMTP_SECURE
    ? /^(1|true|yes|on)$/i.test(String(process.env.SMTP_SECURE).trim())
    : port === 465;

  return {
    host,
    port,
    secure,
    auth: { user, pass },
    fromEmail: (process.env.SMTP_FROM || process.env.SENDER_EMAIL || user).trim(),
    fromName: (process.env.SMTP_FROM_NAME || 'SAPCON Instruments').trim(),
    replyTo: (process.env.SMTP_REPLY_TO || '').trim() || null,
  };
}

/** Load SMTP settings saved from the Settings UI (call after initDb). */
async function loadSmtpSettings(userId = null) {
  const key = smtpKey(userId);
  try {
    const stored = await getSetting(key);
    const parsed = stored ? (typeof stored === 'string' ? JSON.parse(stored) : stored) : null;
    let record = parsed && typeof parsed === 'object' ? parsed : null;
    // Repair a saved host that is actually an email address (never a valid SMTP host).
    if (record && record.host && String(record.host).includes('@')) {
      record = { ...record, host: resolveSmtpHost(record.host) };
      try {
        await setSetting(key, record);
      } catch (_) {}
      console.warn(`SMTP host was an email address; using "${record.host}" instead.`);
    }
    if (userId) {
      if (record) _userConfigs.set(Number(userId), record);
      else _userConfigs.delete(Number(userId));
    } else {
      _dbConfig = record;
      // Prime per-user records so background jobs can resolve the saved
      // mailbox after a restart, before any sign-in (see imap_reader.js).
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
    console.warn('loadSmtpSettings failed:', err.message);
    if (userId) _userConfigs.delete(Number(userId));
    else _dbConfig = null;
  }
}

async function ensureUserSmtpLoaded(userId) {
  if (!userId) return;
  const uid = Number(userId);
  if (_userConfigs.has(uid)) return;
  await loadSmtpSettings(uid);
}

function getSmtpConfig(userId = null) {
  if (userId) {
    return normalizeConfig(storedConfig(userId));
  }
  return normalizeConfig(storedConfig(null)) || getEnvConfig();
}

function isSmtpConfigured(userId = null) {
  return Boolean(getSmtpConfig(userId));
}

function getSmtpSenderEmail(userId = null) {
  const cfg = getSmtpConfig(userId);
  return cfg ? cfg.fromEmail : null;
}

/** Safe view of the current SMTP settings (never includes the password). */
function getPublicSmtpSettings(userId = null) {
  const stored = storedConfig(userId);
  const cfg = getSmtpConfig(userId);
  const source = normalizeConfig(stored) ? 'settings' : cfg ? 'env' : null;
  const hasPassword = Boolean(
    (stored && stored.pass) || (source !== 'settings' && process.env.SMTP_PASS)
  );
  return {
    configured: Boolean(cfg),
    source,
    perUser: Boolean(userId),
    inherited: Boolean(userId && !normalizeConfig(_userConfigs.get(Number(userId))) && stored),
    host: cfg ? cfg.host : '',
    port: cfg ? cfg.port : 465,
    secure: cfg ? cfg.secure : true,
    user: cfg ? cfg.auth.user : '',
    fromEmail: cfg ? cfg.fromEmail : '',
    fromName: cfg ? cfg.fromName : '',
    hasPassword,
  };
}

/**
 * Save SMTP settings from the Settings UI. An empty password keeps the
 * previously saved one.
 */
async function saveSmtpSettings(input = {}, userId = null) {
  const host = resolveSmtpHost(input.host);
  const user = String(input.user || '').trim();
  if (!host) return { success: false, message: 'SMTP host is required (e.g. smtp.gmail.com).' };
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) {
    return {
      success: false,
      message: 'SMTP host looks invalid. Enter the mail server (e.g. smtp.gmail.com), not your email address.',
    };
  }
  if (!user) return { success: false, message: 'SMTP username (email) is required.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user)) {
    return {
      success: false,
      message: `SMTP username must be a full email address (got "${user}"), e.g. yourname@yahoo.com.`,
    };
  }

  const fromEmailInput = String(input.fromEmail || '').trim();
  if (fromEmailInput && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fromEmailInput)) {
    return {
      success: false,
      message: `From Email must be a valid email address (got "${fromEmailInput}") - use the same address as the SMTP username.`,
    };
  }

  // Only the user's own saved password is kept - never another user's.
  const ownRecord = userId ? _userConfigs.get(Number(userId)) : _dbConfig;
  const existingPass = (ownRecord && ownRecord.pass) || '';
  const pass = String(input.pass || '').trim() || existingPass;
  if (!pass) {
    return { success: false, message: 'App password is required the first time you save.' };
  }

  const port = Number.parseInt(input.port || '465', 10);
  if (!port || port < 1 || port > 65535) {
    return { success: false, message: 'SMTP port must be between 1 and 65535.' };
  }

  const record = {
    host,
    port,
    secure:
      input.secure === undefined || input.secure === null || input.secure === ''
        ? port === 465
        : Boolean(input.secure),
    user,
    pass,
    fromEmail: String(input.fromEmail || '').trim() || user,
    fromName: String(input.fromName || '').trim() || 'SAPCON Instruments',
  };

  const ok = await setSetting(smtpKey(userId), record);
  if (!ok) return { success: false, message: 'Could not save SMTP settings to the database.' };

  if (userId) _userConfigs.set(Number(userId), record);
  else _dbConfig = record;
  return { success: true, message: 'SMTP settings saved.', smtp: getPublicSmtpSettings(userId) };
}

async function clearSmtpSettings(userId = null) {
  await deleteSetting(smtpKey(userId));
  if (userId) _userConfigs.delete(Number(userId));
  else _dbConfig = null;
  return { success: true, message: 'SMTP settings cleared.', smtp: getPublicSmtpSettings(userId) };
}

async function sendEmailSmtp({ toEmail, subject, body, fromName = null, inReplyTo = null, references = null, userId = null }) {
  if (userId) await ensureUserSmtpLoaded(userId);
  const cfg = getSmtpConfig(userId);
  if (!cfg) {
    return {
      success: false,
      message: 'SMTP is not configured. Add your mail account and app password in Settings (or .env).',
    };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.auth,
      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 30000,
    });

    const isHtml = /<(?:html|body|div|p|table|br|strong|span)\b/i.test(body || '');
    const headers = {};
    if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
    if (references) headers['References'] = references;

    const mailOptions = {
      from: `"${fromName || cfg.fromName}" <${cfg.fromEmail}>`,
      to: toEmail,
      subject: subject,
      [isHtml ? 'html' : 'text']: body,
      ...(cfg.replyTo ? { replyTo: cfg.replyTo } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    };

    const info = await transporter.sendMail(mailOptions);
    return {
      success: true,
      message: `Email sent via SMTP! (Message ID: ${info.messageId || 'OK'})`,
      messageId: info.messageId || null,
    };
  } catch (err) {
    console.error('SMTP dispatch error:', err.message);
    const detail = `${err.code || ''} ${err.message || ''}`;
    let message;
    if (/EAI_FAIL|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(detail)) {
      message = `Could not find the SMTP server "${cfg.host}". Check the SMTP Host in Settings - for Gmail use smtp.gmail.com, not your email address.`;
    } else if (/EAUTH|invalid login|authentication/i.test(detail)) {
      message = 'SMTP authentication failed. Check the email/username and the app password (use an app password, not your normal password).';
    } else if (/ESOCKET|ECONNECTION|ETIMEDOUT|ECONNREFUSED|ETIMEDOUT/i.test(detail)) {
      message = `Could not connect to ${cfg.host}:${cfg.port}. Check the host, port and encryption (587 STARTTLS or 465 SSL).`;
    } else {
      message = `SMTP dispatch error: ${err.message}`;
    }
    return { success: false, message };
  }
}

module.exports = {
  loadSmtpSettings,
  ensureUserSmtpLoaded,
  resolveSmtpHost,
  getSmtpConfig,
  isSmtpConfigured,
  getSmtpSenderEmail,
  getPublicSmtpSettings,
  saveSmtpSettings,
  clearSmtpSettings,
  sendEmailSmtp,
};
