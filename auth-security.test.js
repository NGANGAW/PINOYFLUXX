'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/index');

const TOKEN = 'auth-security-regression-token-32ch!';

async function login(base, username, password) {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  const cookieHeader = res.headers.get('set-cookie') || '';
  const sessionCookie = cookieHeader.split(';')[0];
  return { status: res.status, body, sessionCookie, setCookie: cookieHeader };
}

test('mandatory dedicated login page, server-side dashboard protection, API auth gating, session expiry, logout, CSRF, and Viewer RBAC', async (t) => {
  let now = Date.parse('2026-11-27T01:00:00.000Z');
  const app = createApp({
    token: TOKEN,
    dbPath: ':memory:',
    now: () => now,
    sessionTtlHours: 1,
    adminUsername: 'admin',
    adminPassword: 'AdminStrongPassword!1',
    viewerUsername: 'viewer',
    viewerPassword: 'ViewerStrongPassword!1',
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

  // 1. Unauthenticated visitors to /, /index.html, and arbitrary dashboard paths redirect to /login with no-store
  for (const route of ['/', '/index.html', '/dashboard', '/overview', '/settings']) {
    const res = await fetch(`${base}${route}`, { redirect: 'manual' });
    assert.equal(res.status, 302, `Expected 302 redirect on ${route}`);
    assert.equal(res.headers.get('location'), '/login');
    assert.match(res.headers.get('cache-control') || '', /no-store/);
  }

  // 2. /login serves the dedicated login page (no dashboard shell or welcome gate)
  const loginPage = await fetch(`${base}/login`);
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.headers.get('cache-control') || '', /no-store/);
  const loginHtml = await loginPage.text();
  assert.match(loginHtml, /Sign in/);
  assert.match(loginHtml, /id="login-form"/);
  assert.equal(loginHtml.includes('id="dashboard"'), false);
  assert.equal(loginHtml.includes('id="welcome"'), false);

  // 3. Direct unauthenticated monitoring, analytics, report, and admin API calls all return 401
  const protectedGets = [
    '/api/v1/readings',
    '/api/v1/history',
    '/api/v1/health',
    '/api/v1/device/status',
    '/api/v1/commands',
    '/api/v1/mode-history',
    '/api/v1/logs',
    '/api/v1/sleep-sessions',
    '/api/v1/analytics',
    '/api/v1/thresholds',
    '/api/v1/alerts',
    '/api/v1/testing-sessions',
    '/api/v1/reports/csv?type=sensor',
    '/api/v1/reports/pdf?type=sensor',
    '/api/v1/sync/status',
    '/api/v1/auth/users',
    '/api/v1/backups',
    '/api/v1/audit-logs',
  ];
  for (const endpoint of protectedGets) {
    const r = await fetch(`${base}${endpoint}`);
    assert.equal(r.status, 401, `Expected 401 on unauthenticated GET ${endpoint}`);
  }

  // 4. Hardware device ingestion remains independent of browser login sessions
  const hwPost = await fetch(`${base}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'hardware',
      bootId: 'hw-boot-1',
      sequence: 1,
      capturedAt: new Date(now).toISOString(),
      pm25: 14,
      temperature: 27,
      humidity: 52,
      gas: { model: 'SGP30', unit: 'ppb', value: 105 },
      fan: { mode: 'AUTO' },
    }),
  });
  assert.equal(hwPost.status, 201);

  // 5. Invalid credentials return 401
  const badLogin = await login(base, 'admin', 'WrongPassword999!');
  assert.equal(badLogin.status, 401);

  // 6. Valid Viewer login accesses dashboard, monitoring APIs, and reports, but is blocked from admin controls
  const viewer = await login(base, 'viewer', 'ViewerStrongPassword!1');
  assert.equal(viewer.status, 200);
  assert.equal(viewer.body.user.role, 'viewer');
  assert.ok(viewer.body.csrfToken);

  const viewerDash = await fetch(`${base}/`, {
    headers: { Cookie: viewer.sessionCookie },
    redirect: 'manual',
  });
  assert.equal(viewerDash.status, 200);
  assert.match(viewerDash.headers.get('cache-control') || '', /no-store/);
  const dashHtml = await viewerDash.text();
  assert.match(dashHtml, /id="dashboard"/);

  // Authenticated visitor hitting /login redirects to /
  const loginWhenAuthed = await fetch(`${base}/login`, {
    headers: { Cookie: viewer.sessionCookie },
    redirect: 'manual',
  });
  assert.equal(loginWhenAuthed.status, 302);
  assert.equal(loginWhenAuthed.headers.get('location'), '/');

  // Viewer can read monitoring data & download reports
  assert.equal(
    (await fetch(`${base}/api/v1/readings`, { headers: { Cookie: viewer.sessionCookie } })).status,
    200,
  );
  assert.equal(
    (await fetch(`${base}/api/v1/reports/pdf?type=sensor`, { headers: { Cookie: viewer.sessionCookie } })).status,
    200,
  );

  // Viewer cannot call admin endpoints (hardware commands, thresholds, backups, users)
  assert.equal(
    (
      await fetch(`${base}/api/v1/commands/mode`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: viewer.sessionCookie,
          'X-CSRF-Token': viewer.body.csrfToken,
        },
        body: JSON.stringify({ mode: 'MAINTENANCE' }),
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`${base}/api/v1/backups`, { headers: { Cookie: viewer.sessionCookie } })).status,
    403,
  );

  // 7. Admin state-changing requests enforce CSRF token & same-origin protection
  const admin = await login(base, 'admin', 'AdminStrongPassword!1');
  assert.equal(admin.status, 200);

  // Missing CSRF token -> 403
  assert.equal(
    (
      await fetch(`${base}/api/v1/commands/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.sessionCookie },
        body: JSON.stringify({ mode: 'MAINTENANCE' }),
      })
    ).status,
    403,
  );

  // Cross-origin Origin header -> 403
  assert.equal(
    (
      await fetch(`${base}/api/v1/commands/mode`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.sessionCookie,
          'X-CSRF-Token': admin.body.csrfToken,
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ mode: 'MAINTENANCE' }),
      })
    ).status,
    403,
  );

  // Valid CSRF token -> 202
  assert.equal(
    (
      await fetch(`${base}/api/v1/commands/mode`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.sessionCookie,
          'X-CSRF-Token': admin.body.csrfToken,
        },
        body: JSON.stringify({ mode: 'MAINTENANCE' }),
      })
    ).status,
    202,
  );

  // 8. Logout invalidates session server-side immediately
  const logoutRes = await fetch(`${base}/api/v1/auth/logout`, {
    method: 'POST',
    headers: { Cookie: admin.sessionCookie, 'X-CSRF-Token': admin.body.csrfToken },
  });
  assert.equal(logoutRes.status, 200);
  assert.equal(
    (await fetch(`${base}/api/v1/readings`, { headers: { Cookie: admin.sessionCookie } })).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${base}/`, {
        headers: { Cookie: admin.sessionCookie },
        redirect: 'manual',
      })
    ).status,
    302,
  );

  // 9. Expired session is rejected and redirects to /login
  now += 2 * 3600 * 1000; // past 1h TTL for viewer session
  assert.equal(
    (await fetch(`${base}/api/v1/readings`, { headers: { Cookie: viewer.sessionCookie } })).status,
    401,
  );
  const expiredDash = await fetch(`${base}/`, {
    headers: { Cookie: viewer.sessionCookie },
    redirect: 'manual',
  });
  assert.equal(expiredDash.status, 302);
  assert.equal(expiredDash.headers.get('location'), '/login');
});

test('first-time administrator setup blocks Cloudflare Tunnel / reverse-proxy requests and invalid setup codes', async (t) => {
  const app = createApp({
    token: TOKEN,
    dbPath: ':memory:',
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
  const setupInfo = app.locals.services.auth.getSetupBootstrapInfo();
  assert.ok(setupInfo.required && setupInfo.code);

  // Request missing setup code -> 403
  const noCode = await fetch(`${base}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'StrongPassword2026!' }),
  });
  assert.equal(noCode.status, 403);

  // Request arriving through Cloudflare Tunnel / loopback reverse proxy -> 403 even with valid code!
  const proxied = await fetch(`${base}/api/v1/auth/setup`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.42',
      'X-Forwarded-For': '203.0.113.42',
    },
    body: JSON.stringify({
      username: 'admin',
      password: 'StrongPassword2026!',
      setupCode: setupInfo.code,
    }),
  });
  assert.equal(proxied.status, 403);

  // /api/v1/auth/me flags setupBlockedByProxy when tunnel headers are present
  const proxiedMe = await (
    await fetch(`${base}/api/v1/auth/me`, {
      headers: { 'CF-Connecting-IP': '203.0.113.42' },
    })
  ).json();
  assert.equal(proxiedMe.setupRequired, true);
  assert.equal(proxiedMe.setupBlockedByProxy, true);

  // Direct local host request with valid one-time setup code -> 201
  const okSetup = await fetch(`${base}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'StrongPassword2026!',
      setupCode: setupInfo.code,
    }),
  });
  assert.equal(okSetup.status, 201);
  assert.equal(app.locals.services.auth.getSetupBootstrapInfo().required, false);
  assert.equal(app.locals.services.auth.getSetupBootstrapInfo().code, null);
});

test('password change, user enable/disable guards, and simulated data purge preserve genuine hardware records', async (t) => {
  const SIM_TOKEN = 'isolated-simulator-token-32-chars!!';
  const now = Date.parse('2026-11-27T02:00:00.000Z');
  const app = createApp({
    token: TOKEN,
    simulatorToken: SIM_TOKEN,
    enableDevSimulator: true,
    dbPath: ':memory:',
    now: () => now,
    adminUsername: 'admin',
    adminPassword: 'AdminStrongPassword!1',
    viewerUsername: 'viewer',
    viewerPassword: 'ViewerStrongPassword!1',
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

  // Sign in Admin and two Viewer sessions
  const admin = await login(base, 'admin', 'AdminStrongPassword!1');
  const viewer1 = await login(base, 'viewer', 'ViewerStrongPassword!1');
  const viewer2 = await login(base, 'viewer', 'ViewerStrongPassword!1');
  assert.equal(admin.status, 200);
  assert.equal(viewer1.status, 200);
  assert.equal(viewer2.status, 200);

  // 1. Change Password: wrong current password -> 400
  const badChange = await fetch(`${base}/api/v1/auth/change-password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: viewer1.sessionCookie,
      'X-CSRF-Token': viewer1.body.csrfToken,
    },
    body: JSON.stringify({
      currentPassword: 'WrongPassword!',
      newPassword: 'ViewerNewPassword!2',
    }),
  });
  assert.equal(badChange.status, 400);

  // Valid password change by Viewer -> 200, keeps viewer1 alive, revokes viewer2
  const okChange = await fetch(`${base}/api/v1/auth/change-password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: viewer1.sessionCookie,
      'X-CSRF-Token': viewer1.body.csrfToken,
    },
    body: JSON.stringify({
      currentPassword: 'ViewerStrongPassword!1',
      newPassword: 'ViewerNewPassword!2',
    }),
  });
  assert.equal(okChange.status, 200);
  assert.equal(
    (await fetch(`${base}/api/v1/readings`, { headers: { Cookie: viewer1.sessionCookie } })).status,
    200,
  );
  assert.equal(
    (await fetch(`${base}/api/v1/readings`, { headers: { Cookie: viewer2.sessionCookie } })).status,
    401,
  );
  assert.equal((await login(base, 'viewer', 'ViewerStrongPassword!1')).status, 401);
  assert.equal((await login(base, 'viewer', 'ViewerNewPassword!2')).status, 200);

  // 2. User enable/disable guards
  const usersRes = await (
    await fetch(`${base}/api/v1/auth/users`, { headers: { Cookie: admin.sessionCookie } })
  ).json();
  const adminRow = usersRes.users.find((u) => u.username === 'admin');
  const viewerRow = usersRes.users.find((u) => u.username === 'viewer');

  // Viewer cannot toggle user status -> 403
  assert.equal(
    (
      await fetch(`${base}/api/v1/auth/users/${viewerRow.id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: viewer1.sessionCookie,
          'X-CSRF-Token': viewer1.body.csrfToken,
        },
        body: JSON.stringify({ active: false }),
      })
    ).status,
    403,
  );

  // Admin cannot disable self -> 409
  assert.equal(
    (
      await fetch(`${base}/api/v1/auth/users/${adminRow.id}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.sessionCookie,
          'X-CSRF-Token': admin.body.csrfToken,
        },
        body: JSON.stringify({ active: false }),
      })
    ).status,
    409,
  );

  // Admin disables Viewer -> 200; viewer1 immediately invalidated & login blocked
  const disableViewer = await fetch(`${base}/api/v1/auth/users/${viewerRow.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: admin.sessionCookie,
      'X-CSRF-Token': admin.body.csrfToken,
    },
    body: JSON.stringify({ active: false }),
  });
  assert.equal(disableViewer.status, 200);
  assert.equal(
    (await fetch(`${base}/api/v1/readings`, { headers: { Cookie: viewer1.sessionCookie } })).status,
    401,
  );
  assert.equal((await login(base, 'viewer', 'ViewerNewPassword!2')).status, 401);

  // Admin re-enables Viewer -> 200; Viewer can log in again
  const enableViewer = await fetch(`${base}/api/v1/auth/users/${viewerRow.id}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: admin.sessionCookie,
      'X-CSRF-Token': admin.body.csrfToken,
    },
    body: JSON.stringify({ active: true }),
  });
  assert.equal(enableViewer.status, 200);
  const viewerReauthed = await login(base, 'viewer', 'ViewerNewPassword!2');
  assert.equal(viewerReauthed.status, 200);

  // 3. Purge simulated data preserves genuine hardware rows & users
  const hwPost = await fetch(`${base}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'hardware',
      bootId: 'hw-real-1',
      sequence: 1,
      capturedAt: new Date(now).toISOString(),
      pm25: 18,
      temperature: 26.5,
      humidity: 50,
      gas: { model: 'SGP30', unit: 'ppb', value: 90 },
      fan: { mode: 'AUTO' },
    }),
  });
  assert.equal(hwPost.status, 201);

  const simPost = await fetch(`${base}/api/v1/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SIM_TOKEN}` },
    body: JSON.stringify({
      schemaVersion: 1,
      deviceId: 'workstation-01',
      source: 'test',
      bootId: 'sim-boot-1',
      sequence: 1,
      capturedAt: new Date(now).toISOString(),
      pm25: 95,
      temperature: 32,
      humidity: 60,
      gas: { model: 'SGP30', unit: 'ppb', value: 650 },
      fan: { mode: 'MAX' },
    }),
  });
  assert.equal(simPost.status, 201);

  // Viewer blocked from purging -> 403
  assert.equal(
    (
      await fetch(`${base}/api/v1/maintenance/purge-simulated`, {
        method: 'POST',
        headers: {
          Cookie: viewerReauthed.sessionCookie,
          'X-CSRF-Token': viewerReauthed.body.csrfToken,
        },
      })
    ).status,
    403,
  );

  // Admin purges simulated data -> removes source='test' only, keeps source='hardware'
  const purgeRes = await fetch(`${base}/api/v1/maintenance/purge-simulated`, {
    method: 'POST',
    headers: {
      Cookie: admin.sessionCookie,
      'X-CSRF-Token': admin.body.csrfToken,
    },
  });
  assert.equal(purgeRes.status, 200);
  const purgeBody = await purgeRes.json();
  assert.equal(purgeBody.deleted.sensor_readings, 1);
  assert.ok(purgeBody.deleted.alerts >= 1);

  const hwLogs = await (
    await fetch(`${base}/api/v1/logs?source=hardware`, {
      headers: { Cookie: admin.sessionCookie },
    })
  ).json();
  const simLogs = await (
    await fetch(`${base}/api/v1/logs?source=test`, {
      headers: { Cookie: admin.sessionCookie },
    })
  ).json();
  assert.equal(hwLogs.total, 1);
  assert.equal(simLogs.total, 0);
});
