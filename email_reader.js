const { google } = require('googleapis');
const { getCredentials } = require('./oauth_handler');

function decodeBase64(str) {
  if (!str) return '';
  const clean = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(clean, 'base64').toString('utf-8');
}

function extractPayloadBody(payload) {
  let plainText = '';
  let htmlContent = '';

  function walk(part) {
    if (!part) return;
    const mimeType = (part.mimeType || '').toLowerCase();
    const data = part.body && part.body.data;
    if (data) {
      const decoded = decodeBase64(data);
      if (mimeType === 'text/plain' && !plainText) {
        plainText = decoded;
      } else if (mimeType === 'text/html' && !htmlContent) {
        htmlContent = decoded;
      }
    }
    if (part.parts && Array.isArray(part.parts)) {
      for (const p of part.parts) {
        walk(p);
      }
    }
  }

  walk(payload);

  if (!plainText && htmlContent) {
    plainText = htmlContent
      .replace(/<(?:script|style|head)[^>]*>[\s\S]*?<\/(?:script|style|head)>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  return { plainText: plainText.trim(), htmlContent: htmlContent.trim() };
}

/**
 * Basic allow-list sanitizer for remote email HTML. Removes active content
 * (scripts, frames, forms, event handlers, javascript: URLs) so the frontend
 * can render it inside a sandboxed iframe without handing over the origin.
 */
function sanitizeEmailHtml(html) {
  if (!html) return '';
  let out = String(html);
  // Drop entire dangerous elements, including their contents.
  out = out.replace(/<(script|style|iframe|object|embed|form|noscript|link|meta|base)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  // Drop self-closing / unclosed dangerous tags.
  out = out.replace(/<\/?(script|style|iframe|object|embed|form|noscript|link|meta|base)\b[^>]*>/gi, '');
  // Remove inline event handlers (onclick=, onerror=, ...).
  out = out.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Remove javascript:/vbscript:/data:text/html URLs in attributes.
  out = out.replace(/(href|src|action)\s*=\s*("|')?\s*(?:javascript|vbscript|data:text\/html)[^"'>\s]*/gi, '$1="#"');
  // Remove srcdoc on frames just in case.
  out = out.replace(/\s+srcdoc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  return out;
}

function parseFromHeader(fromHeader) {
  const raw = String(fromHeader || '').trim();
  const match = raw.match(/^(?:"?([^"<]*?)"?\s*)?<([^>]+)>/);
  if (match) {
    return { name: (match[1] || '').trim(), email: (match[2] || '').trim() };
  }
  if (raw.includes('@')) return { name: '', email: raw.replace(/[<>]/g, '').trim() };
  return { name: raw, email: '' };
}

async function fetchRecentInboxEmails(limit = 10) {
  const auth = await getCredentials();
  if (!auth) {
    return [];
  }

  try {
    const gmail = google.gmail({ version: 'v1', auth });
    const listRes = await gmail.users.messages.list({
      userId: 'me',
      maxResults: Math.min(Math.max(Number(limit) || 10, 1), 50),
      q: 'category:primary OR label:INBOX',
    });

    const messages = listRes.data.messages || [];
    const results = [];

    for (const item of messages) {
      try {
        const msgRes = await gmail.users.messages.get({
          userId: 'me',
          id: item.id,
          format: 'full',
        });

        const headers = msgRes.data.payload?.headers || [];
        let from = '';
        let to = '';
        let cc = '';
        let subject = '';
        let date = '';
        let messageId = '';
        let inReplyTo = '';
        let references = '';

        for (const h of headers) {
          const name = h.name.toLowerCase();
          if (name === 'from') from = h.value;
          else if (name === 'to') to = h.value;
          else if (name === 'cc') cc = h.value;
          else if (name === 'subject') subject = h.value;
          else if (name === 'date') date = h.value;
          else if (name === 'message-id') messageId = h.value;
          else if (name === 'in-reply-to') inReplyTo = h.value;
          else if (name === 'references') references = h.value;
        }

        const { plainText, htmlContent } = extractPayloadBody(msgRes.data.payload);
        const parsedFrom = parseFromHeader(from);
        const snippet = msgRes.data.snippet || '';
        const preview = (plainText || snippet || '').replace(/\s+/g, ' ').trim().slice(0, 240);

        results.push({
          id: item.id,
          threadId: item.threadId,
          thread_id: item.threadId,
          message_id: messageId,
          in_reply_to: inReplyTo || messageId,
          references: references || [inReplyTo, messageId].filter(Boolean).join(' '),
          from,
          from_name: parsedFrom.name,
          from_email: parsedFrom.email,
          to,
          cc,
          subject: subject || '(No Subject)',
          date,
          snippet,
          preview,
          body: plainText || snippet || '',
          html: sanitizeEmailHtml(htmlContent),
        });
      } catch (err) {
        console.warn(`Error fetching email detail for ${item.id}:`, err.message);
      }
    }

    return results;
  } catch (err) {
    console.error('fetchRecentInboxEmails error:', err.message);
    return [];
  }
}

module.exports = {
  fetchRecentInboxEmails,
  sanitizeEmailHtml,
  parseFromHeader,
};
