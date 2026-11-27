'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/index');
const { createVirtualDevice } = require('../tools/virtual-device');

const HW_TOKEN = 'modes-sim-hardware-token-32-chars-ok!';
const SIM_TOKEN = 'modes-sim-isolated-token-32-chars-ok!';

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

test('full bidirectional AUTO, MAINTENANCE (sensor check & manual fan), SLEEP/WAKE, timeout, and duplicate ACK with virtual device', async (t) => {
  let now = Date.now();
  const app = createApp({
    token: HW_TOKEN,
    simulatorToken: SIM_TOKEN,
    enableDevSimulator: true,
    dbPath: ':memory:',
    now: () => now,
    adminUsername: 'admin',
    adminPassword: 'AdminPassword123!',
    viewerUsername: 'viewer',
    viewerPassword: 'ViewerPassword123!',
    commandTtlMs: 10000,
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

  // Unauthorized & viewer cannot issue hardware commands
  assert.equal(
    (await fetch(`${base}/api/v1/commands/sleep`, { method: 'POST' })).status,
    401,
  );
  const viewer = await loginAs(base, 'viewer', 'ViewerPassword123!');
  assert.equal(
    (
      await fetch(`${base}/api/v1/commands/sleep`, {
        method: 'POST',
        headers: { Cookie: viewer.cookie, 'X-CSRF-Token': viewer.csrfToken },
      })
    ).status,
    403,
  );

  const admin = await loginAs(base, 'admin', 'AdminPassword123!');
  const adminGet = (p) => fetch(`${base}${p}`, { headers: { Cookie: admin.cookie } });
  const adminPost = (p, body) =>
    fetch(`${base}${p}`, {
      method: 'POST',
      headers: {
        Cookie: admin.cookie,
        'X-CSRF-Token': admin.csrfToken,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  // Virtual device connects using its isolated SIMULATOR_TOKEN
  const sim = createVirtualDevice({
    token: SIM_TOKEN,
    serverUrl: base,
    log: () => {},
  });
  await sim.sendHeartbeatAndProcessCommands();
  await sim.sendReading();

  // Simulator token must NEVER be allowed to spoof source="hardware"
  const spoofRes = await fetch(`${base}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SIM_TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'hardware',
      bootId: 'spoof-attempt',
      sequence: 1,
      capturedAt: new Date(now).toISOString(),
      pm25: 10,
      temperature: 27,
      humidity: 50,
      gas: { model: 'SGP30', unit: 'ppb', value: 100 },
      fan: { mode: 'AUTO' },
    }),
  });
  assert.equal(spoofRes.status, 403);

  let status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.espConnected, true);
  assert.equal(status.device.confirmedMode, 'AUTO');
  assert.equal(status.device.sourceType, 'test');

  // Manual fan override MUST be rejected in AUTO mode
  assert.equal((await adminPost('/api/v1/commands/fan', { fanMode: 'MAX' })).status, 409);

  // Switch to MAINTENANCE -> pending until virtual device ACKs
  const maintRes = await adminPost('/api/v1/commands/mode', { mode: 'MAINTENANCE' });
  assert.equal(maintRes.status, 202);
  status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.requestedMode, 'MAINTENANCE');
  assert.equal(status.device.confirmedMode, 'AUTO');

  await sim.sendHeartbeatAndProcessCommands();
  status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.confirmedMode, 'MAINTENANCE');

  // On-demand sensor check in MAINTENANCE mode
  const checkRes = await adminPost('/api/v1/commands/sensor-check', { sensor: 'pm25' });
  assert.equal(checkRes.status, 202);
  await sim.sendHeartbeatAndProcessCommands();
  const cmds = await (await adminGet('/api/v1/commands')).json();
  const checkCmd = cmds.commands.find((c) => c.commandType === 'SENSOR_CHECK');
  assert.equal(checkCmd.status, 'acknowledged');
  assert.equal(checkCmd.acknowledgment.source, 'test');
  assert.equal(checkCmd.acknowledgment.result.simulated, true);

  // Manual fan command now succeeds in MAINTENANCE mode
  const fanRes = await adminPost('/api/v1/commands/fan', { fanMode: 'MAX' });
  assert.equal(fanRes.status, 202);
  await sim.sendHeartbeatAndProcessCommands();
  status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.confirmedFanMode, 'MAX');

  // Command failure simulation
  sim.setValues({ failNextCommand: true });
  const failFan = await (await adminPost('/api/v1/commands/fan', { fanMode: 'LOW' })).json();
  await sim.sendHeartbeatAndProcessCommands();
  const cmdsAfterFail = await (await adminGet('/api/v1/commands')).json();
  const failedCmd = cmdsAfterFail.commands.find((c) => c.id === failFan.command.id);
  assert.equal(failedCmd.status, 'failed');
  status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.confirmedFanMode, 'MAX');

  // Command timeout simulation
  sim.setValues({ timeoutNextCommand: true });
  const timeoutFan = await (await adminPost('/api/v1/commands/fan', { fanMode: 'OFF' })).json();
  await sim.sendHeartbeatAndProcessCommands();
  now += 15000;
  const cmdsAfterTimeout = await (await adminGet('/api/v1/commands')).json();
  const timedOutCmd = cmdsAfterTimeout.commands.find((c) => c.id === timeoutFan.command.id);
  assert.equal(timedOutCmd.status, 'timeout');

  // SLEEP & WAKE lifecycle with DB-backed sleep session duration
  const sleepRes = await adminPost('/api/v1/commands/sleep');
  assert.equal(sleepRes.status, 202);
  await sim.sendHeartbeatAndProcessCommands();
  status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.confirmedMode, 'SLEEP');
  assert.equal(status.device.mcuPowerState, 'asleep');

  // Virtual device skips readings while asleep
  const skipped = await sim.sendReading();
  assert.equal(skipped.skipped, true);

  // Duplicate ACK is handled idempotently
  const dupAck = await fetch(
    `${base}/api/v1/device/commands/${(await sleepRes.json()).command.id}/ack`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SIM_TOKEN}` },
      body: JSON.stringify({ source: 'test', status: 'ok', reportedMode: 'SLEEP' }),
    },
  );
  assert.equal((await dupAck.json()).duplicate, true);

  // Advance clock 5 minutes and send WAKE
  now += 300000;
  const wakeRes = await adminPost('/api/v1/commands/wake');
  assert.equal(wakeRes.status, 202);
  await sim.sendHeartbeatAndProcessCommands();

  status = await (await adminGet('/api/v1/device/status')).json();
  assert.equal(status.device.confirmedMode, 'AUTO');
  assert.equal(status.device.mcuPowerState, 'awake');

  const sleepHist = await (await adminGet('/api/v1/sleep-sessions?source=test')).json();
  assert.equal(sleepHist.sessions.length, 1);
  assert.equal(sleepHist.sessions[0].status, 'completed');
  assert.ok(sleepHist.sessions[0].duration_seconds >= 0);
});

test('production mode and disabled ENABLE_DEV_SIMULATOR block virtual simulator', async (t) => {
  assert.throws(
    () => createVirtualDevice({ token: SIM_TOKEN, nodeEnv: 'production' }),
    /disabled in production/,
  );
  assert.throws(
    () => createVirtualDevice({ token: SIM_TOKEN, enforceEnableFlag: true, enableDevSimulator: false }),
    /ENABLE_DEV_SIMULATOR=true/,
  );

  // Production blocks simulator even if enableDevSimulator is true
  const prodApp = createApp({
    token: HW_TOKEN,
    dbPath: ':memory:',
    nodeEnv: 'production',
    enableDevSimulator: true,
    syncIntervalMs: 0,
    enableMonitor: false,
  });
  const prodSrv = prodApp.listen(0, '127.0.0.1');
  await new Promise((r) => prodSrv.once('listening', r));
  t.after(() => {
    prodSrv.closeAllConnections();
    prodSrv.close();
    prodApp.locals.close();
  });
  const prodBase = `http://127.0.0.1:${prodSrv.address().port}`;
  const prodRes = await fetch(`${prodBase}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${HW_TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'test',
      bootId: 'prod-block',
      sequence: 1,
      capturedAt: new Date().toISOString(),
      pm25: 10,
      temperature: 27,
      humidity: 50,
      gas: { model: 'SGP30', unit: 'ppb', value: 100 },
      fan: { mode: 'AUTO' },
    }),
  });
  assert.equal(prodRes.status, 403);

  // Non-production with ENABLE_DEV_SIMULATOR=false also blocks source="test"
  const devDisabledApp = createApp({
    token: HW_TOKEN,
    dbPath: ':memory:',
    nodeEnv: 'development',
    enableDevSimulator: false,
    syncIntervalMs: 0,
    enableMonitor: false,
  });
  const devSrv = devDisabledApp.listen(0, '127.0.0.1');
  await new Promise((r) => devSrv.once('listening', r));
  t.after(() => {
    devSrv.closeAllConnections();
    devSrv.close();
    devDisabledApp.locals.close();
  });
  const devBase = `http://127.0.0.1:${devSrv.address().port}`;
  const devRes = await fetch(`${devBase}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${HW_TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'test',
      bootId: 'dev-disabled-block',
      sequence: 1,
      capturedAt: new Date().toISOString(),
      pm25: 10,
      temperature: 27,
      humidity: 50,
      gas: { model: 'SGP30', unit: 'ppb', value: 100 },
      fan: { mode: 'AUTO' },
    }),
  });
  assert.equal(devRes.status, 403);
});
