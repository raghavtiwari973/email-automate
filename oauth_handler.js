const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const nodemailer = require('nodemailer');
const { getSetting, setSetting, deleteSetting } = require('./db_auth');

const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
const ROOT = __dirname;
const TOKEN_PATH = isServerless ? path.join('/tmp', 'google_token.json') : path.join(ROOT, 'google_token.json');
const CLIENT_SECRET_PATH = path.join(ROOT, 'google_credentials.json');

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
  'openid',
];

const REDIRECT_URI = 'http://localhost:8000/auth/callback';

let _oauth2Client = null;
let _googleSenderEmail = null;
let _yahooSenderEmail = null;

function loadClientConfig() {
  const redirectUri = process.env.REDIRECT_URI || process.env.GOOGLE_REDIRECT_URI || null;

  if (fs.existsSync(CLIENT_SECRET_PATH)) {
    const raw = fs.readFileSync(CLIENT_SECRET_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const cfg = parsed.web || parsed.installed;
    if (cfg) {
      return {
        clientId: cfg.client_id,
        clientSecret: cfg.client_secret,
        redirectUri: redirectUri || (cfg.redirect_uris && cfg.redirect_uris[0]) || REDIRECT_URI,
      };
    }
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      'Google OAuth credentials not found. Place google_credentials.json in the project root.'
    );
  }
  return {
    clientId,
    clientSecret,
    redirectUri: redirectUri || REDIRECT_URI,
  };
}

function getOAuth2Client(customRedirectUri) {
  const { clientId, clientSecret, redirectUri } = loadClientConfig();
  const effectiveUri = customRedirectUri || redirectUri;
  return new google.auth.OAuth2(clientId, clientSecret, effectiveUri);
}

async function getCredentials() {
  let tokens = null;
  if (fs.existsSync(TOKEN_PATH)) {
    try {
      const raw = fs.readFileSync(TOKEN_PATH, 'utf-8');
      tokens = JSON.parse(raw);
    } catch (_) {}
  }
  if (!tokens) {
    try {
      const dbTokens = await getSetting('google_token');
      if (dbTokens) tokens = typeof dbTokens === 'string' ? JSON.parse(dbTokens) : dbTokens;
    } catch (_) {}
  }
  if (!tokens || (!tokens.access_token && !tokens.refresh_token)) return null;

  try {
    const client = getOAuth2Client();
    client.setCredentials(tokens);
    return client;
  } catch (err) {
    return null;
  }
}

async function saveToken(tokens) {
  _googleSenderEmail = null;
  try {
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2), 'utf-8');
  } catch (_) {}
  try {
    await setSetting('google_token', tokens);
  } catch (_) {}
}

async function isAuthenticated() {
  return (await getCredentials()) !== null;
}

async function getLoggedInEmail() {
  if (_googleSenderEmail) return _googleSenderEmail;
  const auth = await getCredentials();
  if (!auth) return null;
  try {
    const oauth2 = google.oauth2({ version: 'v2', auth });
    const res = await oauth2.userinfo.get();
    _googleSenderEmail = res.data.email || null;
    return _googleSenderEmail;
  } catch (err) {
    // Expected when token is expired or unauthorized; return null cleanly
    return null;
  }
}

async function logout() {
  if (fs.existsSync(TOKEN_PATH)) {
    try {
      fs.unlinkSync(TOKEN_PATH);
    } catch (_) {}
  }
  try {
    await deleteSetting('google_token');
  } catch (_) {}
  _googleSenderEmail = null;
  if (_oauth2Client) {
    _oauth2Client.setCredentials({});
  }
}

function getAuthorizationUrl(customRedirectUri, state = null) {
  const client = getOAuth2Client(customRedirectUri);
  const options = {
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  };
  if (state) options.state = state;
  return client.generateAuthUrl(options);
}

async function exchangeCodeForToken(code, customRedirectUri) {
  const client = getOAuth2Client(customRedirectUri);
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  await saveToken(tokens);
  return tokens;
}

/**
 * Strip HTML to a readable plain-text alternative.
 */
function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textToHtml(text) {
  return `<html><body><p>${String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')}</p></body></html>`;
}

/**
 * Build a base64url-encoded RFC 2822 message using nodemailer's composer.
 * This handles charset, transfer-encoding, subject folding and CID attachments correctly.
 */
async function buildRawEmail({ to, subject, body, fromName, fromEmail, inReplyTo, references }) {
  const htmlLike = /<(?:html|body|div|p|table|br|strong|span)\b/i.test(body || '');
  let html = htmlLike ? String(body) : textToHtml(body);
  let text = htmlLike ? htmlToPlainText(body) : String(body || '');

  const attachments = [];
  const addCidImage = (filename, cid) => {
    const filePath = path.join(ROOT, 'images', filename);
    if (fs.existsSync(filePath)) {
      attachments.push({ filename, path: filePath, cid });
    }
  };

  if (html.includes('images/image1.png') || html.includes('cid:image1')) {
    html = html.replace(/(?:src=["'](?:\.\/)?\/?images\/image1\.png["'])/g, `src="cid:image1"`);
    addCidImage('image1.png', 'image1');
  }
  if (html.includes('images/image2.png') || html.includes('cid:image2')) {
    html = html.replace(/(?:src=["'](?:\.\/)?\/?images\/image2\.png["'])/g, `src="cid:image2"`);
    addCidImage('image2.png', 'image2');
  }

  const mail = {
    from: fromName ? `"${fromName}" <${fromEmail}>` : fromEmail,
    to,
    subject: subject || '(no subject)',
    text,
    html,
    attachments,
  };
  if (inReplyTo) {
    mail.inReplyTo = inReplyTo;
    mail.references = references || inReplyTo;
  }

  const transporter = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  const info = await transporter.sendMail(mail);
  return info.message.toString('base64url');
}

async function sendEmailGmail({ toEmail, subject, body, fromName = 'SAPCON Instruments', fromEmail = null, inReplyTo = null, references = null, threadId = null }) {
  const auth = await getCredentials();
  if (!auth) {
    return { success: false, message: 'GOOGLE_AUTH_REQUIRED: Please sign in with Google in the top bar before sending.' };
  }

  try {
    const gmail = google.gmail({ version: 'v1', auth });
    const senderEmail = fromEmail || (await getLoggedInEmail());
    if (!senderEmail || senderEmail === 'me') {
      return { success: false, message: 'Could not resolve the connected Google sender address. Please reconnect your Google account.' };
    }

    const raw = await buildRawEmail({
      to: toEmail,
      subject,
      body,
      fromName,
      fromEmail: senderEmail,
      inReplyTo,
      references,
    });

    const res = await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw,
        threadId: threadId || undefined,
      },
    });

    const msgId = res.data.id;
    let message = `Email sent successfully! (Message ID: ${msgId})`;
    return { success: true, message, messageId: msgId, threadId: res.data.threadId || null };
  } catch (err) {
    console.error('sendEmailGmail error:', err.message);
    return { success: false, message: 'Gmail API error: ' + (err.response?.data?.error?.message || err.message) };
  }
}

// ──────────────────────────────────────────────
// Yahoo OAuth 2.0 Helpers
// ──────────────────────────────────────────────
const YAHOO_TOKEN_PATH = isServerless ? path.join('/tmp', 'yahoo_token.json') : path.join(ROOT, 'yahoo_token.json');
const YAHOO_AUTH_URL = 'https://api.login.yahoo.com/oauth2/request_auth';
const YAHOO_TOKEN_URL = 'https://api.login.yahoo.com/oauth2/get_token';
const YAHOO_USERINFO_URL = 'https://api.login.yahoo.com/openid/v1/userinfo';

function getYahooClientConfig() {
  const clientId = process.env.YAHOO_CLIENT_ID || 'dj0yJmk9TEZpemZQU1RCb2MxJmQ9WVdrOU9FMXhlWFpMVTA0bWNHbzlNQT09JnM9Y29uc3VtZXJzZWNyZXQmc3Y9MCZ4PTZh';
  const clientSecret = process.env.YAHOO_CLIENT_SECRET;
  if (!clientSecret) {
    throw new Error('YAHOO_CLIENT_SECRET not set in environment');
  }
  const redirectUri = process.env.YAHOO_REDIRECT_URI || 'http://localhost:8000/auth/yahoo/callback';
  return { clientId, clientSecret, redirectUri };
}

function getYahooAuthorizationUrl(customRedirectUri, state = null) {
  const { clientId, redirectUri } = getYahooClientConfig();
  if (!clientId) {
    throw new Error('YAHOO_CLIENT_ID is not configured in .env');
  }
  const effectiveUri = customRedirectUri || redirectUri;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: effectiveUri,
    response_type: 'code',
    scope: 'openid profile email mail-w mail-r',
  });
  if (state) params.set('state', state);
  return `${YAHOO_AUTH_URL}?${params.toString()}`;
}

async function exchangeYahooCodeForToken(code, customRedirectUri) {
  const { clientId, clientSecret, redirectUri } = getYahooClientConfig();
  const effectiveUri = customRedirectUri || redirectUri;

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    redirect_uri: effectiveUri,
    code,
  });

  const response = await fetch(YAHOO_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error_description || data.error || 'Failed to exchange Yahoo code');
  }

  if (data.expires_in) {
    data.expiry_date = Date.now() + data.expires_in * 1000;
  }

  _yahooSenderEmail = null;
  try {
    fs.writeFileSync(YAHOO_TOKEN_PATH, JSON.stringify(data, null, 2), 'utf-8');
  } catch (_) {}
  try {
    await setSetting('yahoo_token', data);
  } catch (_) {}
  return data;
}

async function getYahooTokenData() {
  if (fs.existsSync(YAHOO_TOKEN_PATH)) {
    try {
      const raw = fs.readFileSync(YAHOO_TOKEN_PATH, 'utf-8');
      return JSON.parse(raw);
    } catch (_) {}
  }
  try {
    const dbToken = await getSetting('yahoo_token');
    if (dbToken) return typeof dbToken === 'string' ? JSON.parse(dbToken) : dbToken;
  } catch (_) {}
  return null;
}

async function isYahooAuthenticated() {
  const data = await getYahooTokenData();
  return Boolean(data && data.access_token);
}

async function getYahooLoggedInEmail() {
  if (_yahooSenderEmail) return _yahooSenderEmail;
  const tokenData = await getYahooTokenData();
  if (!tokenData || !tokenData.access_token) return null;
  try {
    const resp = await fetch(YAHOO_USERINFO_URL, {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
      },
    });
    if (resp.ok) {
      const info = await resp.json();
      _yahooSenderEmail = info.email || info.preferred_username || null;
      return _yahooSenderEmail;
    }
  } catch (err) {
    console.warn('Failed to fetch Yahoo userinfo:', err.message);
  }
  return tokenData.email || tokenData.preferred_username || null;
}

async function refreshYahooToken(tokenData) {
  if (!tokenData || !tokenData.refresh_token) return tokenData;
  const { clientId, clientSecret, redirectUri } = getYahooClientConfig();
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    redirect_uri: redirectUri,
    refresh_token: tokenData.refresh_token,
  });

  try {
    const response = await fetch(YAHOO_TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const data = await response.json();
    if (response.ok && data.access_token) {
      if (data.expires_in) {
        data.expiry_date = Date.now() + data.expires_in * 1000;
      }
      if (!data.refresh_token && tokenData.refresh_token) {
        data.refresh_token = tokenData.refresh_token;
      }
      try {
        fs.writeFileSync(YAHOO_TOKEN_PATH, JSON.stringify(data, null, 2), 'utf-8');
      } catch (_) {}
      try {
        await setSetting('yahoo_token', data);
      } catch (_) {}
      return data;
    }
  } catch (err) {
    console.warn('refreshYahooToken failed:', err.message);
  }
  return tokenData;
}

async function sendEmailYahoo({ toEmail, subject, body, fromName = 'SAPCON Instruments', fromEmail = null }) {
  let tokenData = await getYahooTokenData();
  if (!tokenData || !tokenData.access_token) {
    return {
      success: false,
      message: 'YAHOO_AUTH_REQUIRED: Yahoo account is not connected. Please connect Yahoo in Sign In / Sign Up.',
    };
  }

  // Check if token expired and refresh if necessary
  if (tokenData.expiry_date && Date.now() >= tokenData.expiry_date - 60000) {
    tokenData = await refreshYahooToken(tokenData);
  }

  const senderEmail =
    fromEmail || tokenData.email || tokenData.preferred_username || (await getYahooLoggedInEmail());
  if (!senderEmail || senderEmail === 'me' || !senderEmail.includes('@')) {
    return {
      success: false,
      message: 'Could not resolve the connected Yahoo sender address. Please reconnect your Yahoo account.',
    };
  }

  // 1. First attempt: Dispatch via Yahoo SMTP with XOAUTH2
  try {
    const { clientId, clientSecret } = getYahooClientConfig();
    const transporter = nodemailer.createTransport({
      host: 'smtp.mail.yahoo.com',
      port: 465,
      secure: true,
      auth: {
        type: 'OAuth2',
        user: senderEmail,
        clientId: clientId,
        clientSecret: clientSecret,
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
      },
    });

    const isHtml = /<(?:html|body|div|p|table|br|strong|span)\b/i.test(body || '');
    const mailOptions = {
      from: `"${fromName}" <${senderEmail}>`,
      to: toEmail,
      subject: subject,
      [isHtml ? 'html' : 'text']: body,
    };

    const info = await transporter.sendMail(mailOptions);
    return {
      success: true,
      message: `Email sent via Yahoo XOAUTH2! (Message ID: ${info.messageId || 'OK'})`,
      messageId: info.messageId || null,
    };
  } catch (smtpErr) {
    console.warn('Yahoo XOAUTH2 SMTP attempt returned:', smtpErr.message);

    // 2. Second attempt: Yahoo Mail REST API endpoint
    try {
      const restResp = await fetch('https://mail.yahooapis.com/ws/v3/mailboxes/@.id==V1/messages', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          message: {
            to: [{ email: toEmail }],
            subject: subject,
            content: {
              type: /<(?:html|body|div|p|table)\b/i.test(body || '') ? 'text/html' : 'text/plain',
              data: body,
            },
          },
        }),
      });

      if (restResp.ok) {
        const restData = await restResp.json().catch(() => ({}));
        return {
          success: true,
          message: `Email sent via Yahoo Mail API! (ID: ${restData.id || 'OK'})`,
          messageId: restData.id || null,
        };
      }
    } catch (restErr) {
      console.warn('Yahoo REST API send failed:', restErr.message);
    }

    return {
      success: false,
      message: `Yahoo dispatch error: ${smtpErr.message}. If Yahoo rejected OAuth SMTP, please ensure "mail-w" permission is enabled in Yahoo Developer Console.`,
    };
  }
}

async function logoutYahoo() {
  if (fs.existsSync(YAHOO_TOKEN_PATH)) {
    try {
      fs.unlinkSync(YAHOO_TOKEN_PATH);
    } catch (_) {}
  }
  try {
    await deleteSetting('yahoo_token');
  } catch (_) {}
  _yahooSenderEmail = null;
}

module.exports = {
  getCredentials,
  isAuthenticated,
  getLoggedInEmail,
  logout,
  getAuthorizationUrl,
  exchangeCodeForToken,
  sendEmailGmail,
  // Yahoo exports
  getYahooTokenData,
  getYahooAuthorizationUrl,
  exchangeYahooCodeForToken,
  isYahooAuthenticated,
  getYahooLoggedInEmail,
  logoutYahoo,
  sendEmailYahoo,
};
