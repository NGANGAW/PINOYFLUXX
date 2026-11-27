'use strict';

// Backend-only Supabase PostgreSQL REST (PostgREST) client.
// Uses SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY strictly on the Node.js server.
// Safe and non-blocking when credentials are missing or internet is offline.

const TABLE_CONFLICT_COLUMNS = {
  devices: 'device_id',
  sensor_readings: 'id',
  system_mode_history: 'id',
  hardware_commands: 'id',
  command_acknowledgments: 'id',
  sleep_sessions: 'id',
  testing_sessions: 'id',
  environmental_thresholds: 'metric',
  alerts: 'id',
  audit_logs: 'id',
};

function createSupabaseClient(options = {}) {
  const url = (options.url ?? process.env.SUPABASE_URL ?? '')
    .trim()
    .replace(/\/rest\/v1\/?$/i, '')
    .replace(/\/+$/, '');
  const serviceRoleKey = (
    options.serviceRoleKey ??
    process.env.SUPABASE_SERVICE_ROLE_KEY ??
    ''
  ).trim();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8000;

  const configured = Boolean(url && serviceRoleKey && /^https?:\/\//i.test(url));

  function headers(extra = {}) {
    const base = {
      apikey: serviceRoleKey,
      'Content-Type': 'application/json',
      ...extra,
    };
    // Legacy Supabase service_role JWTs use both apikey and Bearer Authorization;
    // newer sb_secret_* keys authenticate via apikey alone.
    if (!serviceRoleKey.startsWith('sb_secret_')) {
      base.Authorization = `Bearer ${serviceRoleKey}`;
    }
    return base;
  }

  async function healthCheck() {
    if (!configured) {
      return {
        configured: false,
        connected: false,
        status: 'unconfigured',
        message:
          'Supabase credentials not configured. Running in offline-first SQLite mode.',
      };
    }
    try {
      const response = await fetchImpl(`${url}/rest/v1/devices?select=device_id&limit=1`, {
        method: 'GET',
        headers: headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return {
          configured: true,
          connected: false,
          status: 'error',
          httpStatus: response.status,
          message: `Supabase responded with HTTP ${response.status}${text ? `: ${text.slice(0, 140)}` : ''}`,
        };
      }
      return {
        configured: true,
        connected: true,
        status: 'healthy',
        message: 'Connected to Supabase PostgreSQL.',
      };
    } catch (error) {
      return {
        configured: true,
        connected: false,
        status: 'offline',
        message: error.message || 'Unable to reach Supabase.',
      };
    }
  }

  async function upsert(table, row) {
    if (!configured) {
      throw new Error('Supabase is not configured.');
    }
    const conflictColumn = TABLE_CONFLICT_COLUMNS[table];
    if (!conflictColumn) {
      throw new Error(`Unsupported Supabase sync table: ${table}`);
    }

    const sanitized = prepareRowForPostgres(table, row);
    const endpoint = `${url}/rest/v1/${table}?on_conflict=${encodeURIComponent(conflictColumn)}`;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: headers({
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify([sanitized]),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Supabase upsert failed on ${table} (HTTP ${response.status}): ${text.slice(0, 200)}`,
      );
    }
    return { ok: true };
  }

  return {
    configured,
    healthCheck,
    upsert,
  };
}

function prepareRowForPostgres(table, row) {
  const copy = { ...row };
  if (table === 'environmental_thresholds' && typeof copy.provisional === 'number') {
    copy.provisional = Boolean(copy.provisional);
  }
  for (const jsonCol of ['payload_json', 'result_json', 'details_json', 'ap_config_json']) {
    if (typeof copy[jsonCol] === 'string') {
      try {
        copy[jsonCol] = JSON.parse(copy[jsonCol]);
      } catch {
        // leave string if invalid json
      }
    }
  }
  return copy;
}

module.exports = { createSupabaseClient, TABLE_CONFLICT_COLUMNS };
