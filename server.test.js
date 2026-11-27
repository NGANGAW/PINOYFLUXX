'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/index');

const token = 'integration-test-token-32-characters-long';

const makeReading = (now, overrides = {}) => ({
  schemaVersion: 1,
  deviceId: 'workstation-01',
  source: 'test',
  bootId: 'test-boot',
  sequence: 1,
  capturedAt: new Date(now).toISOString(),
  pm25: 12,
  temperature: 28,
  humidity: 55,
  gas: { model: 'SGP30', unit: 'ppb', value: 100 },
  fan: { mode: 'UNKNOWN' },
  ...overrides,
});

async function loginCookie(base, username, password) {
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

test('authenticated ingestion, validation, duplicate protection, freshness and recovery', async (t) => {
  let now = Date.now();
  const app = createApp({
    token,
    now: () => now,
    enableDevSimulator: true,
    adminUsername: 'admin',
    adminPassword: 'AdminPassword123!',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    app.locals.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const url = `${base}/api/v1/readings`;

  // Unauthenticated GET to monitoring API must return 401
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(`${base}/api/v1/history`)).status, 401);

  const { cookie } = await loginCookie(base, 'admin', 'AdminPassword123!');
  const authGet = (path) => fetch(`${base}${path}`, { headers: { Cookie: cookie } });

  // Hardware POST works strictly via Bearer device token without browser session
  const post = (body, secret = token) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(body),
    });

  assert.equal((await (await authGet('/api/v1/readings')).json()).connected, false);
  assert.equal((await post(makeReading(now), 'wrong')).status, 401);
  assert.equal((await post(makeReading(now))).status, 201);

  const data = await (await authGet('/api/v1/readings')).json();
  assert.equal(data.latest.gas.unit, 'ppb');
  assert.equal(data.connected, true);
  assert.equal(JSON.stringify(data).includes(token), false);
  assert.equal((await post(makeReading(now))).status, 409);

  for (const overrides of [
    { pm25: -1 },
    { humidity: 101 },
    { temperature: '28' },
    { deviceId: 'other' },
    { schemaVersion: 2 },
    { gas: { model: 'SGP30', unit: 'VOC index', value: 10 } },
    { capturedAt: 'bad' },
    { capturedAt: new Date(now - 40000).toISOString() },
  ]) {
    assert.equal(
      (await post(makeReading(now, { sequence: 2, ...overrides }))).status,
      400,
    );
  }

  now += 31000;
  assert.equal((await (await authGet('/api/v1/readings')).json()).connected, false);
  assert.equal(
    (
      await post(
        makeReading(now, {
          sequence: 2,
          pm25: null,
          temperature: null,
          humidity: null,
          gas: { model: 'SGP30', unit: 'ppb', value: null },
        }),
      )
    ).status,
    201,
  );
  assert.equal((await (await authGet('/api/v1/readings')).json()).connected, true);
  assert.equal(
    (await post(makeReading(now, { bootId: 'next-boot', sequence: 0 }))).status,
    201,
  );
  assert.equal((await post(makeReading(now, { sequence: 3 }))).status, 409);

  const malformed = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: '{',
  });
  assert.equal(malformed.status, 400);

  const huge = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ extra: 'x'.repeat(9000) }),
  });
  assert.equal(huge.status, 413);
  assert.equal(
    (await (await authGet('/api/v1/history')).json()).readings.length,
    3,
  );
});

test('missing credentials leave ingestion disabled', async (t) => {
  const app = createApp({
    token: '',
    adminUsername: 'admin',
    adminPassword: 'AdminPassword123!',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    app.locals.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = `${base}/api/v1/readings`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 503);

  const { cookie } = await loginCookie(base, 'admin', 'AdminPassword123!');
  assert.equal(
    (await (await fetch(url, { headers: { Cookie: cookie } })).json()).configured,
    false,
  );
});
