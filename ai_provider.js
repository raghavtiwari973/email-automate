const { getSetting, setSetting, deleteSetting } = require('./db_auth');

/**
 * Universal AI provider (OpenAI-compatible Chat Completions).
 *
 * Any provider that exposes an OpenAI-compatible API works:
 *   OpenAI      https://api.openai.com/v1
 *   OpenRouter  https://openrouter.ai/api/v1
 *   Groq        https://api.groq.com/openai/v1
 *   DeepSeek    https://api.deepseek.com/v1
 *   Mistral     https://api.mistral.ai/v1
 *   Together    https://api.together.xyz/v1
 *   Ollama      http://localhost:11434/v1        (no API key needed)
 *   LM Studio   http://localhost:1234/v1         (no API key needed)
 *
 * Settings come from the Settings UI (SQLite app_settings key "ai_config")
 * or environment variables; saved UI settings take precedence.
 *   AI_BASE_URL, AI_API_KEY, AI_MODEL  (OPENAI_* aliases also accepted)
 */

const SETTING_KEY = 'ai_config';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
let _dbConfig = null;

function isLocalUrl(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?/i.test(String(url || ''));
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(raw.apiKey || '').trim();
  let model = String(raw.model || '').trim();

  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) return null;
  if (!model && /api\.openai\.com/i.test(baseUrl)) model = 'gpt-4o-mini';
  if (!model) return null;
  if (!apiKey && !isLocalUrl(baseUrl)) return null;

  return { baseUrl, apiKey, model };
}

function getEnvConfig() {
  const baseUrl = String(
    process.env.AI_BASE_URL || process.env.OPENAI_BASE_URL || ''
  ).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  const model = String(process.env.AI_MODEL || process.env.OPENAI_MODEL || '').trim();
  if (!baseUrl && !apiKey && !model) return null;
  return normalizeConfig({
    baseUrl: baseUrl || (apiKey ? DEFAULT_BASE_URL : ''),
    apiKey,
    model,
  });
}

async function loadAiSettings() {
  try {
    const stored = await getSetting(SETTING_KEY);
    if (!stored) {
      _dbConfig = null;
      return;
    }
    _dbConfig = typeof stored === 'string' ? JSON.parse(stored) : stored;
  } catch (err) {
    console.warn('loadAiSettings failed:', err.message);
    _dbConfig = null;
  }
}

function getAiConfig() {
  return normalizeConfig(_dbConfig) || getEnvConfig();
}

function isAiConfigured() {
  return Boolean(getAiConfig());
}

function getPublicAiSettings() {
  const cfg = getAiConfig();
  const source = normalizeConfig(_dbConfig) ? 'settings' : cfg ? 'env' : null;
  return {
    configured: Boolean(cfg),
    source,
    baseUrl: cfg ? cfg.baseUrl : '',
    model: cfg ? cfg.model : '',
    hasApiKey: Boolean(cfg && cfg.apiKey),
  };
}

async function saveAiSettings(input = {}) {
  const baseUrl = String(input.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const model = String(input.model || '').trim();
  const keyInput = String(input.apiKey || '').trim();
  const existingKey = (_dbConfig && _dbConfig.apiKey) || '';
  const apiKey = keyInput || existingKey;

  if (!/^https?:\/\//i.test(baseUrl)) {
    return { success: false, message: 'Base URL must start with http:// or https:// (e.g. https://api.openai.com/v1).' };
  }
  if (!model) {
    return { success: false, message: 'Model is required (e.g. gpt-4o-mini, llama3, deepseek-chat).' };
  }
  if (!apiKey && !isLocalUrl(baseUrl)) {
    return { success: false, message: 'API key is required (optional only for a local server like Ollama).' };
  }

  const record = { baseUrl, apiKey, model };
  const ok = await setSetting(SETTING_KEY, record);
  if (!ok) return { success: false, message: 'Could not save AI settings to the database.' };

  _dbConfig = record;
  return { success: true, message: 'AI provider settings saved.', ai: getPublicAiSettings() };
}

async function clearAiSettings() {
  await deleteSetting(SETTING_KEY);
  _dbConfig = null;
  return { success: true, message: 'AI provider settings cleared.', ai: getPublicAiSettings() };
}

function friendlyAiError(status, detail, baseUrl) {
  if (status === 401 || status === 403) {
    return `AI API key rejected (HTTP ${status}). Check the API key in Settings. ${detail || ''}`.trim();
  }
  if (status === 404) {
    return `AI endpoint or model not found (HTTP 404). Check the Base URL (usually ends with /v1) and the model name. ${detail || ''}`.trim();
  }
  if (status === 429) {
    return `AI provider rate limit or quota reached (HTTP 429). Try again later or check your plan. ${detail || ''}`.trim();
  }
  return `AI request failed (HTTP ${status}) at ${baseUrl}: ${detail || 'unknown error'}`;
}

/**
 * Send a prompt to the configured provider and return the text reply.
 * Returns null when no provider is configured.
 */
async function generateText(prompt, options = {}) {
  const cfg = getAiConfig();
  if (!cfg) return null;

  const url = `${cfg.baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 60000);

  try {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: cfg.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: options.temperature === undefined ? 0.4 : options.temperature,
        }),
        signal: controller.signal,
      });
    } catch (netErr) {
      if (netErr.name === 'AbortError') {
        throw new Error(`AI request timed out after ${Math.round((options.timeoutMs || 60000) / 1000)}s.`);
      }
      if (/ECONNREFUSED|fetch failed/i.test(`${netErr.code || ''} ${netErr.message || ''}`)) {
        throw new Error(
          `Could not reach the AI server at ${cfg.baseUrl}. Is it running? (For Ollama: "ollama serve"; LM Studio: start the local server.)`
        );
      }
      throw new Error(`AI request failed: ${netErr.message}`);
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = data && ((data.error && data.error.message) || data.message) || '';
      throw new Error(friendlyAiError(res.status, detail, cfg.baseUrl));
    }

    const choice = data && data.choices && data.choices[0];
    const text = choice && choice.message && choice.message.content;
    if (typeof text !== 'string') {
      throw new Error('AI provider returned an unexpected response (no choices[0].message.content).');
    }
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

/** Small round-trip to verify the configured provider works. */
async function testAiConnection() {
  if (!isAiConfigured()) {
    return { success: false, message: 'No AI provider is configured.' };
  }
  try {
    const text = await generateText('Reply with exactly: OK', { timeoutMs: 30000, temperature: 0 });
    return {
      success: true,
      message: `AI provider connected (model replied: "${String(text).slice(0, 80)}").`,
      reply: text,
    };
  } catch (err) {
    console.error('AI test error:', err.message);
    return { success: false, message: err.message };
  }
}

module.exports = {
  loadAiSettings,
  getAiConfig,
  isAiConfigured,
  getPublicAiSettings,
  saveAiSettings,
  clearAiSettings,
  generateText,
  testAiConnection,
};
