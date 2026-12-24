/**
 * Supabase authentication adapter.
 *
 * Uses the Supabase Auth REST API (no extra dependency).
 * Configure with environment variables:
 *   SUPABASE_URL       e.g. https://your-project.supabase.co
 *   SUPABASE_ANON_KEY  the project's anon/public API key
 *
 * When configured, /auth/register and /auth/login verify credentials with
 * Supabase and then map the user to a local workbench row + session cookie.
 * When not configured the app keeps using its local SQLite accounts.
 */

function supabaseUrl() {
  return (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
}

function supabaseAnonKey() {
  return (
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ''
  ).trim();
}

function isSupabaseConfigured() {
  return Boolean(supabaseUrl() && supabaseAnonKey());
}

async function supabaseFetch(path, { method = 'GET', body = null, accessToken = null } = {}) {
  const headers = {
    apikey: supabaseAnonKey(),
    'Content-Type': 'application/json',
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${supabaseUrl()}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data: data || {} };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: { message: `Could not reach Supabase at ${supabaseUrl()}: ${err.message}` },
    };
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(data, fallback) {
  if (!data) return fallback;
  return (
    data.error_description ||
    data.msg ||
    data.message ||
    (data.error && (data.error.message || data.error)) ||
    fallback
  );
}

async function supabaseSignUp(email, password, name = '') {
  const r = await supabaseFetch('/auth/v1/signup', {
    method: 'POST',
    body: { email, password, data: name ? { name } : {} },
  });
  if (!r.ok) return { success: false, message: errorMessage(r.data, 'Sign up failed.') };

  const user = r.data.user || r.data || {};
  const accessToken = r.data.access_token || null;
  const meta = user.user_metadata || {};
  return {
    success: true,
    accessToken,
    needsConfirmation: !accessToken,
    user: {
      email: user.email || email,
      name: meta.name || name || '',
      id: user.id || null,
    },
    message: accessToken
      ? 'Account created and signed in.'
      : 'Account created. Please confirm your email, then sign in.',
  };
}

async function supabaseSignIn(email, password) {
  const r = await supabaseFetch('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: { email, password },
  });
  if (!r.ok) return { success: false, message: errorMessage(r.data, 'Invalid email or password.') };

  const user = r.data.user || {};
  const meta = user.user_metadata || {};
  return {
    success: true,
    accessToken: r.data.access_token || null,
    user: {
      email: user.email || email,
      name: meta.name || '',
      id: user.id || null,
    },
  };
}

/** Validate an access token and return the Supabase user (or null). */
async function getSupabaseUser(accessToken) {
  if (!accessToken) return null;
  const r = await supabaseFetch('/auth/v1/user', { accessToken });
  if (!r.ok) return null;
  return r.data || null;
}

module.exports = {
  isSupabaseConfigured,
  supabaseSignUp,
  supabaseSignIn,
  getSupabaseUser,
};
