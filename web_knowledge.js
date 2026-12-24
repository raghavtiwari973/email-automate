const { getSetting, setSetting } = require('./db_auth');

/**
 * Website knowledge base for grounding AI-written emails.
 *
 * Scrapes the configured websites (sapconinstruments.com by default), stores
 * the extracted text in SQLite (app_settings key "web_knowledge") and injects
 * a trimmed context into AI prompts. This is retrieval-style grounding - the
 * model is not retrained, it gets the real site content with each request.
 */

const SETTING_KEY = 'web_knowledge';
const DEFAULT_URLS = ['https://www.sapconinstruments.com/', 'https://sapconinstruments.vercel.app/'];
const MAX_PAGES_PER_SITE = 10;
const MAX_TEXT_PER_PAGE = 5000;
const FETCH_TIMEOUT_MS = 15000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

let _cache = null;

function decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function extractText(html) {
  const withoutNoise = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const text = withoutNoise
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(text)
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

function extractLinks(html, baseUrl) {
  const links = [];
  const re = /<a\b[^>]*href=["']([^"'#]+)["']/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    try {
      const url = new URL(m[1], baseUrl);
      url.hash = '';
      links.push(url.toString());
    } catch (_) {}
  }
  return links;
}

function isAssetUrl(url) {
  return /\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|rar|mp4|mp3|css|js|xml|json|woff2?|ttf)(\?|$)/i.test(url);
}

async function fetchPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (!/text\/html|application\/xhtml/i.test(type)) return null;
    return await res.text();
  } catch (err) {
    console.warn(`Knowledge fetch failed for ${url}:`, err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function scrapeSite(startUrl) {
  const pages = [];
  const seen = new Set();
  const queue = [startUrl];
  let origin;
  try {
    origin = new URL(startUrl).origin;
  } catch (_) {
    return pages;
  }

  while (queue.length && pages.length < MAX_PAGES_PER_SITE) {
    const url = queue.shift();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (isAssetUrl(url)) continue;
    try {
      if (new URL(url).origin !== origin) continue;
    } catch (_) {
      continue;
    }

    const html = await fetchPage(url);
    if (!html) continue;

    const text = extractText(html).slice(0, MAX_TEXT_PER_PAGE);
    if (text) pages.push({ url, title: extractTitle(html), text });

    for (const link of extractLinks(html, url)) {
      if (!seen.has(link) && queue.length + pages.length < MAX_PAGES_PER_SITE * 3) queue.push(link);
    }
  }

  return pages;
}

async function loadKnowledge() {
  try {
    const stored = await getSetting(SETTING_KEY);
    _cache = stored ? (typeof stored === 'string' ? JSON.parse(stored) : stored) : null;
  } catch (err) {
    console.warn('loadKnowledge failed:', err.message);
    _cache = null;
  }
  return _cache;
}

function getKnowledgeUrls() {
  if (_cache && Array.isArray(_cache.urls) && _cache.urls.length) return _cache.urls;
  return DEFAULT_URLS.slice();
}

function getKnowledgeStatus() {
  const pages = (_cache && _cache.pages) || [];
  return {
    configured: pages.length > 0,
    updatedAt: (_cache && _cache.updatedAt) || null,
    urls: getKnowledgeUrls(),
    pageCount: pages.length,
    charCount: pages.reduce((sum, p) => sum + String(p.text || '').length, 0),
  };
}

/** Trimmed site text for AI prompts (sync - uses the loaded cache). */
function getKnowledgeContext(maxChars = 5000) {
  const pages = (_cache && _cache.pages) || [];
  if (!pages.length) return '';

  const parts = [];
  let used = 0;
  for (const page of pages) {
    const chunk = `# ${page.title || page.url}\n(${page.url})\n${String(page.text || '').trim()}\n`;
    if (used + chunk.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining > 300) parts.push(chunk.slice(0, remaining));
      break;
    }
    parts.push(chunk);
    used += chunk.length;
  }
  return parts.join('\n').trim();
}

async function refreshKnowledge(urls = null) {
  const list = (Array.isArray(urls) && urls.length ? urls : getKnowledgeUrls())
    .map((u) => String(u || '').trim())
    .filter((u) => /^https?:\/\//i.test(u));

  if (!list.length) {
    return { success: false, message: 'Provide at least one http(s) website URL.' };
  }

  const pages = [];
  for (const url of list) {
    const sitePages = await scrapeSite(url);
    pages.push(...sitePages);
  }

  if (!pages.length) {
    return { success: false, message: 'Could not read any pages from the given websites. Check the URLs/network.' };
  }

  const record = { updatedAt: new Date().toISOString(), urls: list, pages };
  const ok = await setSetting(SETTING_KEY, record);
  if (!ok) return { success: false, message: 'Could not save the scraped knowledge to the database.' };

  _cache = record;
  return { success: true, message: `Knowledge updated from ${pages.length} pages.`, status: getKnowledgeStatus() };
}

module.exports = {
  DEFAULT_URLS,
  loadKnowledge,
  getKnowledgeUrls,
  getKnowledgeStatus,
  getKnowledgeContext,
  refreshKnowledge,
  extractText,
};
