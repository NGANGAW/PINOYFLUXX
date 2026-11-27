'use strict';

// Same-origin API client keeping device tokens and Supabase credentials strictly on the server.
// Automatically attaches CSRF tokens for state-changing requests and handles session expiration.
const LiveSource = {
  _csrfToken: null,
  onUnauthorized: null,

  setCsrfToken(token) {
    this._csrfToken = token || null;
  },

  getCsrfToken() {
    if (this._csrfToken) return this._csrfToken;
    if (typeof document !== 'undefined' && typeof document.cookie === 'string') {
      for (const part of document.cookie.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        if (k === 'pinoyflux_csrf') {
          try {
            return decodeURIComponent(part.slice(idx + 1).trim());
          } catch {
            return part.slice(idx + 1).trim();
          }
        }
      }
    }
    return null;
  },

  async request(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 8000);
    const method = (options.method || 'GET').toUpperCase();
    try {
      const headers = { ...(options.headers || {}) };
      if (options.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
      }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const csrf = this.getCsrfToken();
        if (csrf && !headers['X-CSRF-Token']) {
          headers['X-CSRF-Token'] = csrf;
        }
      }
      const response = await fetch(path, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const contentType = response.headers.get('content-type') || '';
      const payload = contentType.includes('application/json')
        ? await response.json()
        : await response.text();
      if (!response.ok) {
        if (
          response.status === 401 &&
          !path.startsWith('/api/v1/auth/login') &&
          !path.startsWith('/api/v1/auth/setup') &&
          !path.startsWith('/api/v1/auth/me') &&
          typeof this.onUnauthorized === 'function'
        ) {
          this.onUnauthorized();
        }
        const err = new Error(
          (payload && payload.error) || `Request failed (HTTP ${response.status})`,
        );
        err.status = response.status;
        throw err;
      }
      if (payload && typeof payload === 'object' && payload.csrfToken) {
        this._csrfToken = payload.csrfToken;
      }
      return payload;
    } finally {
      clearTimeout(timeout);
    }
  },

  async read() {
    const data = await this.request('/api/v1/readings');
    if (
      data.schemaVersion !== 1 ||
      typeof data.connected !== 'boolean' ||
      typeof data.configured !== 'boolean'
    ) {
      throw new Error('Unexpected API response');
    }
    return data;
  },

  health: () => LiveSource.request('/api/v1/health'),
  authMe: () => LiveSource.request('/api/v1/auth/me'),
  authSetup: (username, password, setupCode) =>
    LiveSource.request('/api/v1/auth/setup', {
      method: 'POST',
      body: { username, password, setupCode },
    }),
  authLogin: (username, password) =>
    LiveSource.request('/api/v1/auth/login', {
      method: 'POST',
      body: { username, password },
    }),
  authLogout: () => LiveSource.request('/api/v1/auth/logout', { method: 'POST' }),
  listUsers: () => LiveSource.request('/api/v1/auth/users'),
  createUser: (body) => LiveSource.request('/api/v1/auth/users', { method: 'POST', body }),
  changePassword: (currentPassword, newPassword) =>
    LiveSource.request('/api/v1/auth/change-password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    }),
  setUserStatus: (id, active) =>
    LiveSource.request(`/api/v1/auth/users/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: { active },
    }),

  sendMode: (mode) => LiveSource.request('/api/v1/commands/mode', { method: 'POST', body: { mode } }),
  sendSensorCheck: (sensor) =>
    LiveSource.request('/api/v1/commands/sensor-check', { method: 'POST', body: { sensor } }),
  sendFan: (fanMode) =>
    LiveSource.request('/api/v1/commands/fan', { method: 'POST', body: { fanMode } }),
  sendSleep: () => LiveSource.request('/api/v1/commands/sleep', { method: 'POST' }),
  sendWake: () => LiveSource.request('/api/v1/commands/wake', { method: 'POST' }),
  sendApConfig: (body) =>
    LiveSource.request('/api/v1/commands/ap-config', { method: 'POST', body }),

  listCommands: (limit = 40) => LiveSource.request(`/api/v1/commands?limit=${limit}`),
  listModeHistory: (limit = 30) => LiveSource.request(`/api/v1/mode-history?limit=${limit}`),
  listLogs: (params = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
    }
    return LiveSource.request(`/api/v1/logs?${q.toString()}`);
  },
  listSleepSessions: (source = 'all') =>
    LiveSource.request(`/api/v1/sleep-sessions?source=${encodeURIComponent(source)}`),
  getAnalytics: (params = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
    }
    return LiveSource.request(`/api/v1/analytics?${q.toString()}`);
  },
  listAlerts: (status = 'active') =>
    LiveSource.request(`/api/v1/alerts?status=${encodeURIComponent(status)}`),
  ackAlert: (id) => LiveSource.request(`/api/v1/alerts/${id}/ack`, { method: 'POST' }),
  resolveAlert: (id) => LiveSource.request(`/api/v1/alerts/${id}/resolve`, { method: 'POST' }),
  listThresholds: () => LiveSource.request('/api/v1/thresholds'),
  updateThreshold: (metric, body) =>
    LiveSource.request(`/api/v1/thresholds/${metric}`, { method: 'PUT', body }),

  listTestingSessions: () => LiveSource.request('/api/v1/testing-sessions'),
  startTestingSession: (body) =>
    LiveSource.request('/api/v1/testing-sessions/start', { method: 'POST', body }),
  endTestingSession: (id, status = 'completed') =>
    LiveSource.request(`/api/v1/testing-sessions/${id}/end`, { method: 'POST', body: { status } }),

  syncStatus: () => LiveSource.request('/api/v1/sync/status'),
  triggerSync: () => LiveSource.request('/api/v1/sync/trigger', { method: 'POST' }),
  retrySync: () => LiveSource.request('/api/v1/sync/retry', { method: 'POST' }),
  listBackups: () => LiveSource.request('/api/v1/backups'),
  createBackup: () => LiveSource.request('/api/v1/backups', { method: 'POST' }),
  restoreBackup: (filename) =>
    LiveSource.request('/api/v1/backups/restore', { method: 'POST', body: { filename } }),
  listAuditLogs: () => LiveSource.request('/api/v1/audit-logs?limit=50'),
  purgeSimulatedData: () =>
    LiveSource.request('/api/v1/maintenance/purge-simulated', { method: 'POST' }),
};
