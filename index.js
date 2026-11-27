'use strict';

const express = require('express');
const path = require('node:path');
const crypto = require('node:crypto');

const { createSqliteDatabase } = require('./db/sqlite');
const { createSupabaseClient } = require('./db/supabase');
const { createSyncService } = require('./services/sync');
const { createAuthService } = require('./services/auth');
const { createAlertService } = require('./services/alerts');
const { createLoggerService, DEFAULT_LOG_INTERVAL_SECONDS } = require('./services/logger');
const {
  createCommandService,
  ESP_HEARTBEAT_STALE_MS,
  SENSOR_FRESH_MS,
} = require('./services/commands');
const { createAnalyticsService } = require('./services/analytics');
const { createTestingService } = require('./services/testing');
const {
  generateSensorPdf,
  generateSleepPdf,
  generateTestingPdf,
} = require('./services/pdf');

const GAS_UNITS = { SGP30: 'ppb', SGP40: 'VOC index', SGP41: 'VOC index' };
const MODES = ['OFF', 'LOW', 'MAX', 'AUTO', 'UNKNOWN'];
const SYSTEM_MODES = ['AUTO', 'MAINTENANCE', 'SLEEP'];
const STALE_MS = 30000;

function validateReading(body, deviceId, now, { allowHistorical = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw Error('Expected a JSON object.');
  if (body.schemaVersion !== 1 || body.deviceId !== deviceId)
    throw Error('Invalid schemaVersion or deviceId.');
  if (!['hardware', 'test'].includes(body.source))
    throw Error('source must be hardware or test.');
  if (
    typeof body.bootId !== 'string' ||
    !/^[A-Za-z0-9-]{1,64}$/.test(body.bootId)
  )
    throw Error('Invalid bootId.');
  if (!Number.isSafeInteger(body.sequence) || body.sequence < 0)
    throw Error('Invalid sequence.');
  const captured = Date.parse(body.capturedAt);
  if (typeof body.capturedAt !== 'string' || !Number.isFinite(captured))
    throw Error(
      'capturedAt must be an ISO timestamp within 30 seconds of server time.',
    );
  if (!allowHistorical && Math.abs(now - captured) > STALE_MS)
    throw Error(
      'capturedAt must be an ISO timestamp within 30 seconds of server time.',
    );
  if (allowHistorical && captured > now + STALE_MS)
    throw Error('Historical capturedAt cannot be in the future.');

  function number(value, min, max, name) {
    if (value === null) return null;
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < min ||
      value > max
    )
      throw Error(`Invalid ${name}; send null for missing or warming sensors.`);
    return value;
  }
  const gas = body.gas;
  if (
    !gas ||
    !Object.hasOwn(GAS_UNITS, gas.model) ||
    gas.unit !== GAS_UNITS[gas.model]
  )
    throw Error('Gas model and unit do not match.');
  const gasMax = gas.model === 'SGP30' ? 60000 : 500;
  const gasValue = number(
    gas.value,
    gas.model === 'SGP30' ? 0 : 1,
    gasMax,
    'gas.value',
  );
  if (!body.fan || !MODES.includes(body.fan.mode))
    throw Error('Invalid fan.mode.');
  const systemMode =
    body.systemMode && SYSTEM_MODES.includes(body.systemMode)
      ? body.systemMode
      : 'AUTO';

  return {
    schemaVersion: 1,
    deviceId,
    source: body.source,
    bootId: body.bootId,
    sequence: body.sequence,
    capturedAt: new Date(captured).toISOString(),
    pm25: number(body.pm25, 0, 10000, 'pm25'),
    temperature: number(body.temperature, -40, 125, 'temperature'),
    humidity: number(body.humidity, 0, 100, 'humidity'),
    gas: { model: gas.model, unit: gas.unit, value: gasValue },
    fan: { mode: body.fan.mode },
    systemMode,
  };
}

function createApp(options = {}) {
  const app = express();
  const token = options.token ?? process.env.DEVICE_TOKEN ?? '';
  const simulatorToken =
    options.simulatorToken ?? process.env.SIMULATOR_TOKEN ?? '';
  const deviceId =
    options.deviceId ?? process.env.DEVICE_ID ?? 'workstation-01';
  const now = options.now ?? Date.now;
  const logIntervalSeconds = Number(
    options.logIntervalSeconds ??
      process.env.LOG_INTERVAL_SECONDS ??
      DEFAULT_LOG_INTERVAL_SECONDS,
  );
  const isProduction =
    (options.nodeEnv ?? process.env.NODE_ENV) === 'production';
  const devSimulatorEnabled =
    !isProduction &&
    String(
      options.enableDevSimulator ?? process.env.ENABLE_DEV_SIMULATOR ?? 'false',
    ).toLowerCase() === 'true';
  const publicDir = path.join(__dirname, '..', 'public');

  // Default to ':memory:' if options.token was passed without dbPath (preserves isolated unit tests)
  const dbPath =
    options.dbPath ??
    (Object.hasOwn(options, 'token') && !process.env.SQLITE_PATH
      ? ':memory:'
      : process.env.SQLITE_PATH ??
        path.join(__dirname, '..', 'data', 'pinoyflux.sqlite'));

  const db = createSqliteDatabase({ dbPath, deviceId, now });
  const supabase = createSupabaseClient({
    url: options.supabaseUrl ?? process.env.SUPABASE_URL,
    serviceRoleKey:
      options.supabaseServiceRoleKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY,
    fetchImpl: options.supabaseFetch,
  });
  const syncIntervalMs =
    options.syncIntervalMs ??
    (db.isMemory ? 0 : Number(process.env.SYNC_INTERVAL_MS ?? 15000));
  const sync = createSyncService({
    db,
    supabase,
    now,
    intervalMs: syncIntervalMs,
  });
  const auth = createAuthService({ db, now, options });
  const alerts = createAlertService({ db, now });
  const logger = createLoggerService({
    db,
    alerts,
    deviceId,
    now,
    logIntervalSeconds,
  });
  const commands = createCommandService({
    db,
    alerts,
    logger,
    deviceId,
    now,
    commandTtlMs: options.commandTtlMs,
  });
  const analytics = createAnalyticsService({
    db,
    alerts,
    deviceId,
    logIntervalSeconds,
  });
  const testing = createTestingService({
    db,
    deviceId,
    now,
    logIntervalSeconds,
  });

  if (syncIntervalMs > 0) sync.start();

  // Lightweight background monitor for expired commands & device disconnection alerts
  let monitorTimer = null;
  if (!db.isMemory && options.enableMonitor !== false) {
    monitorTimer = setInterval(() => {
      try {
        commands.expireStaleCommands();
        const status = commands.getDeviceStatus(deviceId);
        if (status.lastHeartbeatAt && !status.espConnected) {
          alerts.recordConnectivityIssue({
            deviceId,
            source: status.sourceType || 'hardware',
            category: 'connectivity',
            title: 'ESP Heartbeat Lost',
            message: `No ESP heartbeat received since ${status.lastHeartbeatAt}.`,
          });
        } else if (
          status.espConnected &&
          status.mcuPowerState !== 'asleep' &&
          status.confirmedMode !== 'SLEEP' &&
          status.lastReadingAt &&
          !status.sensorFresh
        ) {
          alerts.recordConnectivityIssue({
            deviceId,
            source: status.sourceType || 'hardware',
            category: 'stale_data',
            title: 'Stale Arduino Sensor Stream',
            message: `ESP is online, but no fresh sensor reading has arrived since ${status.lastReadingAt}.`,
          });
        }
      } catch {
        // non-fatal monitor tick
      }
    }, 10000);
    if (typeof monitorTimer.unref === 'function') monitorTimer.unref();
  }

  let revision = 0;

  function setNoCache(res) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
    );
    next();
  });
  app.use(auth.attachUser);
  app.use('/api', (req, res, next) => {
    setNoCache(res);
    next();
  });

  function timingSafeBearerMatch(headerValue, secret) {
    if (!secret || secret.length < 32) return false;
    const expected = Buffer.from(`Bearer ${secret}`);
    const actual = Buffer.from(headerValue || '');
    return (
      expected.length === actual.length &&
      crypto.timingSafeEqual(expected, actual)
    );
  }

  // Device Bearer token authentication middleware (independent of browser sessions)
  function requireDeviceAuth(req, res, next) {
    const hasHardwareToken = token.length >= 32;
    const hasSimToken = devSimulatorEnabled && simulatorToken.length >= 32;
    if (!hasHardwareToken && !hasSimToken) {
      return res.status(503).json({
        error:
          'Device ingestion is disabled until DEVICE_TOKEN is configured (at least 32 characters).',
      });
    }
    const header = req.get('authorization') || '';
    if (hasHardwareToken && timingSafeBearerMatch(header, token)) {
      req.deviceAuthKind = 'hardware';
      return next();
    }
    if (hasSimToken && timingSafeBearerMatch(header, simulatorToken)) {
      req.deviceAuthKind = 'simulator';
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  function enforceDeviceSourcePolicy(req, res, source) {
    if (source === 'test') {
      if (isProduction) {
        res.status(403).json({
          error: 'Simulated test devices are disabled in production.',
        });
        return false;
      }
      if (!devSimulatorEnabled) {
        res.status(403).json({
          error:
            'Simulated test devices require ENABLE_DEV_SIMULATOR=true in non-production environments.',
        });
        return false;
      }
      if (simulatorToken.length >= 32 && req.deviceAuthKind !== 'simulator') {
        res.status(403).json({
          error:
            'Hardware DEVICE_TOKEN cannot submit simulated test payloads when SIMULATOR_TOKEN is configured.',
        });
        return false;
      }
    } else if (source === 'hardware' && req.deviceAuthKind === 'simulator') {
      res.status(403).json({
        error:
          'Simulator credentials are restricted to source="test" and cannot impersonate genuine hardware.',
      });
      return false;
    }
    return true;
  }

  function requireJson(req, res, next) {
    if (!req.is('application/json')) {
      return res.status(415).json({ error: 'Use application/json.' });
    }
    next();
  }

  const smallJson = express.json({ limit: '8kb', strict: true });
  const batchJson = express.json({ limit: '128kb', strict: true });

  // Minimal unauthenticated liveness check (no sensitive metadata)
  app.get('/healthz', (req, res) => {
    setNoCache(res);
    res.json({ status: 'ok' });
  });

  // =========================================================================
  // EXISTING COMPATIBLE ENDPOINTS (PRESERVED & PROTECTED WITH SESSION / DEVICE AUTH)
  // =========================================================================

  app.get('/api/v1/readings', auth.requireAuth, (req, res) => {
    const source = req.query.source || null;
    const latest = logger.getLatestReading(deviceId, source);
    const deviceStatus = commands.getDeviceStatus(deviceId);
    const hasHardwareToken = token.length >= 32;
    const hasSimToken = devSimulatorEnabled && simulatorToken.length >= 32;
    const sleeping =
      deviceStatus.confirmedMode === 'SLEEP' || deviceStatus.mcuPowerState === 'asleep';
    const connected = Boolean(
      latest &&
        now() - Date.parse(latest.receivedAt) < STALE_MS &&
        now() - Date.parse(latest.capturedAt) < STALE_MS,
    );
    const recommendations =
      connected && latest && !sleeping ? alerts.getRecommendations(latest) : [];

    res.json({
      schemaVersion: 1,
      deviceId,
      configured: hasHardwareToken || hasSimToken,
      hardwareTokenConfigured: hasHardwareToken,
      simulatorTokenConfigured: hasSimToken,
      connected,
      staleAfterMs: STALE_MS,
      serverTime: new Date(now()).toISOString(),
      latest,
      device: deviceStatus,
      recommendations,
      logging: logger.getLoggingSummary(deviceId, source || 'all'),
    });
  });

  app.post('/api/v1/readings', requireDeviceAuth, requireJson, smallJson, (req, res) => {
    let reading;
    try {
      reading = validateReading(req.body, deviceId, now());
    } catch (error) {
      alerts.recordInvalidReading({
        deviceId,
        source: req.body?.source === 'test' ? 'test' : 'hardware',
        reason: error.message,
      });
      return res.status(400).json({ error: error.message });
    }

    if (!enforceDeviceSourcePolicy(req, res, reading.source)) return;

    const seqCheck = logger.checkSequenceConstraint(
      deviceId,
      reading.bootId,
      reading.sequence,
    );
    if (!seqCheck.ok) {
      return res.status(seqCheck.status).json({ error: seqCheck.error });
    }

    const deviceRow = commands.getDeviceStatus(deviceId);
    const systemMode =
      req.body.systemMode && SYSTEM_MODES.includes(req.body.systemMode)
        ? req.body.systemMode
        : deviceRow.confirmedMode !== 'UNKNOWN'
          ? deviceRow.confirmedMode
          : 'AUTO';

    const saved = logger.saveReading(
      { ...reading, receivedAt: new Date(now()).toISOString() },
      { systemMode },
    );
    revision++;

    res.status(201).json({
      accepted: true,
      id: saved.id,
      recordKind: saved.recordKind,
      revision,
    });
  });

  // Historical buffered ingestion for offline-captured hardware records
  app.post('/api/v1/readings/batch', requireDeviceAuth, requireJson, batchJson, (req, res) => {
    const items = req.body?.readings;
    if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
      return res
        .status(400)
        .json({ error: 'Provide a non-empty readings array (max 200 per batch).' });
    }
    const accepted = [];
    const skippedDuplicates = [];
    const rejected = [];

    for (let i = 0; i < items.length; i++) {
      let reading;
      try {
        reading = validateReading(items[i], deviceId, now(), { allowHistorical: true });
      } catch (err) {
        rejected.push({ index: i, error: err.message });
        continue;
      }
      if (reading.source === 'test' && (isProduction || !devSimulatorEnabled)) {
        rejected.push({ index: i, error: 'Simulated test source is disabled.' });
        continue;
      }
      if (reading.source === 'hardware' && req.deviceAuthKind === 'simulator') {
        rejected.push({
          index: i,
          error: 'Simulator credentials cannot submit genuine hardware records.',
        });
        continue;
      }
      if (
        reading.source === 'test' &&
        simulatorToken.length >= 32 &&
        req.deviceAuthKind !== 'simulator'
      ) {
        rejected.push({
          index: i,
          error: 'Use SIMULATOR_TOKEN for simulated records.',
        });
        continue;
      }
      try {
        const saved = logger.saveReading(
          { ...reading, receivedAt: new Date(now()).toISOString() },
          { recordKind: 'buffered', systemMode: reading.systemMode || 'AUTO' },
        );
        accepted.push(saved.id);
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          skippedDuplicates.push(`${reading.bootId}:${reading.sequence}`);
        } else {
          rejected.push({ index: i, error: err.message });
        }
      }
    }

    res.status(201).json({
      acceptedCount: accepted.length,
      duplicateCount: skippedDuplicates.length,
      rejectedCount: rejected.length,
      accepted,
      skippedDuplicates,
      rejected,
    });
  });

  app.get('/api/v1/history', auth.requireAuth, (req, res) => {
    const source = req.query.source || 'all';
    const limit = Number(req.query.limit || 1200);
    const result = logger.queryReadings({
      deviceId,
      source,
      limit,
      order: 'asc',
    });
    res.json({
      schemaVersion: 1,
      deviceId,
      total: result.total,
      readings: result.readings,
    });
  });

  // =========================================================================
  // HEALTH & SYSTEM STATUS (AUTHENTICATED)
  // =========================================================================

  app.get('/api/v1/health', auth.requireAuth, (req, res) => {
    const sqlite = db.healthCheck();
    const syncStatus = sync.getStatus();
    const statusOk = sqlite.status === 'healthy';
    res.status(statusOk ? 200 : 503).json({
      status: statusOk ? 'ok' : 'degraded',
      serverTime: new Date(now()).toISOString(),
      deviceId,
      deviceTokenConfigured: token.length >= 32,
      simulatorTokenConfigured: simulatorToken.length >= 32,
      logIntervalSeconds,
      devSimulatorEnabled,
      sqlite,
      sync: syncStatus,
    });
  });

  // =========================================================================
  // AUTHENTICATION & USER MANAGEMENT
  // =========================================================================

  app.get('/api/v1/auth/me', (req, res) => {
    const setupRequired = !auth.hasAnyUsers();
    res.json({
      authenticated: Boolean(req.user),
      setupRequired,
      setupBlockedByProxy: setupRequired ? auth.isProxiedOrNonLocalRequest(req) : false,
      user: req.user || null,
      csrfToken: req.csrfToken || null,
    });
  });

  app.post('/api/v1/auth/setup', auth.checkSameOrigin, requireJson, smallJson, (req, res) => {
    const { username, password, setupCode } = req.body || {};
    const verification = auth.verifySetupRequest(req, setupCode);
    if (!verification.ok) {
      if (verification.retryAfterSec) {
        res.set('Retry-After', String(verification.retryAfterSec));
      }
      return res.status(verification.status).json({ error: verification.error });
    }
    try {
      const session = auth.completeInitialSetup({
        username,
        password,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      auth.setSessionCookie(req, res, session.token);
      res.status(201).json({
        authenticated: true,
        user: session.user,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  app.post('/api/v1/auth/login', auth.checkSameOrigin, requireJson, smallJson, (req, res) => {
    try {
      const { username, password } = req.body || {};
      const session = auth.login({
        username,
        password,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      auth.setSessionCookie(req, res, session.token);
      res.json({
        authenticated: true,
        user: session.user,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      });
    } catch (error) {
      if (error.retryAfterSec) {
        res.set('Retry-After', String(error.retryAfterSec));
      }
      res.status(error.status || 401).json({ error: error.message });
    }
  });

  app.post('/api/v1/auth/logout', auth.checkSameOrigin, (req, res) => {
    if (req.user) {
      const expected = auth.getCsrfTokenForSession(req.sessionToken);
      const supplied = String(req.get('x-csrf-token') || '').trim();
      const bufA = Buffer.from(supplied);
      const bufB = Buffer.from(expected || '');
      if (bufA.length === 0 || bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
        return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
      }
    }
    auth.logout(req.sessionToken, req.ip);
    auth.clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/v1/auth/users', auth.requireAdmin, (req, res) => {
    res.json({ users: auth.listUsers() });
  });

  app.post(
    '/api/v1/auth/users',
    auth.requireAdmin,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const { username, password, role } = req.body || {};
        const created = auth.createUser({ username, password, role: role || 'viewer' });
        auth.auditLog({
          actor: req.user.username,
          role: req.user.role,
          action: 'user.create',
          targetType: 'user',
          targetId: created.id,
          details: { username: created.username, role: created.role },
          ip: req.ip,
        });
        res.status(201).json({ user: created });
      } catch (error) {
        res.status(400).json({ error: error.message });
      }
    },
  );

  app.post(
    '/api/v1/auth/change-password',
    auth.requireAuth,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const { currentPassword, newPassword } = req.body || {};
        const result = auth.changePassword({
          userId: req.user.id,
          currentPassword,
          newPassword,
          keepSessionToken: req.sessionToken,
          ip: req.ip,
        });
        res.json(result);
      } catch (error) {
        res.status(error.status || 400).json({ error: error.message });
      }
    },
  );

  app.patch(
    '/api/v1/auth/users/:id/status',
    auth.requireAdmin,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const { active } = req.body || {};
        if (typeof active !== 'boolean') {
          return res.status(400).json({ error: 'active must be a boolean.' });
        }
        const updated = auth.setUserActive({
          targetUserId: req.params.id,
          active,
          actorUser: req.user,
          ip: req.ip,
        });
        res.json({ user: updated });
      } catch (error) {
        res.status(error.status || 400).json({ error: error.message });
      }
    },
  );

  // =========================================================================
  // BIDIRECTIONAL HARDWARE PROTOCOL (DEVICE-AUTHENTICATED)
  // =========================================================================

  app.post('/api/v1/device/heartbeat', requireDeviceAuth, requireJson, smallJson, (req, res) => {
    const body = req.body || {};
    if (body.deviceId && body.deviceId !== deviceId) {
      return res.status(400).json({ error: 'Invalid deviceId.' });
    }
    const source = body.source || 'hardware';
    if (!enforceDeviceSourcePolicy(req, res, source)) return;
    try {
      const result = commands.handleHeartbeat({
        targetDeviceId: deviceId,
        source,
        firmwareVersion: body.firmwareVersion || null,
        systemMode: body.systemMode || null,
        fanMode: body.fanMode || null,
        mcuPowerState: body.mcuPowerState || null,
        apConfig: body.apConfig || null,
      });
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v1/device/commands', requireDeviceAuth, (req, res) => {
    const pending = commands.pollPendingCommands(deviceId);
    res.json({
      deviceId,
      serverTime: new Date(now()).toISOString(),
      commands: pending,
    });
  });

  app.post(
    '/api/v1/device/commands/:id/ack',
    requireDeviceAuth,
    requireJson,
    smallJson,
    (req, res) => {
      const body = req.body || {};
      const source = body.source || 'hardware';
      if (!enforceDeviceSourcePolicy(req, res, source)) return;
      try {
        const result = commands.acknowledgeCommand({
          commandId: req.params.id,
          targetDeviceId: deviceId,
          source,
          status: body.status,
          reportedMode: body.reportedMode || null,
          reportedFanMode: body.reportedFanMode || null,
          reportedMcuState: body.reportedMcuState || null,
          message: body.message || '',
          result: body.result || null,
          acknowledgedAt: body.acknowledgedAt || null,
        });
        res.json(result);
      } catch (error) {
        res.status(error.status || 400).json({ error: error.message });
      }
    },
  );

  // =========================================================================
  // WEBSITE OPERATING MODES, COMMANDS, & SLEEP MANAGEMENT (PROTECTED)
  // =========================================================================

  app.get('/api/v1/device/status', auth.requireAuth, (req, res) => {
    const status = commands.getDeviceStatus(deviceId);
    const latest = logger.getLatestReading(deviceId);
    res.json({
      serverTime: new Date(now()).toISOString(),
      espStaleAfterMs: ESP_HEARTBEAT_STALE_MS,
      sensorStaleAfterMs: SENSOR_FRESH_MS,
      device: status,
      latestReading: latest,
      recommendations: status.sensorFresh && latest ? alerts.getRecommendations(latest) : [],
    });
  });

  app.get('/api/v1/commands', auth.requireAuth, (req, res) => {
    res.json({
      deviceId,
      commands: commands.listCommands({
        targetDeviceId: deviceId,
        limit: Number(req.query.limit || 50),
      }),
    });
  });

  app.get('/api/v1/mode-history', auth.requireAuth, (req, res) => {
    res.json({
      deviceId,
      history: commands.listModeHistory({
        targetDeviceId: deviceId,
        limit: Number(req.query.limit || 50),
      }),
    });
  });

  app.post('/api/v1/commands/mode', auth.requireAdmin, auth.requireCsrf, requireJson, smallJson, (req, res) => {
    try {
      const { mode } = req.body || {};
      const cmd = commands.createCommand({
        targetDeviceId: deviceId,
        commandType: 'SET_MODE',
        payload: { mode },
        requestedBy: req.user.username,
      });
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'command.set_mode',
        targetType: 'hardware_command',
        targetId: cmd.id,
        details: { mode },
        ip: req.ip,
      });
      res.status(202).json({ command: cmd });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  app.post('/api/v1/commands/sensor-check', auth.requireAdmin, auth.requireCsrf, requireJson, smallJson, (req, res) => {
    try {
      const { sensor = 'all' } = req.body || {};
      const cmd = commands.createCommand({
        targetDeviceId: deviceId,
        commandType: 'SENSOR_CHECK',
        payload: { sensor },
        requestedBy: req.user.username,
      });
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'command.sensor_check',
        targetType: 'hardware_command',
        targetId: cmd.id,
        details: { sensor },
        ip: req.ip,
      });
      res.status(202).json({ command: cmd });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  app.post('/api/v1/commands/fan', auth.requireAdmin, auth.requireCsrf, requireJson, smallJson, (req, res) => {
    try {
      const { fanMode } = req.body || {};
      const cmd = commands.createCommand({
        targetDeviceId: deviceId,
        commandType: 'SET_FAN',
        payload: { fanMode },
        requestedBy: req.user.username,
      });
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'command.set_fan',
        targetType: 'hardware_command',
        targetId: cmd.id,
        details: { fanMode },
        ip: req.ip,
      });
      res.status(202).json({ command: cmd });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  app.post('/api/v1/commands/sleep', auth.requireAdmin, auth.requireCsrf, (req, res) => {
    try {
      const cmd = commands.createCommand({
        targetDeviceId: deviceId,
        commandType: 'SLEEP',
        payload: { mode: 'SLEEP' },
        requestedBy: req.user.username,
      });
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'command.sleep',
        targetType: 'hardware_command',
        targetId: cmd.id,
        details: {},
        ip: req.ip,
      });
      res.status(202).json({ command: cmd });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  app.post('/api/v1/commands/wake', auth.requireAdmin, auth.requireCsrf, (req, res) => {
    try {
      const cmd = commands.createCommand({
        targetDeviceId: deviceId,
        commandType: 'WAKE',
        payload: { targetMode: 'AUTO' },
        requestedBy: req.user.username,
      });
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'command.wake',
        targetType: 'hardware_command',
        targetId: cmd.id,
        details: {},
        ip: req.ip,
      });
      res.status(202).json({ command: cmd });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  // EEPROM / AP configuration variable proposal (never logs or exposes Wi-Fi password)
  app.post('/api/v1/commands/ap-config', auth.requireAdmin, auth.requireCsrf, requireJson, smallJson, (req, res) => {
    try {
      const body = req.body || {};
      const staSsid = String(body.staSsid || '').trim();
      const serverUrl = String(body.serverUrl || '').trim();
      const intervalSec = Number(body.logIntervalSeconds || 180);
      if (!staSsid || staSsid.length > 32) {
        return res.status(400).json({ error: 'staSsid must be 1–32 characters.' });
      }
      if (!serverUrl || !/^https?:\/\/.{3,200}$/i.test(serverUrl)) {
        return res.status(400).json({ error: 'serverUrl must be a valid HTTP(S) URL.' });
      }
      if (!Number.isFinite(intervalSec) || intervalSec < 60 || intervalSec > 300) {
        return res.status(400).json({ error: 'logIntervalSeconds must be between 60 and 300.' });
      }
      // Note: Wi-Fi password is intentionally NOT stored in SQLite or audit logs.
      const safePayload = {
        staSsid,
        serverUrl,
        logIntervalSeconds: Math.round(intervalSec),
        note: 'Wi-Fi password must be configured directly via the ESP AP setup portal (192.168.4.1) and is never persisted in web logs.',
      };
      const cmd = commands.createCommand({
        targetDeviceId: deviceId,
        commandType: 'UPDATE_CONFIG',
        payload: safePayload,
        requestedBy: req.user.username,
      });
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'command.update_config',
        targetType: 'hardware_command',
        targetId: cmd.id,
        details: { staSsid, serverUrl, logIntervalSeconds: safePayload.logIntervalSeconds },
        ip: req.ip,
      });
      res.status(202).json({ command: cmd });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });

  // =========================================================================
  // LOGS, SLEEP HISTORY, ANALYTICS, ALERTS, TESTING SESSIONS (AUTHENTICATED)
  // =========================================================================

  app.get('/api/v1/logs', auth.requireAuth, (req, res) => {
    try {
      const result = logger.queryReadings({
        deviceId,
        source: req.query.source || 'all',
        recordKind: req.query.recordKind || 'all',
        from: req.query.from || null,
        to: req.query.to || null,
        limit: Number(req.query.limit || 200),
        offset: Number(req.query.offset || 0),
        order: req.query.order || 'desc',
      });
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v1/sleep-sessions', auth.requireAuth, (req, res) => {
    try {
      const sessions = commands.listSleepSessions({
        targetDeviceId: deviceId,
        source: req.query.source || 'all',
        from: req.query.from || null,
        to: req.query.to || null,
        limit: Number(req.query.limit || 100),
      });
      res.json({ deviceId, sessions });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v1/analytics', auth.requireAuth, (req, res) => {
    try {
      const data = analytics.analyze({
        targetDeviceId: deviceId,
        source: req.query.source || 'all',
        from: req.query.from || null,
        to: req.query.to || null,
        compareFrom: req.query.compareFrom || null,
        compareTo: req.query.compareTo || null,
        granularity: req.query.granularity || 'hourly',
      });
      res.json(data);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v1/thresholds', auth.requireAuth, (req, res) => {
    res.json({ thresholds: alerts.getThresholds() });
  });

  app.put(
    '/api/v1/thresholds/:metric',
    auth.requireAdmin,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const updated = alerts.updateThreshold(
          req.params.metric,
          req.body || {},
          req.user.username,
        );
        auth.auditLog({
          actor: req.user.username,
          role: req.user.role,
          action: 'threshold.update',
          targetType: 'environmental_threshold',
          targetId: req.params.metric,
          details: updated,
          ip: req.ip,
        });
        res.json({ threshold: updated });
      } catch (error) {
        res.status(400).json({ error: error.message });
      }
    },
  );

  app.get('/api/v1/alerts', auth.requireAuth, (req, res) => {
    res.json({
      alerts: alerts.listAlerts({
        source: req.query.source || 'all',
        status: req.query.status || 'all',
        severity: req.query.severity || 'all',
        limit: Number(req.query.limit || 100),
      }),
    });
  });

  app.post('/api/v1/alerts/:id/ack', auth.requireAdmin, auth.requireCsrf, (req, res) => {
    try {
      const alert = alerts.acknowledgeAlert(req.params.id, req.user.username);
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'alert.acknowledge',
        targetType: 'alert',
        targetId: req.params.id,
        details: {},
        ip: req.ip,
      });
      res.json({ alert });
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  app.post('/api/v1/alerts/:id/resolve', auth.requireAdmin, auth.requireCsrf, (req, res) => {
    try {
      const alert = alerts.resolveAlert(req.params.id, req.user.username);
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'alert.resolve',
        targetType: 'alert',
        targetId: req.params.id,
        details: {},
        ip: req.ip,
      });
      res.json({ alert });
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  app.get('/api/v1/testing-sessions', auth.requireAuth, (req, res) => {
    res.json({
      progress: testing.getProgress(deviceId),
      sessions: testing.listSessions({
        targetDeviceId: deviceId,
        source: req.query.source || 'all',
        limit: Number(req.query.limit || 100),
      }),
    });
  });

  app.post(
    '/api/v1/testing-sessions/start',
    auth.requireAdmin,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const { source = 'hardware', title = '', notes = '', logIntervalSeconds: iv } = req.body || {};
        if (isProduction && source === 'test') {
          return res
            .status(403)
            .json({ error: 'Simulated testing sessions are disabled in production.' });
        }
        const session = testing.startSession({
          targetDeviceId: deviceId,
          source,
          title,
          notes,
          intervalSec: iv || logIntervalSeconds,
          createdBy: req.user.username,
        });
        auth.auditLog({
          actor: req.user.username,
          role: req.user.role,
          action: 'testing_session.start',
          targetType: 'testing_session',
          targetId: session.id,
          details: { source, title: session.title },
          ip: req.ip,
        });
        res.status(201).json({ session, progress: testing.getProgress(deviceId) });
      } catch (error) {
        res.status(error.status || 400).json({ error: error.message });
      }
    },
  );

  app.post(
    '/api/v1/testing-sessions/:id/end',
    auth.requireAdmin,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const { notes = null, status = 'completed' } = req.body || {};
        const session = testing.endSession(req.params.id, { notes, status });
        auth.auditLog({
          actor: req.user.username,
          role: req.user.role,
          action: 'testing_session.end',
          targetType: 'testing_session',
          targetId: session.id,
          details: { status, durationSeconds: session.duration_seconds },
          ip: req.ip,
        });
        res.json({ session, progress: testing.getProgress(deviceId) });
      } catch (error) {
        res.status(error.status || 400).json({ error: error.message });
      }
    },
  );

  // =========================================================================
  // REPORTS: CSV & PDF GENERATION (AUTHENTICATED)
  // =========================================================================

  app.get('/api/v1/reports/csv', auth.requireAuth, (req, res) => {
    const type = req.query.type || 'sensor';
    const source = req.query.source || 'all';
    const from = req.query.from || null;
    const to = req.query.to || null;
    const stamp = new Date(now()).toISOString().slice(0, 10);

    try {
      let csv = '';
      if (type === 'sleep') {
        const sessions = commands.listSleepSessions({
          targetDeviceId: deviceId,
          source,
          from,
          to,
          limit: 1000,
        });
        const header =
          'id,device_id,source,status,sleep_started_at,wake_at,duration_seconds,last_known_pm25,last_known_gas,notes';
        const rows = sessions.map((s) =>
          [
            s.id,
            s.device_id,
            s.source,
            s.status,
            s.sleep_started_at,
            s.wake_at || '',
            s.duration_seconds ?? '',
            s.last_known_pm25 ?? '',
            s.last_known_gas ?? '',
            csvEscape(s.notes || ''),
          ].join(','),
        );
        csv = [header, ...rows].join('\r\n');
      } else if (type === 'testing') {
        const sessions = testing.listSessions({ targetDeviceId: deviceId, source, limit: 500 });
        const header =
          'id,title,source,status,started_at,ended_at,duration_seconds,log_interval_seconds,actual_logs,expected_logs,missing_intervals,notes';
        const rows = sessions.map((s) =>
          [
            s.id,
            csvEscape(s.title),
            s.source,
            s.status,
            s.started_at,
            s.ended_at || '',
            s.duration_seconds,
            s.log_interval_seconds,
            s.actual_logs,
            s.expected_logs,
            s.missing_intervals,
            csvEscape(s.notes || ''),
          ].join(','),
        );
        csv = [header, ...rows].join('\r\n');
      } else {
        const data = logger.queryReadings({
          deviceId,
          source,
          recordKind: req.query.recordKind || 'all',
          from,
          to,
          limit: 2000,
          order: 'asc',
        });
        const header =
          'captured_at,received_at,device_id,source,record_kind,pm25_ug_m3,gas_value,gas_unit,temperature_c,humidity_percent,fan_mode,system_mode';
        const rows = data.readings.map((r) =>
          [
            r.capturedAt,
            r.receivedAt,
            r.deviceId,
            r.source,
            r.recordKind,
            r.pm25 ?? '',
            r.gas.value ?? '',
            r.gas.unit,
            r.temperature ?? '',
            r.humidity ?? '',
            r.fan.mode,
            r.systemMode,
          ].join(','),
        );
        csv = [header, ...rows].join('\r\n');
      }

      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set(
        'Content-Disposition',
        `attachment; filename="pinoyflux-${type}-${source}-${stamp}.csv"`,
      );
      res.send(csv);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/v1/reports/pdf', auth.requireAuth, (req, res) => {
    const type = req.query.type || 'sensor';
    const source = req.query.source || 'all';
    const from = req.query.from || null;
    const to = req.query.to || null;
    const generatedAt = new Date(now()).toISOString();
    const stamp = generatedAt.slice(0, 10);

    try {
      let pdfBuffer;
      if (type === 'sleep') {
        const sessions = commands.listSleepSessions({
          targetDeviceId: deviceId,
          source,
          from,
          to,
          limit: 500,
        });
        pdfBuffer = generateSleepPdf({ sessions, source, from, to, generatedAt });
      } else if (type === 'testing') {
        const sessions = testing.listSessions({
          targetDeviceId: deviceId,
          source,
          limit: 200,
        });
        const progress = testing.getProgress(deviceId);
        pdfBuffer = generateTestingPdf({ sessions, progress, source, generatedAt });
      } else {
        const data = logger.queryReadings({
          deviceId,
          source,
          recordKind: req.query.recordKind || 'all',
          from,
          to,
          limit: 1000,
          order: 'asc',
        });
        const analysis = analytics.analyze({
          targetDeviceId: deviceId,
          source,
          from,
          to,
        });
        pdfBuffer = generateSensorPdf({
          readings: data.readings,
          summary: analysis.summary,
          source,
          from,
          to,
          generatedAt,
        });
      }

      res.set('Content-Type', 'application/pdf');
      res.set(
        'Content-Disposition',
        `attachment; filename="pinoyflux-${type}-report-${source}-${stamp}.pdf"`,
      );
      res.send(pdfBuffer);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // =========================================================================
  // SYNC, BACKUPS, & AUDIT LOGS (PROTECTED)
  // =========================================================================

  app.get('/api/v1/sync/status', auth.requireAuth, (req, res) => {
    res.json(sync.getStatus());
  });

  app.post('/api/v1/sync/trigger', auth.requireAdmin, auth.requireCsrf, async (req, res) => {
    const result = await sync.processBatch(100);
    res.json(result);
  });

  app.post('/api/v1/sync/retry', auth.requireAdmin, auth.requireCsrf, async (req, res) => {
    const requeued = sync.retryFailed();
    const status = await sync.processBatch(100);
    res.json({ ...requeued, status });
  });

  app.get('/api/v1/backups', auth.requireAdmin, (req, res) => {
    res.json({ backups: db.listBackups() });
  });

  app.post('/api/v1/backups', auth.requireAdmin, auth.requireCsrf, (req, res) => {
    try {
      const backup = db.createBackup();
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'db.backup',
        targetType: 'backup',
        targetId: backup.filename,
        details: { sizeBytes: backup.sizeBytes },
        ip: req.ip,
      });
      res.status(201).json({ backup });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post(
    '/api/v1/backups/restore',
    auth.requireAdmin,
    auth.requireCsrf,
    requireJson,
    smallJson,
    (req, res) => {
      try {
        const { filename } = req.body || {};
        const result = db.restoreBackup(filename);
        auth.auditLog({
          actor: req.user.username,
          role: req.user.role,
          action: 'db.restore',
          targetType: 'backup',
          targetId: filename,
          details: result,
          ip: req.ip,
        });
        res.json(result);
      } catch (error) {
        res.status(400).json({ error: error.message });
      }
    },
  );

  app.get('/api/v1/audit-logs', auth.requireAdmin, (req, res) => {
    res.json({ logs: auth.listAuditLogs(Number(req.query.limit || 100)) });
  });

  app.post('/api/v1/maintenance/purge-simulated', auth.requireAdmin, auth.requireCsrf, (req, res) => {
    try {
      const deleted = db.purgeSimulatedData(deviceId);
      auth.auditLog({
        actor: req.user.username,
        role: req.user.role,
        action: 'db.purge_simulated',
        targetType: 'database',
        targetId: deviceId,
        details: deleted,
        ip: req.ip,
      });
      res.json({ ok: true, deleted });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // =========================================================================
  // PROTECTED PAGE ROUTES, STATIC ASSETS & ERROR HANDLER
  // =========================================================================

  app.use('/api', (req, res) =>
    res.status(404).json({ error: 'Unknown API endpoint.' }),
  );

  app.get(['/login', '/login.html'], (req, res) => {
    setNoCache(res);
    if (req.user) {
      return res.redirect(302, '/');
    }
    return res.sendFile(path.join(publicDir, 'login.html'));
  });

  app.get(['/', '/index.html'], (req, res) => {
    setNoCache(res);
    if (!req.user) {
      return res.redirect(302, '/login');
    }
    return res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use(express.static(publicDir, { index: false }));

  // Any other non-asset GET path redirects cleanly based on server-side session state
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    setNoCache(res);
    if (!req.user) {
      return res.redirect(302, '/login');
    }
    return res.redirect(302, '/');
  });

  app.use((error, req, res, next) => {
    if (error.type === 'entity.too.large')
      return res.status(413).json({ error: 'Payload too large.' });
    if (error instanceof SyntaxError)
      return res.status(400).json({ error: 'Malformed JSON.' });
    console.error('Server request failed:', error.message);
    res.status(500).json({ error: 'Server error.' });
  });

  app.locals.services = {
    db,
    supabase,
    sync,
    auth,
    alerts,
    logger,
    commands,
    analytics,
    testing,
  };
  app.locals.close = () => {
    sync.stop();
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    db.close();
  };

  return app;
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8001);
  const host = process.env.HOST || '127.0.0.1';
  const app = createApp();
  const server = app.listen(port, host, () => {
    const displayUrl = `http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`;
    console.log(`Pinoyflux running at ${displayUrl}`);
    const setupInfo = app.locals.services.auth.getSetupBootstrapInfo();
    if (setupInfo.required) {
      console.log('==============================================================');
      console.log(' FIRST-TIME ADMINISTRATOR SETUP REQUIRED');
      console.log(` Open ${displayUrl}/login directly on this local host.`);
      if (setupInfo.fromEnv) {
        console.log(' Enter your configured SETUP_TOKEN from .env to authorize setup.');
      } else if (setupInfo.code) {
        console.log(` One-Time Setup Authorization Code: ${setupInfo.code}`);
      }
      console.log(' Alternatively, run `npm run create-admin` locally in PowerShell.');
      console.log('==============================================================');
    }
  });
  const shutdown = () => {
    server.close(() => {
      app.locals.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp, validateReading };
