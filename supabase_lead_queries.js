/**
 * Supabase Lead Queries - Replaces db_auth.js SQLite operations
 * 
 * Uses Supabase REST API instead of SQL.js
 * 
 * All functions are async and return Promises.
 * Environment variables are read from process.env at runtime.
 * Configure via Netlify Environment Variables:
 *   - SUPABASE_URL: your Supabase project URL
 *   - SUPABASE_ANON_KEY: your project's anon/public API key
 */

// Supabase config - read at function call time to avoid secrets scanning
function getSupabaseUrl() {
  return process.env.SUPABASE_URL || '';
}

function getSupabaseAnonKey() {
  return process.env.SUPABASE_ANON_KEY || '';
}

/**
 * Check if Supabase is configured
 */
function isSupabaseConfigured() {
  return Boolean(getSupabaseUrl() && getSupabaseAnonKey());
}

/**
 * Fetch wrapper for Supabase REST API
 * Adds required apikey header and handles errors
 */
async function supabaseFetch(path, options = {}) {
  const url = `${getSupabaseUrl()}/rest/v1${path}`;
  const headers = {
    'apikey': getSupabaseAnonKey(),
    'Content-Type': 'application/json',
    ...options.headers,
  };
  
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  
  try {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    
    const data = await res.json().catch(() => null);
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      data: data || {},
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      statusText: err.message,
      data: { message: `Supabase API error: ${err.message}` },
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Get all leads NOT in Sent/Discarded/Cancelled status (the queue)
 * Mirrors: db_auth.js getQueueLeads()
 * Uses Supabase view `vw_queue` for filtered results, falls back to client-side filtering.
 */
async function getQueueLeads() {
  if (!getSupabaseUrl() || !getSupabaseAnonKey()) return [];
  
  try {
    // Try using the Supabase view first, then fall back to fetching all and filtering
    const res = await supabaseFetch(`/v_queue`);
    
    if (res.ok && res.data) {
      return res.data;
    }
    
    // Fallback: fetch all leads and filter client-side
    const allRes = await supabaseFetch(`/leads?order=created_at.asc`);
    if (allRes.ok && allRes.data) {
      return allRes.data.filter(
        lead => 
          !String(lead.status || '').toLowerCase().startsWith('sent') &&
          !String(lead.status || '').toLowerCase().startsWith('discarded') &&
          !String(lead.status || '').toLowerCase().startsWith('cancelled')
      );
    }
    return [];
  } catch (err) {
    console.warn('getQueueLeads failed:', err.message);
    return [];
  }
}

/**
 * Get a single lead by ID
 * Mirrors: db_auth.js getLeadById(id)
 * @param {string|number} id - Lead ID (numeric from SQLite, uuid from Supabase)
 */
async function getLeadById(id) {
  if (!getSupabaseUrl() || !getSupabaseAnonKey()) return null;
  
  try {
    // Try as uuid first, then as numeric id
    const res = await supabaseFetch(`/leads?id=eq.${encodeURIComponent(String(id))}`);
    
    if (res.ok && res.data && res.data.length > 0) {
      return res.data[0];
    }
    return null;
  } catch (err) {
    console.warn(`getLeadById(${id}) failed:`, err.message);
    return null;
  }
}

/**
 * Insert a new lead
 * Mirrors: db_auth.js insertLead({company_name, email, ...})
 * @param {object} leadData - Lead properties
 * @returns {Promise<object>} - Inserted lead with id, or null on failure
 */
async function insertLead({ company_name, contact_person = '', email, demand = '', subject = '', body = '', status = 'Waiting for Approval', sent_timestamp = '' }) {
  if (!getSupabaseUrl() || !getSupabaseAnonKey()) return null;
  
  try {
    const { data, error } = await supabaseFetch('/leads', {
      method: 'POST',
      body: {
        company_name: company_name || '',
        contact_person: contact_person || '',
        email: email || '',
        demand: demand || '',
        subject: subject || '',
        body: body || '',
        status: status || 'Waiting for Approval',
        sent_timestamp: sent_timestamp || '',
      },
    });
    
    if (data && data.length > 0) {
      return data[0];
    }
    console.warn('insertLead: no data returned', error);
    return null;
  } catch (err) {
    console.error('insertLead failed:', err.message);
    return null;
  }
}

/**
 * Update lead status and sent_timestamp
 * Mirrors: db_auth.js updateLeadStatus(id, status, sentTimestamp)
 * @param {string|number} id - Lead ID
 * @param {string} status - New status
 * @param {string} sentTimestamp - ISO timestamp string
 * @returns {Promise<boolean>}
 */
async function updateLeadStatus(id, status, sentTimestamp = '') {
  if (!getSupabaseUrl() || !getSupabaseAnonKey()) return false;
  
  try {
    const { error } = await supabaseFetch(`/leads?id=eq.${encodeURIComponent(String(id))}`, {
      method: 'PATCH',
      body: {
        status: status || '',
        sent_timestamp: sentTimestamp || '',
      },
    });
    
    if (error) throw error;
    return true;
  } catch (err) {
    console.warn(`updateLeadStatus(${id}) failed:`, err.message);
    return false;
  }
}

/**
 * Update lead subject, body, and/or status
 * Mirrors: db_auth.js updateLeadContent(id, subject, body, status)
 * @param {string|number} id - Lead ID
 * @param {string} subject - New subject
 * @param {string} body - New body
 * @param {string} [status] - New status (optional)
 * @returns {Promise<boolean>}
 */
async function updateLeadContent(id, subject, body, status = null) {
  if (!getSupabaseUrl() || !getSupabaseAnonKey()) return false;
  
  try {
    const updates = {
      subject: subject || '',
      body: body || '',
    };
    if (status !== null) {
      updates.status = status || '';
    }
    
    const { error } = await supabaseFetch(`/leads?id=eq.${encodeURIComponent(String(id))}`, {
      method: 'PATCH',
      body: updates,
    });
    
    if (error) throw error;
    return true;
  } catch (err) {
    console.warn(`updateLeadContent(${id}) failed:`, err.message);
    return false;
  }
}

/**
 * Migrate existing SQLite leads from users.db to Supabase
 * Use this once during deployment transition
 * @param {Array} sqliteLeads - Array of lead objects from SQLite
 * @returns {Promise<Array>} - Array of inserted lead IDs
 */
async function migrateFromSqlite(sqliteLeads) {
  if (!getSupabaseUrl() || !getSupabaseAnonKey()) {
    console.warn('Cannot migrate: Supabase not configured');
    return [];
  }
  
  const insertedIds = [];
  
  for (const lead of sqliteLeads) {
    const result = await insertLead({
      company_name: lead.company_name,
      contact_person: lead.contact_person,
      email: lead.email,
      demand: lead.demand,
      subject: lead.subject,
      body: lead.body,
      status: lead.status,
      sent_timestamp: lead.sent_timestamp,
    });
    
    if (result && result.id) {
      insertedIds.push(result.id);
    }
  }
  
  console.log(`Migrated ${insertedIds.length} leads from SQLite to Supabase`);
  return insertedIds;
}

module.exports = {
  getQueueLeads,
  getLeadById,
  insertLead,
  updateLeadStatus,
  updateLeadContent,
  migrateFromSqlite,
  // Export the fetch helper for direct API access if needed
  supabaseFetch,
};

// Also export config for use in server.js
module.exports.supabaseConfig = {
  url: getSupabaseUrl(),
  anonKey: getSupabaseAnonKey(),
};