'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/index');

const TOKEN = 'db-sync-integration-token-32-chars-min';

function tmpDbPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinoyflux-db-'));
  return { dir, file: path.join(dir, `${name}.sqlite`) };
}

async function loginAs(base, username, password) {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return { cookie, csrfToken: body.csrfToken };
}

test('SQLite persists readings across server restarts, enforces 180s periodic logging, and supports backup/restore', async (t) => {
  const { dir, file } = tmpDbPath('persist');

  let now = Date.parse('2026-11-26T10:00:00.000Z');
  const app1 = createApp({
    token: TOKEN,
    dbPath: file,
    now: () => now,
    logIntervalSeconds: 180,
    adminUsername: 'admin',
    adminPassword: 'AdminPassword123!',
    enableMonitor: false,
    syncIntervalMs: 0,
  });
  const srv1 = app1.listen(0, '127.0.0.1');
  await new Promise((r) => srv1.once('listening', r));
  let srv1Closed = false;
  t.after(() => {
    if (!srv1Closed) {
      srv1.closeAllConnections();
      srv1.close();
      app1.locals.close();
    }
  });
  const base1 = `http://127.0.0.1:${srv1.address().port}`;

  const postReading = (base, seq, overrides = {}) =>
    fetch(`${base}/api/v1/readings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        schemaVersion: 1,
        deviceId: 'workstation-01',
        source: 'hardware',
        bootId: 'boot-persist',
        sequence: seq,
        capturedAt: new Date(now).toISOString(),
        pm25: 18.5,
        temperature: 27.2,
        humidity: 54.1,
        gas: { model: 'SGP30', unit: 'ppb', value: 120 },
        fan: { mode: 'AUTO' },
        ...overrides,
      }),
    });

  // 1st reading -> marked 'periodic'
  const r1 = await (await postReading(base1, 1)).json();
  assert.equal(r1.recordKind, 'periodic');

  // 60s later -> marked 'live' (under 180s interval)
  now += 60 * 1000;
  const r2 = await (await postReading(base1, 2, { pm25: 22.0 })).json();
  assert.equal(r2.recordKind, 'live');

  // 180s after r1 -> marked 'periodic'
  now += 120 * 1000;
  const r3 = await (await postReading(base1, 3, { pm25: 25.0 })).json();
  assert.equal(r3.recordKind, 'periodic');

  // Buffered offline batch ingestion with older timestamps & duplicate handling
  const batchRes = await fetch(`${base1}/api/v1/readings/batch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      readings: [
        {
          schemaVersion: 1,
          deviceId: 'workstation-01',
          source: 'hardware',
          bootId: 'boot-offline',
          sequence: 1,
          capturedAt: '2026-11-26T09:50:00.000Z',
          pm25: 14,
          temperature: 26,
          humidity: 50,
          gas: { model: 'SGP30', unit: 'ppb', value: 90 },
          fan: { mode: 'AUTO' },
        },
        {
          schemaVersion: 1,
          deviceId: 'workstation-01',
          source: 'hardware',
          bootId: 'boot-persist',
          sequence: 1,
          capturedAt: '2026-11-26T10:00:00.000Z',
          pm25: 18.5,
          temperature: 27.2,
          humidity: 54.1,
          gas: { model: 'SGP30', unit: 'ppb', value: 120 },
          fan: { mode: 'AUTO' },
        },
      ],
    }),
  });
  const batchJson = await batchRes.json();
  assert.equal(batchRes.status, 201);
  assert.equal(batchJson.acceptedCount, 1);
  assert.equal(batchJson.duplicateCount, 1);

  // Create SQLite backup before restart and test restore later
  const backupDir = path.join(dir, 'backups');
  const backup = app1.locals.services.db.createBackup(backupDir);
  assert.ok(fs.existsSync(backup.path));

  srv1Closed = true;
  srv1.closeAllConnections();
  await new Promise((r) => srv1.close(r));
  app1.locals.close();

  // Restart server against the SAME SQLite file
  const app2 = createApp({
    token: TOKEN,
    dbPath: file,
    now: () => now,
    enableMonitor: false,
    syncIntervalMs: 0,
  });
  const srv2 = app2.listen(0, '127.0.0.1');
  await new Promise((r) => srv2.once('listening', r));
  t.after(() => {
    srv2.closeAllConnections();
    srv2.close();
    app2.locals.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base2 = `http://127.0.0.1:${srv2.address().port}`;

  // User account persisted across restart too!
  const { cookie } = await loginAs(base2, 'admin', 'AdminPassword123!');
  const authGet = (p) => fetch(`${base2}${p}`, { headers: { Cookie: cookie } });

  const logs = await (await authGet('/api/v1/logs?recordKind=logged')).json();
  assert.equal(logs.total, 3); // 2 periodic + 1 buffered survived restart
  const allLogs = await (await authGet('/api/v1/logs')).json();
  assert.equal(allLogs.total, 4);

  // Duplicate after restart is still rejected with 409
  const dupAfterRestart = await postReading(base2, 3);
  assert.equal(dupAfterRestart.status, 409);

  // Add another reading, then restore the earlier backup and verify rollback + pre-restore snapshot
  now += 180 * 1000;
  assert.equal((await postReading(base2, 4, { pm25: 99 })).status, 201);
  assert.equal((await (await authGet('/api/v1/logs')).json()).total, 5);

  const restoreRes = app2.locals.services.db.restoreBackup(backup.filename, backupDir);
  assert.equal(restoreRes.restoredFrom, backup.filename);
  assert.ok(restoreRes.preRestoreBackup);

  // Restoring a pre-login snapshot invalidates post-backup sessions; re-authenticate cleanly
  const restoredAuth = await loginAs(base2, 'admin', 'AdminPassword123!');
  const authGetRestored = (p) =>
    fetch(`${base2}${p}`, { headers: { Cookie: restoredAuth.cookie } });
  assert.equal((await (await authGetRestored('/api/v1/logs')).json()).total, 4);

  // Health check reports healthy SQLite and safe unconfigured Supabase
  const health = await (await authGetRestored('/api/v1/health')).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.sqlite.status, 'healthy');
  assert.equal(health.sync.configured, false);
});

test('offline-to-online Supabase sync queues during outage, recovers after reconnect, and syncs updated sleep sessions', async (t) => {
  let now = Date.parse('2026-11-26T12:00:00.000Z');
  let cloudOnline = false;
  const syncedPayloads = [];

  const mockSupabaseFetch = async (url, init) => {
    if (!cloudOnline) {
      throw new Error('Simulated internet outage');
    }
    if (init.method === 'POST') {
      const table = new URL(url).pathname.split('/').pop();
      syncedPayloads.push({ table, rows: JSON.parse(init.body) });
    }
    return {
      ok: true,
      status: 201,
      async text() {
        return '';
      },
    };
  };

  const app = createApp({
    token: TOKEN,
    dbPath: ':memory:',
    now: () => now,
    supabaseUrl: 'https://demo-project.supabase.co',
    supabaseServiceRoleKey: 'service-role-test-key',
    supabaseFetch: mockSupabaseFetch,
    adminUsername: 'admin',
    adminPassword: 'StrongPassword123!',
    syncIntervalMs: 0,
    enableMonitor: false,
  });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
    app.locals.close();
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  // Ingest reading while cloud is offline
  const rRes = await fetch(`${base}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'hardware',
      bootId: 'sync-boot',
      sequence: 1,
      capturedAt: new Date(now).toISOString(),
      pm25: 15,
      temperature: 27,
      humidity: 55,
      gas: { model: 'SGP30', unit: 'ppb', value: 110 },
      fan: { mode: 'AUTO' },
    }),
  });
  assert.equal(rRes.status, 201);

  // Attempt sync during outage -> stays queued with backoff error
  await app.locals.services.sync.processBatch();
  const offlineSync = app.locals.services.sync.getStatus();
  assert.ok(offlineSync.pendingCount >= 1);
  assert.equal(offlineSync.cloud.connected, false);

  // Internet returns -> advance past backoff and sync
  cloudOnline = true;
  now += 10000;
  await app.locals.services.sync.processBatch();
  const onlineSync = app.locals.services.sync.getStatus();
  assert.equal(onlineSync.pendingCount, 0);
  assert.equal(onlineSync.cloud.connected, true);
  assert.ok(onlineSync.lastSuccessfulSyncAt);
  assert.ok(syncedPayloads.some((p) => p.table === 'sensor_readings'));

  // Create and complete a sleep session -> updated row MUST re-queue and sync completed wake_at & duration
  const sleepCmd = app.locals.services.commands.createCommand({
    commandType: 'SLEEP',
    payload: { mode: 'SLEEP' },
    requestedBy: 'admin',
  });
  app.locals.services.commands.acknowledgeCommand({
    commandId: sleepCmd.id,
    source: 'hardware',
    status: 'ok',
    reportedMode: 'SLEEP',
    reportedMcuState: 'asleep',
  });
  await app.locals.services.sync.processBatch();

  now += 120000; // 2 minutes asleep
  const wakeCmd = app.locals.services.commands.createCommand({
    commandType: 'WAKE',
    payload: { targetMode: 'AUTO' },
    requestedBy: 'admin',
  });
  app.locals.services.commands.acknowledgeCommand({
    commandId: wakeCmd.id,
    source: 'hardware',
    status: 'ok',
    reportedMode: 'AUTO',
    reportedMcuState: 'awake',
  });
  await app.locals.services.sync.processBatch();

  const sleepSyncs = syncedPayloads.filter((p) => p.table === 'sleep_sessions');
  const lastSleepSync = sleepSyncs[sleepSyncs.length - 1].rows[0];
  assert.equal(lastSleepSync.status, 'completed');
  assert.equal(lastSleepSync.duration_seconds, 120);
  assert.ok(lastSleepSync.wake_at);
});
