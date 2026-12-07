const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
require('dotenv').config();

// Clerk SDK initialization for authentication
const { Clerk } = require('@clerk/clerk-sdk-node');
const clerk = new Clerk({
  secretKey: process.env.CLERK_SECRET_KEY,
  // publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
});

// Basic Clerk user check - to be implemented with session tokens
async function getClerkUser() {
  try {
    // TODO: Implement Clerk session verification
    return null;
  } catch (error) {
    console.error('Clerk user fetch error:', error);
    return null;
  }
}

// Clerk auth middleware - checks for Clerk session
function clerkAuthMiddleware(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer')) {
      const token = authHeader.split(' ')[1];
      // TODO: Verify Clerk token and set req.clerkUser
      req.clerkUser = null;
    }
    next();
  } catch (error) {
    console.error('Clerk middleware error:', error);
    next();
  }
}

const {
  identifyColumns,
  loadDataFile,
  ensureWorkflowColumns,
} = require('./sheet_manager');

const { GeminiAgent } = require('./agent_engine');

const {
  isAuthenticated,
  getLoggedInEmail,
  getAuthorizationUrl,
  exchangeCodeForToken,
  sendEmailGmail,
  logout,
  getYahooAuthorizationUrl,
  exchangeYahooCodeForToken,
  isYahooAuthenticated,
  getYahooLoggedInEmail,
  logoutYahoo,
  sendEmailYahoo,
} = require('./oauth_handler');

const { fetchRecentInboxEmails } = require('./email_reader');

const {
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
  getAllLeads,
  getLeadById,
  getQueueLeads,
  insertLead,
  updateLeadStatus,
  updateLeadContent,
  deleteLead,
} = require('./db_auth');

const ROOT = __dirname;
const isServerlessEnv = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
const PROFILE_PATH = path.join(ROOT, 'company_profile.json');
const DEFAULT_EXCEL = isServerlessEnv ? path.join('/tmp', 'leads.xlsx') : path.join(ROOT, 'leads.xlsx');
const PORT = process.env.PORT || 8000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_COOKIE = 'sapcon_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

const app = express();

// ──────────────────────────────────────────────
// Middleware
// ──────────────────────────────────────────────

// Restrict cross-origin access to configured origins or the same host.
const allowedOrigins = (process.env.APP_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    let sameHost = false;
    try {
      sameHost = new URL(origin).host === host;
    } catch (_) {}
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const allowed = allowedOrigins.length > 0
      ? allowedOrigins.includes(origin)
      : sameHost || isLocal;

    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    }
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Netlify functions rewrite support (strip /.netlify/functions/server prefix if present)
app.use((req, res, next) => {
  if (req.url.startsWith('/.netlify/functions/server')) {
    req.url = req.url.replace('/.netlify/functions/server', '') || '/';
  }
  next();
});

// Static Mounts
app.use('/static', express.static(path.join(ROOT, 'static')));
// Prefer the published copy so local runs match what Netlify serves.
const IMAGES_DIR = fs.existsSync(path.join(ROOT, 'static', 'images'))
  ? path.join(ROOT, 'static', 'images')
  : path.join(ROOT, 'images');
app.use('/images', express.static(IMAGES_DIR));

// Multer memory storage for uploads (bounded to prevent memory exhaustion)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[m]));
}

function parseCookies(header) {
  const out = {};
  String(header || '')
    .split(';')
    .forEach((pair) => {
      const idx = pair.indexOf('=');
      if (idx === -1) return;
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      if (key) out[key] = decodeURIComponent(val);
    });
  return out;
}

function getSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return null;
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' || isServerlessEnv;
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' || isServerlessEnv;
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

// ── OAuth CSRF protection ──────────────────────────────
// A random state value is stored in an HttpOnly cookie and echoed back by the
// provider. The callback only proceeds when both values match.
const OAUTH_STATE_COOKIE = 'sapcon_oauth_state';
const OAUTH_STATE_TTL_SECONDS = 600;

function oauthStateCookieParts(maxAge) {
  const secure = process.env.NODE_ENV === 'production' || isServerlessEnv;
  const parts = [
    `${OAUTH_STATE_COOKIE}=`,
    'Path=/auth',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts;
}

function issueOAuthState(res) {
  const state = crypto.randomBytes(24).toString('hex');
  const parts = oauthStateCookieParts(OAUTH_STATE_TTL_SECONDS);
  parts[0] = `${OAUTH_STATE_COOKIE}=${state}`;
  res.setHeader('Set-Cookie', parts.join('; '));
  return state;
}

function clearOAuthStateCookie(res) {
  res.append('Set-Cookie', oauthStateCookieParts(0).join('; '));
}

function isValidOAuthState(req) {
  const expected = parseCookies(req.headers.cookie)[OAUTH_STATE_COOKIE];
  const received = String(req.query.state || '');
  if (!expected || !received || expected.length !== received.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
  } catch (_) {
    return false;
  }
}

function rejectOAuthState(res) {
  return res.status(400).send(
    '<h1>Sign-in failed</h1><p>The OAuth state check failed. Please start the sign-in flow again.</p>'
  );
}

async function requireAuth(req, res, next) {
  try {
    const token = getSessionToken(req);
    const user = token ? await getSessionUser(token) : null;
    if (user) {
      req.user = user;
      return next();
    }
    // Single-user mode: a connected mail account acts as the owner identity.
    if ((await isAuthenticated()) || (await isYahooAuthenticated())) {
      return next();
    }
    return res.status(401).json({
      detail: 'AUTH_REQUIRED: Please sign in with your workbench account or connect Yahoo/Google.',
    });
  } catch (err) {
    return res.status(401).json({ detail: 'AUTH_REQUIRED: ' + err.message });
  }
}

function isValidEmail(value) {
  return EMAIL_RE.test(String(value || '').trim());
}

function nowString() {
  return new Date().toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

// ──────────────────────────────────────────────
// Application state
// ──────────────────────────────────────────────

const batchJobStatus = {
  is_processing: false,
  total: 0,
  completed: 0,
  current_company: '',
  error: null,
};

async function persistBatchStatus() {
  try {
    await setSetting('batch_job_status', batchJobStatus);
  } catch (_) {}
}

async function getBatchStatus() {
  if (!batchJobStatus.total) {
    try {
      const stored = await getSetting('batch_job_status');
      if (stored) {
        const parsed = typeof stored === 'string' ? JSON.parse(stored) : stored;
        Object.assign(batchJobStatus, parsed, { is_processing: false });
      }
    } catch (_) {}
  }
  return batchJobStatus;
}

function getCompanyProfile() {
  if (fs.existsSync(PROFILE_PATH)) {
    try {
      const raw = fs.readFileSync(PROFILE_PATH, 'utf-8');
      return JSON.parse(raw);
    } catch (_) {}
  }
  return {
    company_name: 'SAPCON Instruments Pvt. Ltd.',
    sender_name: 'Elvis Joseph',
    sender_designation: 'Regional Manager – South India Sales',
    sender_email: process.env.SENDER_EMAIL || '',
    company_website: 'https://www.sapconinstruments.com',
    sender_phone: '8871428228 / 0731-4757576, 75',
    call_to_action: 'Are you open for a quick 10-minute call this week to explore this?',
  };
}

function getAgent() {
  return new GeminiAgent(process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL || undefined);
}

/**
 * Ensure the DB holds the leads from the bundled Excel file on first run.
 * After this, SQLite is the single source of truth for lead identity.
 */
async function ensureLeadsImported() {
  let dbLeads = await getAllLeads();
  if (dbLeads.length > 0) return dbLeads;
  if (!fs.existsSync(DEFAULT_EXCEL)) return dbLeads;

  // Only seed from the bundled spreadsheet once, so deleting all leads does
  // not resurrect them on the next request.
  const alreadyImported = await getSetting('leads_imported');
  if (alreadyImported) return dbLeads;

  const rows = ensureWorkflowColumns(loadDataFile(DEFAULT_EXCEL));
  for (const r of rows) {
    const companyName = String(r['Company Name'] || '').trim();
    const email = String(r['Email'] || '').trim();
    if (!companyName && !email) continue;
    await insertLead({
      company_name: companyName,
      contact_person: String(r['Contact Person'] || ''),
      email,
      demand: String(r['Demand'] || ''),
      subject: String(r['Generated Subject'] || ''),
      body: String(r['Generated Email Body'] || ''),
      status: String(r['Status'] || 'Waiting for Approval'),
      sent_timestamp: String(r['Sent Timestamp'] || ''),
    });
  }
  await setSetting('leads_imported', '1');
  return getAllLeads();
}

function leadToQueueItem(r) {
  return {
    queue_id: `lead_${r.id}`,
    lead_id: r.id,
    company_name: String(r.company_name || ''),
    contact_person: String(r.contact_person || ''),
    email: String(r.email || ''),
    demand: String(r.demand || ''),
    subject: String(r.subject || `Instrumentation inquiry for ${r.company_name || 'Client'}`),
    body: String(r.body || ''),
    status: String(r.status || 'Waiting for Approval'),
    created_at: r.created_at ? String(r.created_at) : 'Imported',
  };
}

async function dispatchEmail(toEmail, subject, body, opts = {}) {
  if (!isValidEmail(toEmail)) {
    return { ok: false, message: 'Invalid recipient email address.' };
  }
  const profile = getCompanyProfile();
  const senderName = profile.sender_name || 'SAPCON Instruments';
  const profileSender = profile.sender_email || process.env.SENDER_EMAIL || null;

  const googleConnected = await isAuthenticated();
  const yahooConnected = await isYahooAuthenticated();
  const preferYahoo = String(process.env.MAIL_PROVIDER || '').toLowerCase() === 'yahoo';

  const tryGoogle = async () => {
    const res = await sendEmailGmail({
      toEmail,
      subject,
      body,
      fromName: senderName,
      fromEmail: profileSender,
      inReplyTo: opts.inReplyTo || null,
      references: opts.references || null,
      threadId: opts.threadId || null,
    });
    return res.success
      ? { ok: true, message: res.message, messageId: res.messageId || null }
      : { ok: false, message: res.message || 'Gmail dispatch failed.' };
  };

  const tryYahoo = async () => {
    const res = await sendEmailYahoo({
      toEmail,
      subject,
      body,
      fromName: senderName,
      fromEmail: profileSender,
    });
    return res.success
      ? { ok: true, message: res.message, messageId: res.messageId || null }
      : { ok: false, message: res.message || 'Yahoo dispatch failed.' };
  };

  if (preferYahoo) {
    if (yahooConnected) return tryYahoo();
    if (googleConnected) return tryGoogle();
  } else {
    if (googleConnected) return tryGoogle();
    if (yahooConnected) return tryYahoo();
  }

  return {
    ok: false,
    message:
      'AUTH_REQUIRED: Please connect your Yahoo or Google account (Sign In -> Continue with Yahoo or Google) to dispatch emails directly.',
  };
}

// ──────────────────────────────────────────────
// Page Routes
// ──────────────────────────────────────────────

app.get('/', (req, res) => {
  const userAgent = (req.headers['user-agent'] || '').toLowerCase();
  const isMobile =
    'mobile' in req.query ||
    ['iphone', 'android', 'mobile'].some((dev) => userAgent.includes(dev));

  const staticDir = path.join(ROOT, 'static');

  if (isMobile) {
    const mobileFile = path.join(staticDir, 'mobile.html');
    if (fs.existsSync(mobileFile)) return res.sendFile(mobileFile);
  }

  const indexFile = path.join(staticDir, 'index.html');
  if (fs.existsSync(indexFile)) return res.sendFile(indexFile);

  res.send('SAPCON Workbench Running');
});

app.get('/mobile', (req, res) => {
  const mobileFile = path.join(ROOT, 'static', 'mobile.html');
  if (fs.existsSync(mobileFile)) return res.sendFile(mobileFile);
  res.send('Mobile Page Not Found');
});

// ──────────────────────────────────────────────
// Auth Routes
// ──────────────────────────────────────────────

app.post('/auth/register', async (req, res) => {
  const { name = '', email = '', password = '' } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ detail: 'Please enter a valid email address.' });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ detail: 'Password must be at least 6 characters.' });
  }

  const result = await registerUser(name, email, password);
  if (!result.success) {
    return res.status(400).json({ detail: result.message });
  }
  const token = await createSession(result.user.id);
  if (token) setSessionCookie(res, token);
  return res.json({ success: true, message: result.message, user: result.user, token });
});

app.post('/auth/login', async (req, res) => {
  const { email = '', password = '' } = req.body || {};
  const result = await authenticateUser(email, password);
  if (!result.success) {
    return res.status(401).json({ detail: result.message });
  }
  const token = await createSession(result.user.id);
  if (token) setSessionCookie(res, token);
  return res.json({ success: true, message: result.message, user: result.user, token });
});

app.get('/auth/status', async (req, res) => {
  try {
    const token = getSessionToken(req);
    const sessionUser = token ? await getSessionUser(token) : null;

    const googleAuthenticated = await isAuthenticated();
    const googleEmail = googleAuthenticated ? await getLoggedInEmail() : null;
    const yahooAuthenticated = await isYahooAuthenticated();
    const yahooEmail = yahooAuthenticated ? await getYahooLoggedInEmail() : null;

    let user = sessionUser;
    const primaryEmail = googleEmail || yahooEmail || (sessionUser && sessionUser.email) || null;
    if (!user && primaryEmail) {
      user = (await getUserByEmail(primaryEmail)) || (await upsertGoogleUser(primaryEmail));
    }

    return res.json({
      authenticated: Boolean(sessionUser || googleAuthenticated || yahooAuthenticated),
      email: primaryEmail,
      user: user || null,
      session: sessionUser || null,
      google: { authenticated: googleAuthenticated, email: googleEmail },
      yahoo: { authenticated: yahooAuthenticated, email: yahooEmail },
    });
  } catch (err) {
    return res.json({
      authenticated: false,
      email: null,
      user: null,
      session: null,
      google: { authenticated: false, email: null },
      yahoo: { authenticated: false, email: null },
    });
  }
});

function getRequestRedirectUri(req) {
  if (process.env.REDIRECT_URI) return process.env.REDIRECT_URI;
  const host = req.get('x-forwarded-host') || req.get('host');
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  if (host && !host.includes('localhost') && !host.includes('127.0.0.1')) {
    return `${proto}://${host}/auth/callback`;
  }
  return null;
}

function getYahooRequestRedirectUri(req) {
  if (process.env.YAHOO_REDIRECT_URI) return process.env.YAHOO_REDIRECT_URI;
  const host = req.get('x-forwarded-host') || req.get('host') || 'localhost:8000';
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  return `${proto}://${host}/auth/yahoo/callback`;
}

app.get('/auth/yahoo', (req, res) => {
  try {
    const callbackUri = getYahooRequestRedirectUri(req);
    const state = issueOAuthState(res);
    const authUrl = getYahooAuthorizationUrl(callbackUri, state);
    return res.redirect(authUrl);
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.get('/auth/yahoo/login-url', (req, res) => {
  try {
    const callbackUri = getYahooRequestRedirectUri(req);
    const state = issueOAuthState(res);
    const authUrl = getYahooAuthorizationUrl(callbackUri, state);
    return res.json({ url: authUrl });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.get('/auth/yahoo/callback', async (req, res) => {
  const { code, error } = req.query;

  if (!isValidOAuthState(req)) return rejectOAuthState(res);

  if (error) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Yahoo Authentication Error</title></head>
      <body style="font-family:sans-serif; text-align:center; padding:40px 20px; background:#F8FAFC;">
          <div style="background:white; border-radius:16px; padding:30px; max-width:400px; margin:0 auto; box-shadow:0 4px 20px rgba(0,0,0,0.08);">
              <div style="font-size:48px; margin-bottom:16px;">&#10060;</div>
              <h2 style="color:#DC2626; margin-bottom:8px;">Yahoo Sign In Failed</h2>
              <p style="color:#64748B; font-size:14px; margin-bottom:24px;">${escapeHtml(error)}</p>
              <a href="/auth/yahoo" style="display:inline-block; background:#6001D2; color:white; padding:12px 24px; border-radius:8px; text-decoration:none; font-weight:600;">Try Again</a>
          </div>
      </body>
      </html>
    `);
  }

  if (!code) {
    return res.status(400).send('Missing auth code from Yahoo');
  }

  try {
    const callbackUri = getYahooRequestRedirectUri(req);
    await exchangeYahooCodeForToken(code, callbackUri);
    const yahooEmail = await getYahooLoggedInEmail();
    let yahooUserRecord = null;
    if (yahooEmail) {
      yahooUserRecord = await upsertGoogleUser(yahooEmail);
      if (yahooUserRecord && yahooUserRecord.id) {
        const token = await createSession(yahooUserRecord.id);
        if (token) setSessionCookie(res, token);
      }
    }
    clearOAuthStateCookie(res);

    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Yahoo Auth Success</title>
      </head>
      <body style="font-family:sans-serif; text-align:center; padding:40px 20px; background:#FAF5FF; margin:0;">
          <div style="background:white; border-radius:20px; padding:32px 24px; max-width:420px; margin:20px auto; box-shadow:0 8px 30px rgba(96,1,210,0.12); border:1px solid #E9D5FF;">
              <div style="width:64px; height:64px; background:#F3E8FF; border-radius:50%; display:flex; align-items:center; justify-content:center; margin:0 auto 16px;">
                  <svg width="36" height="36" viewBox="0 0 24 24" fill="#6001D2"><path d="M14.73 12.87l4.98-9.87h-3.41l-3.26 6.94-3.28-6.94H6.3l4.99 9.87V21h3.44v-8.13zm6.27-4.14a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0z"/></svg>
              </div>
              <h2 style="color:#581C87; font-size:22px; margin:0 0 8px 0;">Yahoo Connected!</h2>
              <p style="color:#475569; font-size:14px; margin:0 0 16px 0;">
                  Authenticated as:<br><strong style="color:#0F172A; font-size:15px;">${escapeHtml(yahooEmail || 'Yahoo User')}</strong>
              </p>
              <div style="background:#F8FAFC; border-radius:12px; padding:14px; margin-bottom:24px; font-size:13px; color:#64748B;">
                  Yahoo OAuth 2.0 is now connected and ready.
              </div>
              <a href="/" style="display:block; background:#6001D2; color:white; padding:15px 20px; border-radius:12px; text-decoration:none; font-weight:700; font-size:16px; margin-bottom:12px; box-shadow:0 4px 14px rgba(96,1,210,0.35);">
                  Open Web Dashboard
              </a>
          </div>
          <script>
              try {
                  const u = ${JSON.stringify(yahooUserRecord || { email: yahooEmail, name: (yahooEmail ? yahooEmail.split('@')[0] : 'Yahoo User') })};
                  localStorage.setItem('sapcon_user', JSON.stringify(u));
              } catch (_) {}
              setTimeout(() => {
                  window.location.href = "/?yahoo_success=1";
              }, 1200);
          </script>
      </body>
      </html>
    `);
  } catch (err) {
    return res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Yahoo Authentication Error</title></head>
      <body style="font-family:sans-serif; text-align:center; padding:40px 20px; background:#FEF2F2;">
          <div style="background:white; border-radius:16px; padding:30px; max-width:400px; margin:0 auto; box-shadow:0 4px 20px rgba(0,0,0,0.08);">
              <div style="font-size:48px; margin-bottom:16px;">&#9888;&#65039;</div>
              <h2 style="color:#DC2626; margin-bottom:8px;">Yahoo OAuth Exchange Failed</h2>
              <p style="color:#64748B; font-size:13px; margin-bottom:24px;">${escapeHtml(err.message)}</p>
              <a href="/auth/yahoo" style="display:inline-block; background:#6001D2; color:white; padding:12px 24px; border-radius:8px; text-decoration:none; font-weight:600;">Retry Authentication</a>
          </div>
      </body>
      </html>
    `);
  }
});

app.get('/auth/login', (req, res) => {
  try {
    const callbackUri = getRequestRedirectUri(req);
    const state = issueOAuthState(res);
    const authUrl = getAuthorizationUrl(callbackUri, state);
    return res.redirect(authUrl);
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.get('/auth/login-url', (req, res) => {
  try {
    const callbackUri = getRequestRedirectUri(req);
    const state = issueOAuthState(res);
    const authUrl = getAuthorizationUrl(callbackUri, state);
    return res.json({ url: authUrl });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.get('/auth/callback', async (req, res) => {
  const { code, error } = req.query;

  if (!isValidOAuthState(req)) return rejectOAuthState(res);

  if (error) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Authentication Error</title></head>
      <body style="font-family:sans-serif; text-align:center; padding:40px 20px; background:#F8FAFC;">
          <div style="background:white; border-radius:16px; padding:30px; max-width:400px; margin:0 auto; box-shadow:0 4px 20px rgba(0,0,0,0.08);">
              <div style="font-size:48px; margin-bottom:16px;">&#10060;</div>
              <h2 style="color:#DC2626; margin-bottom:8px;">Sign In Failed</h2>
              <p style="color:#64748B; font-size:14px; margin-bottom:24px;">${escapeHtml(error)}</p>
              <a href="/auth/login" style="display:inline-block; background:#2563EB; color:white; padding:12px 24px; border-radius:8px; text-decoration:none; font-weight:600;">Try Again</a>
          </div>
      </body>
      </html>
    `);
  }

  if (!code) {
    return res.status(400).send('Missing auth code');
  }

  try {
    const callbackUri = getRequestRedirectUri(req);
    await exchangeCodeForToken(code, callbackUri);
    const googleEmail = await getLoggedInEmail();
    let googleUserRecord = null;
    if (googleEmail) {
      googleUserRecord = await upsertGoogleUser(googleEmail);
      if (googleUserRecord && googleUserRecord.id) {
        const token = await createSession(googleUserRecord.id);
        if (token) setSessionCookie(res, token);
      }
    }
    clearOAuthStateCookie(res);

    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Google Auth Success</title>
      </head>
      <body style="font-family:sans-serif; text-align:center; padding:40px 20px; background:#F0FDF4; margin:0;">
          <div style="background:white; border-radius:20px; padding:32px 24px; max-width:420px; margin:20px auto; box-shadow:0 8px 30px rgba(22,163,74,0.12); border:1px solid #BBF7D0;">
              <div style="width:64px; height:64px; background:#DCFCE7; border-radius:50%; display:flex; align-items:center; justify-content:center; margin:0 auto 16px;">
                  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#16A34A" stroke-width="3"><polyline points="20 6 9 17 4 12"></polyline></svg>
              </div>
              <h2 style="color:#166534; font-size:22px; margin:0 0 8px 0;">Google Connected!</h2>
              <p style="color:#475569; font-size:14px; margin:0 0 16px 0;">
                  Authenticated as:<br><strong style="color:#0F172A; font-size:15px;">${escapeHtml(googleEmail || 'Google User')}</strong>
              </p>
              <div style="background:#F8FAFC; border-radius:12px; padding:14px; margin-bottom:24px; font-size:13px; color:#64748B;">
                  Gmail API is now authorized to send all verified sales outreach &amp; quote emails.
              </div>
              <a href="sapcon://oauth-callback" style="display:block; background:#2563EB; color:white; padding:15px 20px; border-radius:12px; text-decoration:none; font-weight:700; font-size:16px; margin-bottom:12px; box-shadow:0 4px 14px rgba(37,99,235,0.35);">
                  &#128640; Return to SAPCON App
              </a>
              <a href="/" style="display:block; background:#F1F5F9; color:#1E293B; padding:12px; border-radius:10px; text-decoration:none; font-weight:600; font-size:14px; margin-bottom:12px;">
                  Open Web Dashboard
              </a>
              <p style="font-size:12px; color:#94A3B8; margin:0;">
                  You are now fully logged in. Returning to mobile app...
              </p>
          </div>
          <script>
              try {
                  const gu = ${JSON.stringify(googleUserRecord || { email: googleEmail, name: (googleEmail ? googleEmail.split('@')[0] : 'Google User') })};
                  localStorage.setItem('sapcon_user', JSON.stringify(gu));
              } catch (_) {}
              if (navigator.userAgent.match(/Android|iPhone|Mobile/i)) {
                  setTimeout(() => {
                      window.location.href = "sapcon://oauth-callback";
                  }, 500);
              } else {
                  setTimeout(() => {
                      window.location.href = "/?auth_success=1";
                  }, 1200);
              }
          </script>
      </body>
      </html>
    `);
  } catch (err) {
    return res.status(500).send(`
      <!DOCTYPE html>
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Authentication Error</title></head>
      <body style="font-family:sans-serif; text-align:center; padding:40px 20px; background:#FEF2F2;">
          <div style="background:white; border-radius:16px; padding:30px; max-width:400px; margin:0 auto; box-shadow:0 4px 20px rgba(0,0,0,0.08);">
              <div style="font-size:48px; margin-bottom:16px;">&#9888;&#65039;</div>
              <h2 style="color:#DC2626; margin-bottom:8px;">OAuth Exchange Failed</h2>
              <p style="color:#64748B; font-size:13px; margin-bottom:24px;">${escapeHtml(err.message)}</p>
              <a href="/auth/login" style="display:inline-block; background:#2563EB; color:white; padding:12px 24px; border-radius:8px; text-decoration:none; font-weight:600;">Retry Authentication</a>
          </div>
      </body>
      </html>
    `);
  }
});

const handleLogout = async (req, res) => {
  const token = getSessionToken(req);
  if (token) await destroySession(token);
  clearSessionCookie(res);
  await logout();
  await logoutYahoo();
  return res.json({ success: true, message: 'Logged out successfully' });
};
app.get('/auth/logout', handleLogout);
app.post('/auth/logout', handleLogout);

// ──────────────────────────────────────────────
// Leads & Queue API
// ──────────────────────────────────────────────

app.get('/api/leads', requireAuth, async (req, res) => {
  const dbLeads = await ensureLeadsImported();
  const leadsList = dbLeads.map((r) => ({
    id: r.id,
    company_name: String(r.company_name || ''),
    contact_person: String(r.contact_person || ''),
    email: String(r.email || ''),
    demand: String(r.demand || ''),
    subject: String(r.subject || ''),
    body: String(r.body || ''),
    status: String(r.status || 'Pending'),
    sent_at: String(r.sent_timestamp || ''),
  }));

  const profile = getCompanyProfile();
  return res.json({
    success: true,
    leads: leadsList,
    queue: (await getQueueLeads()).map(leadToQueueItem),
    company_name: profile.company_name || 'SAPCON Instruments',
  });
});

app.get('/api/queue', requireAuth, async (req, res) => {
  const allLeads = await ensureLeadsImported();
  const queue = [];
  const sentLeads = [];
  const approvedLeads = [];

  for (const r of allLeads) {
    const st = String(r.status || '').trim().toLowerCase();
    if (st.startsWith('sent')) {
      sentLeads.push({
        queue_id: `sent_${r.id}`,
        lead_id: r.id,
        company_name: String(r.company_name || ''),
        email: String(r.email || ''),
        subject: String(r.subject || ''),
        body: String(r.body || ''),
        status: 'Sent Out',
        created_at: String(r.sent_timestamp || 'Sent'),
      });
    } else if (st.includes('approved')) {
      approvedLeads.push({
        queue_id: `approved_${r.id}`,
        lead_id: r.id,
        company_name: String(r.company_name || ''),
        email: String(r.email || ''),
        subject: String(r.subject || ''),
        body: String(r.body || ''),
        status: 'Approved',
        created_at: 'Approved',
      });
    } else if (!st.includes('discarded') && !st.includes('cancelled')) {
      queue.push(leadToQueueItem(r));
    }
  }

  const jobStatus = await getBatchStatus();

  return res.json({
    success: true,
    count: queue.length,
    queue,
    sent_leads: sentLeads,
    approved_leads: approvedLeads,
    job_status: jobStatus,
    metrics: {
      pending_review: queue.length,
      approved: approvedLeads.length,
      sent: sentLeads.length,
      total_leads: allLeads.length,
    },
  });
});

async function runBatchDraftingTask(records, autoSend = false) {
  const agent = getAgent();
  const profile = getCompanyProfile();

  batchJobStatus.is_processing = true;
  batchJobStatus.total = records.length;
  batchJobStatus.completed = 0;
  batchJobStatus.error = null;
  await persistBatchStatus();

  for (const item of records) {
    const leadId = item.id;
    const cName = item.company_name || '';
    const eMail = item.email || '';
    const pName = item.contact_person || '';
    const demand = item.demand || '';

    batchJobStatus.current_company = cName;

    try {
      if (!isValidEmail(eMail)) {
        if (leadId) await updateLeadStatus(leadId, 'Invalid Email');
        continue;
      }

      const aiOut = await agent.generateColdEmail(
        {
          company_name: cName,
          contact_person: pName,
          email: eMail,
          demand,
        },
        profile
      );

      const subj = aiOut.subject || `Instrumentation for ${cName} | SAPCON`;
      const body = aiOut.body || '';

      if (autoSend) {
        const { ok, message } = await dispatchEmail(eMail, subj, body);
        const finalStatus = ok ? 'Sent' : `Send Failed: ${message}`;
        await updateLeadContent(leadId, subj, body, finalStatus);
        if (ok) await updateLeadStatus(leadId, finalStatus, nowString());
      } else {
        await updateLeadContent(leadId, subj, body, 'Waiting for Approval');
      }
    } catch (err) {
      console.error(`Error drafting for ${cName}:`, err.message);
      if (leadId) {
        try {
          await updateLeadStatus(leadId, `Draft Failed: ${err.message}`);
        } catch (_) {}
      }
    }

    batchJobStatus.completed += 1;
    await persistBatchStatus();
  }

  batchJobStatus.is_processing = false;
  batchJobStatus.current_company = '';
  await persistBatchStatus();
}

async function kickOffBatch(records, autoSend) {
  if (isServerlessEnv) {
    // Serverless freezes the process after the response, so complete the work
    // before returning. Each lead is persisted as it finishes.
    await runBatchDraftingTask(records, autoSend);
  } else {
    setImmediate(() => {
      runBatchDraftingTask(records, autoSend).catch(console.error);
    });
  }
}

app.post('/api/upload_file', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ detail: 'No file uploaded or file is empty' });
  }

  const rawRows = loadDataFile(req.file.buffer);
  if (!rawRows || rawRows.length === 0) {
    return res.status(400).json({ detail: 'Uploaded file is empty' });
  }

  const autoSend = req.body.auto_send === 'true' || req.body.auto_send === true;
  const cols = identifyColumns(rawRows);

  const itemsToProcess = [];
  let invalidCount = 0;

  for (const r of rawRows) {
    const cName = String(r[cols.company || 'Company Name'] || '').trim();
    const eMail = String(r[cols.email || 'Email'] || '').trim();
    const pName = String(r[cols.contact || 'Contact Person'] || '').trim();
    const dVal = String(r[cols.demand || 'Demand'] || '').trim();

    if (!cName && !eMail) {
      invalidCount++;
      continue;
    }
    if (!isValidEmail(eMail)) {
      invalidCount++;
      continue;
    }

    const initialStatus = autoSend ? 'Direct Sending…' : 'Queued for Drafting';
    const dbId = await insertLead({
      company_name: cName,
      contact_person: pName,
      email: eMail,
      demand: dVal,
      status: initialStatus,
    });

    if (!dbId) {
      invalidCount++;
      continue;
    }

    itemsToProcess.push({
      id: dbId,
      company_name: cName,
      contact_person: pName,
      email: eMail,
      demand: dVal,
    });
  }

  await kickOffBatch(itemsToProcess, autoSend);

  const totalDetected = rawRows.length;
  const validCount = itemsToProcess.length;

  const modeLabel = autoSend
    ? 'Direct sending without approval'
    : 'Drafting into the approval queue';

  return res.json({
    success: true,
    message: `Successfully ingested ${validCount} leads [${modeLabel}].`,
    count: validCount,
    total_detected: totalDetected,
    valid_leads: validCount,
    invalid_leads: invalidCount,
    auto_send: autoSend,
    first_id: validCount ? itemsToProcess[0].id : 0,
  });
});

app.post('/api/submit_manual', requireAuth, upload.none(), async (req, res) => {
  const body = req.body || {};
  const companyName = String(body.company_name || '').trim();
  const email = String(body.email || '').trim();
  const demand = String(body.demand || '').trim();
  const autoSend = body.direct_send === true || body.direct_send === 'true' || body.auto_send === true || body.auto_send === 'true';

  if (!companyName || !email) {
    return res.status(400).json({ detail: 'Company Name and Email are required.' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ detail: 'Please provide a valid email address.' });
  }

  const initialStatus = autoSend ? 'Direct Sending…' : 'Queued for Drafting';
  const newId = await insertLead({
    company_name: companyName,
    contact_person: '',
    email,
    demand,
    status: initialStatus,
  });

  if (!newId) {
    return res.status(500).json({ detail: 'Could not save the lead to the database.' });
  }

  await kickOffBatch(
    [
      {
        id: newId,
        company_name: companyName,
        contact_person: '',
        email,
        demand,
      },
    ],
    autoSend
  );

  const modeMsg = autoSend
    ? 'Direct sending in background (no approval needed).'
    : 'Queued for drafting and approval.';

  return res.json({
    success: true,
    message: `Lead added: ${modeMsg}`,
    lead_id: newId,
    auto_send: autoSend,
  });
});

app.post('/api/queue/approve_all', requireAuth, async (req, res) => {
  const pending = await getQueueLeads();
  if (pending.length === 0) {
    return res.json({ success: true, sent_count: 0, failed_count: 0, remaining: 0, message: 'Queue is empty.' });
  }

  let sentCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let firstError = '';

  for (const lead of pending) {
    const toEmail = String(lead.email || '').trim();
    if (!isValidEmail(toEmail)) {
      failedCount++;
      firstError = firstError || `Invalid email for lead ${lead.id}`;
      await updateLeadStatus(lead.id, 'Invalid Email');
      continue;
    }
    if (!String(lead.body || '').trim()) {
      // Drafting has not produced content yet; leave it queued.
      skippedCount++;
      continue;
    }

    const { ok, message } = await dispatchEmail(toEmail, lead.subject, lead.body);
    if (ok) {
      sentCount++;
      await updateLeadStatus(lead.id, 'Sent', nowString());
    } else {
      failedCount++;
      firstError = firstError || message;
      await updateLeadStatus(lead.id, `Send Failed: ${message}`);
    }
  }

  const remaining = (await getQueueLeads()).length;
  const success = sentCount > 0 || failedCount === 0;

  return res.status(success ? 200 : 502).json({
    success,
    sent_count: sentCount,
    failed_count: failedCount,
    skipped_count: skippedCount,
    remaining,
    message: `Dispatched ${sentCount} email(s). ${failedCount} failed, ${skippedCount} still drafting, ${remaining} left in queue.`,
    detail: success ? undefined : firstError || 'All sends failed.',
  });
});

app.post('/api/approve_send', requireAuth, upload.none(), async (req, res) => {
  const queueId = String(req.body.queue_id || '');
  const bodyLeadId = String(req.body.lead_id || '').trim();
  const subject = req.body.subject;
  const body = req.body.body;

  let lead = null;
  if (queueId.startsWith('lead_')) {
    lead = await getLeadById(queueId.slice(5));
  }
  if (!lead && bodyLeadId) {
    lead = await getLeadById(bodyLeadId);
  }
  if (!lead && queueId) {
    const digits = queueId.match(/\d+/);
    if (digits) lead = await getLeadById(digits[0]);
  }

  if (!lead) {
    return res.status(404).json({ detail: 'Lead not found. It may have been removed.' });
  }

  const targetEmail = String(lead.email || '').trim();
  if (!isValidEmail(targetEmail)) {
    return res.status(400).json({ detail: 'Invalid recipient email address for this lead' });
  }

  const finalSubject = String(subject || lead.subject || '');
  const finalBody = String(body || lead.body || '');

  const { ok, message } = await dispatchEmail(targetEmail, finalSubject, finalBody);
  if (!ok) {
    const status = /AUTH_REQUIRED|AUTH_REQUIRED/i.test(message) ? 401 : 500;
    return res.status(status).json({ detail: message });
  }

  await updateLeadContent(lead.id, finalSubject, finalBody, 'Sent');
  await updateLeadStatus(lead.id, 'Sent', nowString());

  return res.json({
    success: true,
    message: `Approved & sent to ${targetEmail}!`,
    remaining_in_queue: (await getQueueLeads()).length,
  });
});

const handleUpdateDraft = async (req, res) => {
  const queueId = String(req.params.queue_id || req.body.queue_id || '');
  const subject = req.body.subject;
  const body = req.body.body;

  const digits = queueId.match(/\d+/);
  if (!digits) {
    return res.status(404).json({ detail: 'Draft not found in queue' });
  }
  const lead = await getLeadById(digits[0]);
  if (!lead) {
    return res.status(404).json({ detail: 'Draft not found in queue' });
  }

  const nextSubject = subject !== undefined ? String(subject) : lead.subject;
  const nextBody = body !== undefined ? String(body) : lead.body;
  await updateLeadContent(lead.id, nextSubject, nextBody);

  return res.json({ success: true, message: 'Draft updated' });
};
app.post('/api/update_draft', requireAuth, upload.none(), handleUpdateDraft);
app.post('/api/update_draft/:queue_id', requireAuth, upload.none(), handleUpdateDraft);

app.post('/api/approve/:queue_id', requireAuth, async (req, res) => {
  const { queue_id } = req.params;
  const digits = String(queue_id).match(/\d+/);
  if (!digits) {
    return res.status(404).json({ detail: 'Draft not found in queue' });
  }
  const lead = await getLeadById(digits[0]);
  if (!lead) {
    return res.status(404).json({ detail: 'Draft not found in queue' });
  }

  const toEmail = String(lead.email || '').trim();
  if (!isValidEmail(toEmail)) {
    return res.status(400).json({ detail: 'Invalid recipient email address for this lead' });
  }

  const { ok, message } = await dispatchEmail(toEmail, lead.subject, lead.body);
  if (!ok) {
    const status = /AUTH_REQUIRED/i.test(message) ? 401 : 500;
    return res.status(status).json({ detail: message });
  }

  await updateLeadContent(lead.id, lead.subject, lead.body, 'Sent');
  await updateLeadStatus(lead.id, 'Sent', nowString());
  return res.json({ success: true, message: `Approved & sent to ${toEmail}!` });
});

const handleDiscardDraft = async (req, res) => {
  const { queue_id } = req.params;
  const digits = String(queue_id || '').match(/\d+/);
  if (!digits) {
    return res.status(404).json({ success: false, message: 'Draft not found' });
  }
  const lead = await getLeadById(digits[0]);
  if (!lead) {
    return res.status(404).json({ success: false, message: 'Draft not found' });
  }
  await updateLeadStatus(lead.id, 'Discarded');
  return res.json({ success: true, message: 'Draft discarded' });
};
app.delete('/api/discard_draft/:queue_id', requireAuth, handleDiscardDraft);
app.delete('/api/queue/:queue_id', requireAuth, handleDiscardDraft);

app.delete('/api/leads/:id', requireAuth, async (req, res) => {
  const lead = await getLeadById(req.params.id);
  if (!lead) return res.status(404).json({ detail: 'Lead not found' });
  await deleteLead(lead.id);
  return res.json({ success: true, message: 'Lead deleted' });
});

// ──────────────────────────────────────────────
// Inbox Reader & AI Smart Reply
// ──────────────────────────────────────────────

app.get('/api/inbox/recent', requireAuth, async (req, res) => {
  try {
    const emails = await fetchRecentInboxEmails(10);
    return res.json({ success: true, emails, count: emails.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message, emails: [] });
  }
});

app.post('/api/inbox/generate_reply', requireAuth, upload.none(), async (req, res) => {
  const agent = getAgent();
  const profile = getCompanyProfile();
  const { from_email, subject, body, message_id } = req.body || {};

  const incomingData = {
    from: from_email || 'Customer',
    subject: subject || 'Inquiry',
    body: body || '',
    message_id: message_id || '',
  };

  const replyOut = await agent.generateReplyEmail(incomingData, profile);
  return res.json({
    success: true,
    reply_subject: replyOut.reply_subject || `Re: ${subject}`,
    reply_body: replyOut.reply_body || '',
    summary: replyOut.summary_of_inquiry || '',
    to_email: from_email,
    in_reply_to: message_id || '',
  });
});

app.post('/api/inbox/send_reply', requireAuth, upload.none(), async (req, res) => {
  const { to_email, subject, body, in_reply_to, thread_id, references } = req.body || {};
  if (!isValidEmail(to_email)) {
    return res.status(400).json({ detail: 'A valid recipient email is required' });
  }

  const sendRes = await dispatchEmail(to_email, subject, body, {
    inReplyTo: in_reply_to || null,
    threadId: thread_id || null,
    references: references || null,
  });
  if (sendRes.ok) {
    return res.json({ success: true, message: sendRes.message });
  }
  const status = /AUTH_REQUIRED/i.test(sendRes.message) ? 401 : 500;
  return res.status(status).json({ detail: sendRes.message });
});

app.get('/api/profile', (req, res) => {
  return res.json(getCompanyProfile());
});

// Initialize DB & Start Server
if (require.main === module) {
  initDb()
    .then(() => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`\n🚀 SAPCON Node.js Server listening on http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Fatal initialization error:', err);
    });
}

module.exports = { app, initDb };
