'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createMockBrowser({ role = 'admin' } = {}) {
  const html = fs.readFileSync(
    path.join(__dirname, '../public/index.html'),
    'utf8',
  );
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const elements = {};
  const makeEl = () => ({
    textContent: '',
    innerHTML: '',
    value: '',
    hidden: false,
    disabled: false,
    className: '',
    dataset: {},
    style: {},
    events: {},
    classList: {
      set: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this.set.has(cls)) this.set.delete(cls);
          else this.set.add(cls);
        } else if (force) this.set.add(cls);
        else this.set.delete(cls);
      },
      remove(cls) {
        this.set.delete(cls);
      },
      add(cls) {
        this.set.add(cls);
      },
    },
    attributes: {},
    setAttribute(k, v) {
      this.attributes[k] = v;
    },
    getAttribute(k) {
      return this.attributes[k] ?? null;
    },
    addEventListener(k, fn) {
      this.events[k] = fn;
    },
    querySelectorAll() {
      return [];
    },
    focus() {},
    click() {
      if (this.events.click) this.events.click({ target: this, preventDefault() {} });
    },
    remove() {},
  });

  for (const id of ids) elements[id] = makeEl();

  let response;
  let reject = false;
  let lastCreatedLink = null;
  let lastRedirect = null;

  const context = vm.createContext({
    document: {
      getElementById(id) {
        return elements[id] || null;
      },
      querySelectorAll() {
        return [];
      },
      body: {
        ...makeEl(),
        appendChild(el) {
          lastCreatedLink = el;
        },
      },
      createElement() {
        return makeEl();
      },
    },
    LiveSource: {
      async read() {
        if (reject) throw Error('offline');
        return response;
      },
      async health() {
        return {
          status: 'ok',
          sqlite: { status: 'healthy', counts: { readings: 2 } },
          sync: {
            configured: false,
            pendingCount: 1,
            failedCount: 0,
            cloud: { connected: false, message: 'offline' },
          },
        };
      },
      async authMe() {
        return {
          authenticated: true,
          setupRequired: false,
          user: { id: 'u-1', username: role, role },
        };
      },
      async listAlerts() {
        return { alerts: [] };
      },
      async listThresholds() {
        return { thresholds: [] };
      },
    },
    Date,
    Math,
    URLSearchParams,
    window: {
      location: {
        hash: '#overview',
        replace(url) {
          lastRedirect = url;
        },
      },
      addEventListener() {},
    },
    setTimeout() {},
    setInterval() {},
  });

  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../public/script.js'), 'utf8'),
    context,
  );

  return {
    elements,
    context,
    setResponse(r) {
      response = r;
      reject = false;
    },
    fail() {
      reject = true;
    },
    getLastLink() {
      return lastCreatedLink;
    },
    getLastRedirect() {
      return lastRedirect;
    },
    async start() {
      vm.runInContext('startMonitoring()', context);
      await new Promise(setImmediate);
    },
    async poll() {
      await vm.runInContext('pollLive()', context);
    },
  };
}

const makePayload = (changes = {}) => ({
  schemaVersion: 1,
  configured: true,
  connected: true,
  deviceId: 'workstation-01',
  device: {
    deviceId: 'workstation-01',
    espConnected: true,
    mcuPowerState: 'awake',
    requestedMode: 'AUTO',
    confirmedMode: 'AUTO',
    confirmedFanMode: 'AUTO',
    sourceType: changes.source || 'hardware',
    pendingCommands: [],
  },
  recommendations: [],
  logging: {
    logIntervalSeconds: 180,
    totalSamples: 1,
    periodicLogsCount: 1,
    lastPeriodicLogAt: new Date().toISOString(),
  },
  latest: {
    id: 'boot:1',
    source: 'hardware',
    capturedAt: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    pm25: 600,
    temperature: 28,
    humidity: 55,
    gas: { model: 'SGP30', value: 500, unit: 'ppb' },
    fan: { mode: 'AUTO' },
    systemMode: 'AUTO',
    ...changes,
  },
});

test('dashboard renders live readings, offline clearing, sleep state, missing sensors, and server error honestly', async () => {
  const b = createMockBrowser();
  b.setResponse(makePayload());
  await b.start();

  assert.equal(b.elements['sample-count'].textContent, 1);
  assert.equal(b.elements['gas-unit'].textContent, 'ppb');
  assert.equal(b.elements['pm-val'].textContent, 600);
  assert.match(b.elements['status-text'].textContent, /HARDWARE CONNECTED/);
  assert.equal(b.elements['source-tag'].textContent, 'GENUINE HARDWARE');
  assert.equal(b.elements['chart-scale'].textContent, '0–600 µg/m³');

  // Same reading id must not double count
  await b.poll();
  assert.equal(b.elements['sample-count'].textContent, 1);

  // Disconnected state clears live numbers honestly
  b.setResponse({ ...makePayload(), connected: false });
  await b.poll();
  assert.equal(b.elements['pm-val'].textContent, '--');
  assert.match(b.elements['status-text'].textContent, /DEVICE OFFLINE/);

  // Sleep state displays Arduino asleep without fabricating live readings and populates sleep snapshot
  b.setResponse({
    ...makePayload(),
    connected: false,
    device: {
      ...makePayload().device,
      confirmedMode: 'SLEEP',
      mcuPowerState: 'asleep',
      espConnected: true,
    },
  });
  await b.poll();
  assert.equal(b.elements['pm-val'].textContent, '--');
  assert.equal(b.elements['sleep-snap-pm'].textContent, 600);
  assert.match(b.elements['status-text'].textContent, /SLEEP MODE/);

  // Server unreachable
  b.fail();
  await b.poll();
  assert.match(b.elements['status-text'].textContent, /SERVER UNAVAILABLE/);

  // Missing/null sensors display -- and flag SENSOR UNAVAILABLE
  b.setResponse(
    makePayload({
      id: 'boot:2',
      pm25: null,
      gas: { model: 'SGP30', unit: 'ppb', value: null },
    }),
  );
  await b.poll();
  assert.equal(b.elements['sample-count'].textContent, 2);
  assert.equal(b.elements['average-pm'].textContent, '600.0');
  assert.equal(b.elements['gas-val'].textContent, '--');
  assert.match(b.elements['status-text'].textContent, /SENSOR UNAVAILABLE/);

  // CSV report button points to backend SQLite report endpoint
  b.elements.download.click();
  assert.match(b.getLastLink().href, /^\/api\/v1\/reports\/csv\?/);

  // Multi-sensor trend switcher updates chart scale, heading, and threshold reference lines
  vm.runInContext(
    `state.thresholds = [{ metric: 'temperature', label: 'Temperature', unit: '°C', warning_max: 35, critical_max: 45, warning_min: null, critical_min: null }];
     state.overviewMetric = 'temperature';
     renderOverviewChart();`,
    b.context,
  );
  assert.equal(b.elements['overview-chart-heading'].textContent, 'Temperature Recent Trend');
  assert.equal(b.elements['chart-scale'].textContent, '0–50 °C');
  assert.equal(b.elements['wave-warn-line'].style.display, '');
  assert.equal(b.elements['wave-crit-line'].style.display, '');
  assert.match(b.elements['overview-chart-legend'].innerHTML, /Warn 35/);
  assert.match(b.elements['overview-chart-legend'].innerHTML, /Crit 45/);
});

test('simulated test-device readings are visibly labeled as TEST DEVICE (SIMULATED)', async () => {
  const b = createMockBrowser();
  b.setResponse(makePayload({ source: 'test' }));
  await b.start();
  assert.equal(b.elements['source-tag'].textContent, 'TEST DEVICE (SIMULATED)');
  assert.match(b.elements['status-text'].textContent, /TEST DATA \(SIMULATED\)/);
});

test('user-facing frontend files contain zero academic or university branding', () => {
  const files = [
    '../public/login.html',
    '../public/login.js',
    '../public/index.html',
    '../public/script.js',
    '../public/navigation.js',
    '../public/motion-ui.js',
    '../public/charts.js',
    '../public/styles.css',
  ];
  const forbidden =
    /Pampanga State University|College of Engineering|CpE\s*414|Final Examination|Extra Credit|rubric|full-credit|PSU-CEA/i;
  for (const rel of files) {
    const content = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    assert.equal(
      forbidden.test(content),
      false,
      `Academic reference found in user-facing file: ${rel}`,
    );
  }
});
