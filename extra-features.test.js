'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/index');

const TOKEN = 'extra-features-token-32-chars-minimum!';

test('authorized initial setup, login rate limiting, alerts lifecycle, analytics, testing tracker, and non-academic PDF/CSV reports', async (t) => {
  let now = Date.parse('2026-11-26T08:00:00.000Z');
  const app = createApp({
    token: TOKEN,
    dbPath: ':memory:',
    now: () => now,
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

  // 1. Fresh DB requires authorized initial setup (no hardcoded passwords, setup code required)
  const meBefore = await (await fetch(`${base}/api/v1/auth/me`)).json();
  assert.equal(meBefore.setupRequired, true);
  assert.equal(meBefore.authenticated, false);

  const setupInfo = app.locals.services.auth.getSetupBootstrapInfo();
  assert.ok(setupInfo.required && setupInfo.code);

  const setupRes = await fetch(`${base}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'opsadmin',
      password: 'SecureAdminPassword2026!',
      setupCode: setupInfo.code,
    }),
  });
  assert.equal(setupRes.status, 201);
  const setupJson = await setupRes.json();
  const adminCookie = setupRes.headers.get('set-cookie').split(';')[0];
  const adminCsrf = setupJson.csrfToken;

  const adminGet = (p) => fetch(`${base}${p}`, { headers: { Cookie: adminCookie } });
  const adminPost = (p, body) =>
    fetch(`${base}${p}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'X-CSRF-Token': adminCsrf,
      },
      body: JSON.stringify(body),
    });

  // Second setup attempt must fail with 409
  assert.equal(
    (
      await fetch(`${base}/api/v1/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'hacker',
          password: 'AnotherPassword123!',
          setupCode: setupInfo.code,
        }),
      })
    ).status,
    409,
  );

  // 2. Start genuine hardware testing session & prevent overlap
  const startSess = await adminPost('/api/v1/testing-sessions/start', {
    source: 'hardware',
    title: 'Bench Run 1',
  });
  assert.equal(startSess.status, 201);
  const sessId = (await startSess.json()).session.id;

  const overlap = await adminPost('/api/v1/testing-sessions/start', {
    source: 'hardware',
    title: 'Overlapping Run',
  });
  assert.equal(overlap.status, 409);

  // 3. Ingest 6 hardware readings spaced 180s apart (including spike that triggers alert then recovers)
  const samples = [
    { pm25: 12, tvoc: 120, temp: 26.5, hum: 55 },
    { pm25: 45, tvoc: 620, temp: 27.5, hum: 53 }, // warning
    { pm25: 95, tvoc: 1700, temp: 29.0, hum: 50 }, // critical
    { pm25: 80, tvoc: 1600, temp: 28.5, hum: 51 }, // still critical
    { pm25: 15, tvoc: 140, temp: 27.0, hum: 54 }, // recovered (auto-resolves)
    { pm25: 11, tvoc: 115, temp: 26.8, hum: 55 },
  ];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const r = await fetch(`${base}/api/v1/readings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        schemaVersion: 1,
        deviceId: 'workstation-01',
        source: 'hardware',
        bootId: 'val-run',
        sequence: i + 1,
        capturedAt: new Date(now).toISOString(),
        pm25: s.pm25,
        temperature: s.temp,
        humidity: s.hum,
        gas: { model: 'SGP30', unit: 'ppb', value: s.tvoc },
        fan: { mode: 'AUTO' },
      }),
    });
    assert.equal(r.status, 201);
    now += 180 * 1000;
  }

  // End testing session & verify progress calculation
  const endSess = await adminPost(`/api/v1/testing-sessions/${sessId}/end`, {
    status: 'completed',
  });
  assert.equal(endSess.status, 200);
  const endJson = await endSess.json();
  assert.equal(endJson.session.actual_logs, 6);
  assert.equal(endJson.progress.genuineHardwareHours, 0.3);
  assert.equal(endJson.progress.simulatedHours, 0);

  // 4. Verify Alerts were created and auto-resolved on recovery
  const alertsRes = await (await adminGet('/api/v1/alerts?status=all')).json();
  const pmAlert = alertsRes.alerts.find((a) => a.metric === 'pm25' && a.category === 'threshold');
  assert.ok(pmAlert);
  assert.equal(pmAlert.severity, 'critical');
  assert.equal(pmAlert.status, 'resolved');
  assert.ok(pmAlert.duration_seconds > 0);

  // 5. Verify Environmental Analytics (summary, exceedances, Pearson correlation)
  const analyticsRes = await (await adminGet('/api/v1/analytics?source=hardware')).json();
  assert.equal(analyticsRes.totalSamples, 6);
  assert.equal(analyticsRes.insufficientData, false);
  assert.equal(analyticsRes.summary.pm25.max, 95);
  assert.ok(analyticsRes.exceedances.pm25.criticalCount >= 2);
  const pmTvocCorr = analyticsRes.correlations.find((c) => c.id === 'pm25_vs_tvoc');
  assert.equal(pmTvocCorr.status, 'computed');
  assert.ok(pmTvocCorr.pearsonR > 0.9);

  // 6. Verify PDF generation (sensor, sleep, testing) returns valid non-academic PDF 1.4 binaries
  for (const type of ['sensor', 'sleep', 'testing']) {
    const pdfRes = await adminGet(`/api/v1/reports/pdf?type=${type}&source=hardware`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    const buf = Buffer.from(await pdfRes.arrayBuffer());
    const text = buf.toString('latin1');
    assert.equal(buf.subarray(0, 8).toString('latin1'), '%PDF-1.4');
    assert.ok(text.includes('%%EOF'));
    assert.ok(text.includes('PINOYFLUX'));
    assert.equal(/Pampanga|CpE\s*414|University|Examination/i.test(text), false);
  }

  // 7. Verify CSV report export
  const csvRes = await adminGet('/api/v1/reports/csv?type=sensor&source=hardware');
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.match(csvText, /^captured_at,received_at,device_id/);
  assert.match(csvText, /hardware,periodic,95/);

  // 8. Verify login rate limiting blocks brute-force after 10 failures
  for (let i = 0; i < 10; i++) {
    const bad = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'opsadmin', password: 'wrong-password' }),
    });
    assert.equal(bad.status, 401);
  }
  const blocked = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'opsadmin', password: 'SecureAdminPassword2026!' }),
  });
  assert.equal(blocked.status, 429);
});
