const { getSetting, setSetting } = require('./db_auth');

const SIGNATURE_SETTING_KEY = 'email_signature';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'");
}

/**
 * Convert HTML-ish reply bodies (e.g. "Hi,<br><br>Thanks...") into clean,
 * human-editable plain text with normal newlines.
 */
function htmlToEditableText(input) {
  const raw = String(input ?? '');
  if (!raw) return '';

  // If there are no HTML tags at all, just normalize line endings.
  if (!/<[a-z/!][^>]*>/i.test(raw)) {
    return decodeHtmlEntities(raw).replace(/\r\n/g, '\n').trim();
  }

  let text = raw
    .replace(/\r\n/g, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n\n')
    .replace(/<(li)[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');

  text = decodeHtmlEntities(text);
  // Collapse 3+ consecutive newlines down to 2, and trim trailing spaces per line.
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

/**
 * Build a sensible default signature string from the Sender Profile.
 */
function buildDefaultSignatureText(profile = {}) {
  const lines = ['Best Regards,'];
  if (profile.sender_name) lines.push(String(profile.sender_name).trim());
  if (profile.sender_designation) lines.push(String(profile.sender_designation).trim());
  lines.push(String(profile.company_name || 'SAPCON Instruments Pvt. Ltd.').trim());
  if (profile.sender_phone) lines.push(`P: ${String(profile.sender_phone).trim()}`);
  const web = String(profile.sender_website || profile.website || 'sapconinstruments.com')
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (web) lines.push(`W: ${web}`);
  if (profile.sender_email) lines.push(`E: ${String(profile.sender_email).trim()}`);
  return lines.join('\n');
}

async function getSignatureSettings(profile = {}) {
  let stored = null;
  try {
    const raw = await getSetting(SIGNATURE_SETTING_KEY);
    if (raw) {
      stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
    }
  } catch (_) {}

  const defaultText = buildDefaultSignatureText(profile);
  const enabled = stored && stored.enabled !== undefined ? Boolean(stored.enabled) : true;
  const text =
    stored && typeof stored.text === 'string' && stored.text.trim()
      ? stored.text
      : defaultText;

  return {
    enabled,
    text,
    defaultText,
    isCustom: Boolean(stored && typeof stored.text === 'string' && stored.text.trim()),
  };
}

async function saveSignatureSettings(input = {}) {
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const text = String(input.text ?? '').replace(/\r\n/g, '\n').trim();
  const record = { enabled, text };
  const ok = await setSetting(SIGNATURE_SETTING_KEY, record);
  if (!ok) {
    return { success: false, message: 'Could not save signature settings.' };
  }
  return { success: true, message: 'Email signature saved.', signature: record };
}

/**
 * Linkify URLs and email addresses in already-escaped HTML text.
 */
function linkifyEscapedText(escapedText) {
  return escapedText
    .replace(
      /\b(https?:\/\/[^\s<]+)/gi,
      '<a href="$1" target="_blank" style="color:#0f2c59; text-decoration:underline;">$1</a>'
    )
    .replace(
      /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/gi,
      '<a href="mailto:$1" style="color:#0f2c59; text-decoration:none;">$1</a>'
    )
    .replace(
      /\b((?:www\.)?sapconinstruments\.com[^\s<]*)\b/gi,
      (match, p1, offset, full) => {
        // Avoid double-linking if already inside an href or anchor tag.
        const before = full.slice(Math.max(0, offset - 12), offset);
        if (/href=["']|https?:\/\/|mailto:|@/i.test(before)) return match;
        return `<a href="https://${p1}" target="_blank" style="color:#0f2c59; text-decoration:underline;">${p1}</a>`;
      }
    );
}

/**
 * Render the signature text into a clean, professional HTML signature block.
 */
function renderSignatureHtml(signatureText) {
  const clean = String(signatureText ?? '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '';

  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';

  const renderedLines = lines.map((line, idx) => {
    const escaped = linkifyEscapedText(escapeHtml(line));
    // First line if it looks like a closing ("Best Regards,", "Thanks & Regards,", "Warm Regards,")
    if (idx === 0 && /^(best|warm|kind|thanks|regards|sincerely)/i.test(line)) {
      return `<div style="color:#334155; font-size:14px; margin-bottom:10px;">${escaped}</div>`;
    }
    // Name line (bold navy)
    if (idx === 1 || (idx === 0 && !/^(best|warm|kind|thanks|regards|sincerely)/i.test(line))) {
      return `<div style="color:#0f2c59; font-size:15px; font-weight:700; line-height:1.4;">${escaped}</div>`;
    }
    // Company name line
    if (/sapcon|pvt\.?\s*ltd|instruments/i.test(line)) {
      return `<div style="color:#1e293b; font-size:13.5px; font-weight:600; margin-top:2px; line-height:1.4;">${escaped}</div>`;
    }
    return `<div style="color:#475569; font-size:13px; line-height:1.45;">${escaped}</div>`;
  });

  return `
    <div style="margin-top:24px; padding-top:16px; border-top:1px solid #e2e8f0;">
      <div style="border-left:3px solid #0f2c59; padding-left:14px;">
        ${renderedLines.join('\n        ')}
      </div>
    </div>`;
}

/**
 * Format a reply body (plain text or legacy HTML) + signature settings into
 * a clean, client-friendly HTML email.
 */
function formatReplyEmailHtml(bodyInput, signatureSettings = null) {
  const plainBody = htmlToEditableText(bodyInput);
  const paragraphs = plainBody
    ? plainBody.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
    : [];

  const bodyHtml = paragraphs
    .map((p) => {
      const lines = p
        .split('\n')
        .map((line) => linkifyEscapedText(escapeHtml(line)))
        .join('<br>');
      return `<p style="margin:0 0 14px 0; color:#1e293b; font-size:14.5px; line-height:1.65;">${lines}</p>`;
    })
    .join('\n      ');

  let signatureHtml = '';
  if (signatureSettings && signatureSettings.enabled && signatureSettings.text) {
    // Avoid duplicating if the body already ends with the exact signature text.
    const sigNorm = signatureSettings.text.trim().toLowerCase();
    const bodyNorm = plainBody.trim().toLowerCase();
    if (!bodyNorm.endsWith(sigNorm)) {
      signatureHtml = renderSignatureHtml(signatureSettings.text);
    }
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0; padding:0; background-color:#f8fafc; font-family:'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color:#1e293b;">
  <div style="max-width:640px; margin:20px auto; background-color:#ffffff; border:1px solid #e2e8f0; border-radius:8px; padding:28px 32px;">
    <div style="font-size:14.5px; line-height:1.65; color:#1e293b;">
      ${bodyHtml}
    </div>
    ${signatureHtml}
  </div>
</body>
</html>`;
}

module.exports = {
  htmlToEditableText,
  buildDefaultSignatureText,
  getSignatureSettings,
  saveSignatureSettings,
  renderSignatureHtml,
  formatReplyEmailHtml,
};
