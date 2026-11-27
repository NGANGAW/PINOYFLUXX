'use strict';

// Pinoyflux Industrial Monitoring & Control Dashboard Controller
// Preserves honest live-device reporting, strict genuine vs simulated labeling,
// SQLite-backed views, bidirectional mode/actuator controls, RBAC, and offline operation.

const POLL_INTERVAL_MS = 3000;
const HEALTH_POLL_MS = 10000;
const CHART_SAMPLES = 30;
const LOGS_PAGE_SIZE = 50;

const METRIC_META = {
  pm25: {
    label: 'PM2.5',
    unit: 'µg/m³',
    sampleKey: 'pm',
    bucketKey: 'pm25Avg',
    step: 100,
    minCeiling: 100,
    decimals: 1,
  },
  tvoc: {
    label: 'TVOC',
    unit: 'ppb',
    sampleKey: 'gas',
    bucketKey: 'tvocAvg',
    step: 200,
    minCeiling: 400,
    decimals: 0,
  },
  temperature: {
    label: 'Temperature',
    unit: '°C',
    sampleKey: 'temperature',
    bucketKey: 'temperatureAvg',
    step: 10,
    minCeiling: 50,
    decimals: 1,
  },
  humidity: {
    label: 'Humidity',
    unit: '% RH',
    sampleKey: 'humidity',
    bucketKey: 'humidityAvg',
    step: 20,
    minCeiling: 100,
    decimals: 1,
  },
};

const byId = (id) => document.getElementById(id);

const state = {
  started: null,
  liveBusy: false,
  lastLiveId: null,
  activePage: 'overview',
  overviewMetric: 'pm25',
  analyticsMetric: 'pm25',
  lastAnalytics: null,
  samples: [],
  count: 0,
  pmCount: 0,
  totalPM: 0,
  logsOffset: 0,
  logsTotal: 0,
  auth: { authenticated: false, setupRequired: false, user: null },
  device: null,
  latest: null,
  health: null,
  thresholds: [],
};

function redirectToLogin(query = '') {
  if (typeof window !== 'undefined' && window.location && typeof window.location.replace === 'function') {
    window.location.replace(`/login${query}`);
  }
}

if (typeof LiveSource !== 'undefined') {
  LiveSource.onUnauthorized = () => redirectToLogin('?expired=1');
}

function setToast(msg) {
  const el = byId('action-note');
  if (el) el.textContent = msg || '';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : String(iso);
}

function fmtShortTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString() : String(iso);
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
  const t = Math.max(0, Math.round(sec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function toIsoLocalInput(id) {
  const el = byId(id);
  if (!el || !el.value) return '';
  const ms = Date.parse(el.value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sourceBadgeHtml(src) {
  if (src === 'test') return '<span class="badge badge-warn">SIM/TEST</span>';
  return '<span class="badge badge-ok">HARDWARE</span>';
}

function isAdmin() {
  return Boolean(state.auth.authenticated && state.auth.user?.role === 'admin');
}

function showConnection(title, detail, warning = true) {
  const bar = byId('status-bar');
  if (bar) bar.classList.toggle('warn', warning);
  const t = byId('status-text');
  const d = byId('status-detail');
  if (t) t.textContent = title;
  if (d) d.textContent = detail;
}

function clearLiveValues() {
  ['pm-val', 'gas-val', 'temp-val', 'humidity-val', 'fan-val'].forEach((id) => {
    const el = byId(id);
    if (el) el.textContent = '--';
  });
  ['pm-cell', 'gas-cell', 'temp-cell', 'hum-cell'].forEach((id) => {
    const el = byId(id);
    if (el) {
      el.classList.remove('nominal', 'warn', 'critical');
    }
  });
  ['pm-meter', 'gas-meter', 'temp-meter', 'hum-meter'].forEach((id) => {
    const meter = byId(id);
    if (meter && meter.style) meter.style.transform = 'scaleX(0)';
  });
}

const CELL_METERS = {
  'pm-cell': { meterId: 'pm-meter', fallbackMax: 100 },
  'gas-cell': { meterId: 'gas-meter', fallbackMax: 1800 },
  'temp-cell': { meterId: 'temp-meter', fallbackMax: 50 },
  'hum-cell': { meterId: 'hum-meter', fallbackMax: 100 },
};

function updateCellSeverity(cellId, metricKey, value) {
  const cell = byId(cellId);
  if (!cell) return;
  cell.classList.remove('nominal', 'warn', 'critical');
  const meterInfo = CELL_METERS[cellId];
  const meterEl = meterInfo ? byId(meterInfo.meterId) : null;
  if (value === null || value === undefined || !Number.isFinite(value)) {
    if (meterEl && meterEl.style) meterEl.style.transform = 'scaleX(0)';
    return;
  }
  const t = state.thresholds.find((row) => row.metric === metricKey);
  const scaleMax =
    t && typeof t.critical_max === 'number' && Number.isFinite(t.critical_max) && t.critical_max > 0
      ? t.critical_max * 1.2
      : meterInfo
        ? meterInfo.fallbackMax
        : 100;
  if (meterEl && meterEl.style) {
    const ratio = Math.max(0.04, Math.min(1, value / scaleMax));
    meterEl.style.transform = `scaleX(${ratio.toFixed(3)})`;
  }
  if (!t) {
    cell.classList.add('nominal');
    return;
  }
  if (
    (t.critical_max !== null && value >= t.critical_max) ||
    (t.critical_min !== null && value <= t.critical_min)
  ) {
    cell.classList.add('critical');
  } else if (
    (t.warning_max !== null && value >= t.warning_max) ||
    (t.warning_min !== null && value <= t.warning_min)
  ) {
    cell.classList.add('warn');
  } else {
    cell.classList.add('nominal');
  }
}

function recordReading(reading) {
  state.count++;
  if (reading.pm !== null && reading.pm !== undefined) {
    state.totalPM += reading.pm;
    state.pmCount++;
  }
  state.samples.push(reading);
  if (state.samples.length > 300) state.samples.shift();
  renderReadings(reading);
  if (typeof PinoyMotion !== 'undefined') {
    PinoyMotion.pulseTelemetryDot();
  }
}

function renderReadings(reading) {
  const { pm, gas, temperature, humidity, fan, timestamp } = reading;
  if (byId('pm-val')) byId('pm-val').textContent = pm ?? '--';
  if (byId('gas-val')) byId('gas-val').textContent = gas ?? '--';
  if (byId('temp-val'))
    byId('temp-val').textContent =
      typeof temperature === 'number' ? temperature.toFixed(1) : '--';
  if (byId('humidity-val'))
    byId('humidity-val').textContent =
      typeof humidity === 'number' ? humidity.toFixed(1) : '--';
  if (byId('fan-val')) byId('fan-val').textContent = fan ?? '--';
  if (byId('updated'))
    byId('updated').textContent = `Updated ${new Date(timestamp).toLocaleTimeString()}`;
  if (byId('sample-count')) byId('sample-count').textContent = state.count;

  updateCellSeverity('pm-cell', 'pm25', pm);
  updateCellSeverity('gas-cell', 'tvoc', gas);
  updateCellSeverity('temp-cell', 'temperature', temperature);
  updateCellSeverity('hum-cell', 'humidity', humidity);

  renderOverviewChart();
}

function renderOverviewChart() {
  const metricKey = METRIC_META[state.overviewMetric] ? state.overviewMetric : 'pm25';
  const meta = METRIC_META[metricKey];
  const recent = state.samples.slice(-CHART_SAMPLES);
  const values = recent.map((s) => s[meta.sampleKey]);
  const latestSample = recent.length ? recent[recent.length - 1] : null;
  const latestVal = latestSample ? latestSample[meta.sampleKey] : null;
  const unit =
    metricKey === 'tvoc' && latestSample?.gasUnit ? latestSample.gasUnit : meta.unit;

  if (byId('overview-chart-heading')) {
    byId('overview-chart-heading').textContent = `${meta.label} Recent Trend`;
  }
  if (byId('chart-avg-prefix')) {
    byId('chart-avg-prefix').textContent = `Avg ${meta.label}:`;
  }
  if (byId('chart-avg-unit')) {
    byId('chart-avg-unit').textContent = unit;
  }
  if (byId('average-pm')) {
    if (metricKey === 'pm25') {
      byId('average-pm').textContent = state.pmCount
        ? (state.totalPM / state.pmCount).toFixed(1)
        : '--';
    } else {
      const nums = state.samples
        .map((s) => s[meta.sampleKey])
        .filter((v) => typeof v === 'number' && Number.isFinite(v));
      byId('average-pm').textContent = nums.length
        ? (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(meta.decimals)
        : '--';
    }
  }

  document.querySelectorAll('[data-overview-metric]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.overviewMetric === metricKey));
  });

  renderWaveChart({
    pathId: 'wave',
    areaId: 'wave-area',
    scaleId: 'chart-scale',
    titleId: 'chart-title',
    yMaxId: 'chart-y-max',
    yMidId: 'chart-y-mid',
    warnLineId: 'wave-warn-line',
    critLineId: 'wave-crit-line',
    legendId: 'overview-chart-legend',
    echartsId: 'overview-echarts',
    echartsEmptyId: 'overview-echarts-empty',
    fallbackFrameId: 'overview-chart-fallback',
    labels: recent.map((s) => fmtShortTime(s.timestamp)),
    emptyMessage: 'Waiting for fresh sensor telemetry…',
    metricKey,
    unitOverride: unit,
    values,
    latestVal,
  });

  if (byId('chart-start-time')) {
    byId('chart-start-time').textContent = recent.length
      ? fmtShortTime(recent[0].timestamp)
      : 'Older';
  }
  if (byId('chart-end-time')) {
    byId('chart-end-time').textContent = recent.length
      ? fmtShortTime(recent[recent.length - 1].timestamp)
      : 'Latest';
  }
}

function renderWaveChart({
  pathId,
  areaId = null,
  scaleId = null,
  titleId = null,
  yMaxId = null,
  yMidId = null,
  warnLineId = null,
  critLineId = null,
  legendId = null,
  echartsId = null,
  echartsEmptyId = null,
  fallbackFrameId = null,
  labels = [],
  emptyMessage = 'Waiting for sensor telemetry…',
  metricKey = 'pm25',
  unitOverride = null,
  values = [],
  latestVal = null,
}) {
  const wave = byId(pathId);
  if (!wave) return;
  const meta = METRIC_META[metricKey] || METRIC_META.pm25;
  const unit = unitOverride || meta.unit;
  const thresh = state.thresholds.find((row) => row.metric === metricKey) || null;
  const threshMaxes = [];
  if (thresh && typeof thresh.warning_max === 'number' && Number.isFinite(thresh.warning_max)) {
    threshMaxes.push(thresh.warning_max);
  }
  if (thresh && typeof thresh.critical_max === 'number' && Number.isFinite(thresh.critical_max)) {
    threshMaxes.push(thresh.critical_max);
  }

  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const rawMax = Math.max(
    meta.minCeiling,
    ...(nums.length ? nums : [0]),
    ...(threshMaxes.length ? [Math.max(...threshMaxes) * 1.1] : []),
  );
  const ceiling = Math.ceil(rawMax / meta.step) * meta.step;

  let drawing = false;
  const coords = [];
  const points = values.map((val, i) => {
    if (val === null || val === undefined || !Number.isFinite(val)) {
      drawing = false;
      return '';
    }
    const cmd = drawing ? 'L' : 'M';
    drawing = true;
    const x = (i * 600) / Math.max(1, values.length - 1);
    const y = 105 - (Math.max(0, Math.min(ceiling, val)) / ceiling) * 90;
    coords.push({ x, y });
    return `${cmd}${x.toFixed(1)} ${y.toFixed(1)}`;
  });
  let d = points.join(' ').trim();
  if (!d) d = 'M0 105 L600 105';
  else if (values.length === 1 && typeof latestVal === 'number') {
    const clamped = Math.max(0, Math.min(ceiling, latestVal));
    d += ' L600 ' + (105 - (clamped / ceiling) * 90).toFixed(1);
  }
  wave.setAttribute('d', d);

  if (areaId && byId(areaId)) {
    if (coords.length >= 2) {
      const first = coords[0];
      const last = coords[coords.length - 1];
      byId(areaId).setAttribute(
        'd',
        `${d} L${last.x.toFixed(1)} 105 L${first.x.toFixed(1)} 105 Z`,
      );
    } else {
      byId(areaId).setAttribute('d', '');
    }
  }

  const setThresholdLine = (lineId, val) => {
    const line = lineId ? byId(lineId) : null;
    if (!line) return;
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= ceiling) {
      const y = (105 - (val / ceiling) * 90).toFixed(1);
      line.setAttribute('y1', y);
      line.setAttribute('y2', y);
      if (typeof line.removeAttribute === 'function') line.removeAttribute('hidden');
      if (line.style) line.style.display = '';
    } else {
      line.setAttribute('hidden', '');
      if (line.style) line.style.display = 'none';
    }
  };
  setThresholdLine(warnLineId, thresh?.warning_max ?? null);
  setThresholdLine(critLineId, thresh?.critical_max ?? null);

  if (legendId && byId(legendId)) {
    const legendItems = [];
    if (thresh && typeof thresh.warning_max === 'number' && Number.isFinite(thresh.warning_max)) {
      legendItems.push(
        `<span class="legend-item"><span class="legend-dash warn" aria-hidden="true"></span>Warn ${escapeHtml(thresh.warning_max)} ${escapeHtml(unit)}</span>`,
      );
    }
    if (thresh && typeof thresh.critical_max === 'number' && Number.isFinite(thresh.critical_max)) {
      legendItems.push(
        `<span class="legend-item"><span class="legend-dash crit" aria-hidden="true"></span>Crit ${escapeHtml(thresh.critical_max)} ${escapeHtml(unit)}</span>`,
      );
    }
    byId(legendId).innerHTML = legendItems.join('');
  }

  if (yMaxId && byId(yMaxId)) byId(yMaxId).textContent = String(ceiling);
  if (yMidId && byId(yMidId)) byId(yMidId).textContent = String(Math.round(ceiling / 2));
  if (scaleId && byId(scaleId)) byId(scaleId).textContent = `0–${ceiling} ${unit}`;
  if (titleId && byId(titleId)) {
    byId(titleId).textContent = `Last ${values.length} ${meta.label} samples; latest ${latestVal ?? 'unavailable'}. Scale 0 to ${ceiling} ${unit}.`;
  }

  if (echartsId && typeof PinoyCharts !== 'undefined' && PinoyCharts.isAvailable()) {
    PinoyCharts.render({
      containerId: echartsId,
      emptyId: echartsEmptyId,
      fallbackFrameId,
      metricLabel: meta.label,
      unit,
      labels,
      values,
      ceiling,
      threshold: thresh,
      decimals: meta.decimals,
      emptyMessage,
    });
  }
}

function renderRecommendations(recs, targetId, availability = 'live') {
  const box = byId(targetId);
  if (!box) return;
  if (availability !== 'live') {
    const msg =
      availability === 'unconfigured'
        ? 'Measurements unavailable — configure DEVICE_TOKEN or SIMULATOR_TOKEN before thresholds can be evaluated.'
        : availability === 'sleeping'
          ? 'Live sensor sampling is paused while the Arduino MCU is in SLEEP mode.'
          : 'No fresh sensor telemetry available. Threshold evaluation is paused until a live device reports.';
    box.innerHTML = `<p class="empty-state">${escapeHtml(msg)}</p>`;
    return;
  }
  if (!recs || recs.length === 0) {
    box.innerHTML =
      '<p class="empty-state">All active measured parameters are within configured thresholds.</p>';
    return;
  }
  box.innerHTML = recs
    .map(
      (r) => `
      <div class="rec-item ${escapeHtml(r.severity)}">
        <strong>${escapeHtml(r.label)} · ${escapeHtml(r.severity.toUpperCase())}${r.provisional ? ' [PROVISIONAL]' : ''}</strong>
        <div>${escapeHtml(r.recommendation)}</div>
      </div>`,
    )
    .join('');
}

function applyRoleControls() {
  const admin = isAdmin();
  document.querySelectorAll('[data-admin-control="true"]').forEach((el) => {
    if (el.classList.contains('btn-fan')) return; // handled with maintenance interlock
    el.disabled = !admin;
  });
}

function renderDeviceBadges(data) {
  const dev = data.device || {};
  state.device = dev;

  if (byId('device-id-label')) {
    byId('device-id-label').textContent = (data.deviceId || 'workstation-01').toUpperCase();
  }

  const confirmedMode = dev.confirmedMode || 'UNKNOWN';
  const requestedMode = dev.requestedMode || 'AUTO';
  const espOnline = Boolean(dev.espConnected);
  const mcuState = (dev.mcuPowerState || 'unknown').toUpperCase();

  const modeBadge = byId('mode-badge');
  if (modeBadge) {
    modeBadge.textContent =
      confirmedMode === requestedMode
        ? `MODE: ${confirmedMode}`
        : `MODE: ${confirmedMode} (REQ: ${requestedMode})`;
    modeBadge.className =
      'badge ' + (confirmedMode === 'SLEEP' ? 'badge-warn' : confirmedMode === 'UNKNOWN' ? 'badge-neutral' : 'badge-cyan');
  }

  const espBadge = byId('esp-badge');
  if (espBadge) {
    espBadge.textContent = espOnline ? 'ESP: ONLINE' : 'ESP: OFFLINE';
    espBadge.className = 'badge ' + (espOnline ? 'badge-ok' : 'badge-warn');
  }

  const mcuBadge = byId('arduino-badge');
  if (mcuBadge) {
    mcuBadge.textContent = `MCU: ${mcuState}`;
    mcuBadge.className =
      'badge ' + (mcuState === 'AWAKE' ? 'badge-ok' : mcuState === 'ASLEEP' ? 'badge-cyan' : 'badge-warn');
  }

  if (byId('overview-confirmed-mode')) byId('overview-confirmed-mode').textContent = confirmedMode;
  if (byId('overview-requested-mode')) byId('overview-requested-mode').textContent = `Requested: ${requestedMode}`;
  if (byId('fan-req-note')) byId('fan-req-note').textContent = `Requested: ${dev.requestedFanMode || '--'}`;
  if (byId('auto-status-val')) {
    byId('auto-status-val').textContent =
      confirmedMode === 'AUTO' ? 'ACTIVE (CONFIRMED)' : `INACTIVE (${confirmedMode})`;
  }
  if (byId('auto-source-val')) byId('auto-source-val').textContent = `Source: ${dev.sourceType || 'hardware'}`;
  if (byId('auto-fan-val')) byId('auto-fan-val').textContent = dev.confirmedFanMode || '--';
  if (byId('maint-fan-state')) byId('maint-fan-state').textContent = `Confirmed: ${dev.confirmedFanMode || '--'}`;

  if (data.logging) {
    if (byId('overview-periodic-count')) byId('overview-periodic-count').textContent = data.logging.periodicLogsCount;
    if (byId('overview-last-log'))
      byId('overview-last-log').textContent = `Last log: ${fmtTime(data.logging.lastPeriodicLogAt)}`;
    if (byId('auto-interval-val'))
      byId('auto-interval-val').textContent = `${data.logging.logIntervalSeconds}s (${Math.round(data.logging.logIntervalSeconds / 60)} min)`;
    if (byId('auto-last-log')) byId('auto-last-log').textContent = fmtTime(data.logging.lastPeriodicLogAt);
    if (byId('auto-total-logs'))
      byId('auto-total-logs').textContent = `${data.logging.periodicLogsCount} periodic / ${data.logging.totalSamples} total`;
  }

  const maintConfirmed = confirmedMode === 'MAINTENANCE';
  const maintBanner = byId('maint-banner');
  if (maintBanner) {
    maintBanner.className = 'info-banner' + (maintConfirmed ? '' : ' warn');
    maintBanner.textContent = maintConfirmed
      ? 'MAINTENANCE mode confirmed by device. Automatic fan operation is paused; manual extractor controls are unlocked for Administrators.'
      : `Automatic operation is NOT paused (confirmed mode: ${confirmedMode}). Switch to MAINTENANCE mode and wait for device acknowledgment to unlock manual fan controls.`;
  }
  const lockNote = byId('maint-fan-lock-note');
  if (lockNote) {
    if (!isAdmin()) {
      lockNote.textContent = 'Read-only Viewer account. Administrator privileges are required to operate actuators.';
    } else if (!maintConfirmed) {
      lockNote.textContent = 'Locked until confirmed MAINTENANCE mode.';
    } else {
      lockNote.textContent = 'Manual extractor override active. Return to AUTO when diagnostics finish.';
    }
  }
  document.querySelectorAll('.btn-fan').forEach((btn) => {
    btn.disabled = !maintConfirmed || !isAdmin();
    btn.classList.toggle('active', btn.dataset.fanMode === dev.confirmedFanMode);
  });
  document.querySelectorAll('.btn-mode').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.quickMode === confirmedMode);
  });

  const pendBox = byId('overview-pending-cmds');
  if (pendBox) {
    const pending = dev.pendingCommands || [];
    pendBox.textContent = pending.length
      ? pending
          .map((c) => `PENDING ${c.command_type || c.commandType} (${c.id.slice(0, 8)}) — ${c.status}, expires ${new Date(c.expires_at).toLocaleTimeString()}`)
          .join('\n')
      : '';
  }

  // Sleep panel state & last-known sensor dashboard snapshot
  if (byId('sleep-mcu-state')) byId('sleep-mcu-state').textContent = mcuState;
  if (byId('sleep-last-change'))
    byId('sleep-last-change').textContent = `Last transition: ${fmtTime(dev.lastStateChangeAt)}`;
  if (byId('sleep-esp-status')) byId('sleep-esp-status').textContent = espOnline ? 'ONLINE (AWAKE)' : 'OFFLINE';
  if (byId('sleep-esp-time'))
    byId('sleep-esp-time').textContent = `Last heartbeat: ${fmtTime(dev.lastHeartbeatAt)}`;
  const lastR = data.latest;
  if (byId('sleep-last-pm')) {
    byId('sleep-last-pm').textContent = lastR
      ? `${lastR.pm25 ?? '--'} µg/m³ / ${lastR.gas?.value ?? '--'} ${lastR.gas?.unit || 'ppb'}`
      : '-- / --';
  }
  if (byId('sleep-last-th')) {
    byId('sleep-last-th').textContent = lastR
      ? `${lastR.temperature ?? '--'} °C / ${lastR.humidity ?? '--'} %`
      : '-- / --';
  }
  if (byId('sleep-snap-pm')) byId('sleep-snap-pm').textContent = lastR?.pm25 ?? '--';
  if (byId('sleep-snap-tvoc')) byId('sleep-snap-tvoc').textContent = lastR?.gas?.value ?? '--';
  if (byId('sleep-snap-temp'))
    byId('sleep-snap-temp').textContent =
      typeof lastR?.temperature === 'number' ? lastR.temperature.toFixed(1) : '--';
  if (byId('sleep-snap-hum'))
    byId('sleep-snap-hum').textContent =
      typeof lastR?.humidity === 'number' ? lastR.humidity.toFixed(1) : '--';
  if (byId('sleep-snap-fan'))
    byId('sleep-snap-fan').textContent = lastR?.fan?.mode || dev.confirmedFanMode || '--';
}

async function pollLive() {
  if (state.started === null || state.liveBusy) return;
  state.liveBusy = true;
  try {
    const data = await LiveSource.read();
    state.latest = data.latest;
    renderDeviceBadges(data);
    const devForRec = data.device || {};
    const recAvailability = !data.configured
      ? 'unconfigured'
      : devForRec.confirmedMode === 'SLEEP' || devForRec.mcuPowerState === 'asleep'
        ? 'sleeping'
        : !data.connected || !data.latest
          ? 'offline'
          : 'live';
    renderRecommendations(data.recommendations || [], 'overview-recommendations', recAvailability);
    renderRecommendations(data.recommendations || [], 'auto-recommendations', recAvailability);

    const sourceTag = byId('source-tag');
    if (!data.configured) {
      clearLiveValues();
      if (sourceTag) {
        sourceTag.textContent = 'SETUP REQUIRED';
        sourceTag.className = 'badge badge-warn';
      }
      showConnection(
        'DEVICE TOKEN REQUIRED',
        'Configure DEVICE_TOKEN (>= 32 chars) in .env before hardware ingestion is enabled.',
        true,
      );
      return;
    }

    const dev = data.device || {};
    if (dev.confirmedMode === 'SLEEP' || dev.mcuPowerState === 'asleep') {
      clearLiveValues();
      if (sourceTag) {
        sourceTag.textContent = dev.sourceType === 'test' ? 'TEST DEVICE (SLEEP)' : 'HARDWARE (SLEEP)';
        sourceTag.className = 'badge ' + (dev.sourceType === 'test' ? 'badge-warn' : 'badge-cyan');
      }
      showConnection(
        'ARDUINO IN SLEEP MODE',
        dev.espConnected
          ? 'New sensor readings are unavailable while MCU is asleep. ESP heartbeat is online and listening for WAKE.'
          : 'Device last confirmed SLEEP, but ESP heartbeat is currently offline.',
        !dev.espConnected,
      );
      return;
    }

    if (!data.connected || !data.latest) {
      clearLiveValues();
      if (byId('updated')) {
        byId('updated').textContent = data.latest
          ? 'Last received ' + new Date(data.latest.receivedAt).toLocaleTimeString()
          : 'No readings received';
      }
      if (sourceTag) {
        sourceTag.textContent = data.latest ? 'DEVICE OFFLINE' : 'AWAITING HARDWARE';
        sourceTag.className = 'badge badge-warn';
      }
      showConnection(
        data.latest ? 'DEVICE OFFLINE' : 'WAITING FOR HARDWARE',
        'No fresh sensor reading within 30 seconds. Values remain -- until real hardware or the isolated dev simulator connects.',
        true,
      );
      return;
    }

    const r = data.latest;
    if (byId('gas-label'))
      byId('gas-label').textContent = r.gas.model === 'SGP30' ? 'TVOC Gas' : 'VOC Index';
    if (byId('gas-unit')) byId('gas-unit').textContent = r.gas.unit;
    if (byId('gas-description'))
      byId('gas-description').textContent = `${r.gas.model} · ${r.source === 'test' ? 'simulated reading' : 'hardware reading'}`;

    const reading = {
      timestamp: r.capturedAt,
      pm: r.pm25,
      gas: r.gas.value,
      gasUnit: r.gas.unit,
      temperature: r.temperature,
      humidity: r.humidity,
      fan: r.fan.mode,
      source: r.source,
    };

    if (r.id !== state.lastLiveId) {
      state.lastLiveId = r.id;
      recordReading(reading);
    } else {
      renderReadings(reading);
    }

    const missing = [r.pm25, r.gas.value, r.temperature, r.humidity].some((v) => v === null);
    if (sourceTag) {
      sourceTag.textContent = r.source === 'test' ? 'TEST DEVICE (SIMULATED)' : 'GENUINE HARDWARE';
      sourceTag.className = 'badge ' + (r.source === 'test' ? 'badge-warn' : 'badge-ok');
    }
    showConnection(
      (r.source === 'test' ? 'TEST DATA (SIMULATED)' : 'HARDWARE CONNECTED') +
        (missing ? ' · SENSOR UNAVAILABLE' : ''),
      missing
        ? 'One or more sensors reported null (warming up or missing). -- indicates unavailable measurements.'
        : `Receiving live telemetry in ${dev.confirmedMode || r.systemMode || 'AUTO'} mode. 3-minute backend logging active.`,
      missing || r.source === 'test',
    );
  } catch (error) {
    if (error && error.status === 401) return;
    clearLiveValues();
    showConnection(
      'SERVER UNAVAILABLE',
      'Cannot reach Pinoyflux backend API. Ensure the local server is running.',
      true,
    );
  } finally {
    state.liveBusy = false;
  }
}

async function pollHealthAndAlerts() {
  try {
    const [health, activeAlerts, threshRes] = await Promise.all([
      LiveSource.health(),
      LiveSource.listAlerts('active'),
      state.thresholds.length
        ? Promise.resolve({ thresholds: state.thresholds })
        : LiveSource.listThresholds().catch(() => ({ thresholds: [] })),
    ]);
    state.health = health;
    const hadThresholds = state.thresholds.length > 0;
    if (threshRes?.thresholds?.length) {
      state.thresholds = threshRes.thresholds;
      if (!hadThresholds) {
        renderOverviewChart();
        if (state.lastAnalytics) renderAnalyticsChart();
      }
    }

    const sqliteOk = health.sqlite?.status === 'healthy';
    const sync = health.sync || {};
    const cloudStatus = sync.configured
      ? sync.cloud?.connected
        ? 'ONLINE'
        : 'OFFLINE'
      : 'LOCAL ONLY';

    if (byId('side-sqlite-status')) byId('side-sqlite-status').textContent = sqliteOk ? 'HEALTHY' : 'ERROR';
    if (byId('side-cloud-status')) byId('side-cloud-status').textContent = cloudStatus;
    if (byId('side-sync-pending')) byId('side-sync-pending').textContent = String(sync.pendingCount || 0);
    if (byId('overview-sync-summary'))
      byId('overview-sync-summary').textContent = `Pending sync: ${sync.pendingCount || 0} (Failed: ${sync.failedCount || 0})`;

    const syncPill = byId('sync-pill');
    if (syncPill) {
      syncPill.textContent = `SYNC: ${cloudStatus} (${sync.pendingCount || 0})`;
      syncPill.className =
        'badge ' +
        (cloudStatus === 'ONLINE' && !sync.failedCount
          ? 'badge-ok'
          : sync.failedCount
            ? 'badge-danger'
            : 'badge-neutral');
    }

    const alertCount = (activeAlerts.alerts || []).length;
    if (byId('overview-alert-count')) byId('overview-alert-count').textContent = String(alertCount);
    const navBadge = byId('nav-alert-badge');
    if (navBadge) {
      navBadge.hidden = alertCount === 0;
      navBadge.textContent = String(alertCount);
    }

    if (byId('set-sqlite'))
      byId('set-sqlite').textContent = `${health.sqlite?.status || '--'} (${health.sqlite?.counts?.readings ?? 0} readings)`;
    if (byId('set-supabase'))
      byId('set-supabase').textContent = `${cloudStatus} — ${sync.cloud?.message || ''}`;
    if (byId('set-pending')) byId('set-pending').textContent = String(sync.pendingCount || 0);
    if (byId('set-failed')) byId('set-failed').textContent = String(sync.failedCount || 0);
    if (byId('set-last-sync'))
      byId('set-last-sync').textContent = sync.lastSuccessfulSyncAt ? fmtTime(sync.lastSuccessfulSyncAt) : 'Never';
  } catch {
    // non-fatal
  }
}

async function refreshAuthState() {
  try {
    const info = await LiveSource.authMe();
    state.auth = info;
    if (!info.authenticated || !info.user) {
      redirectToLogin();
      return false;
    }
    if (byId('auth-user-label')) byId('auth-user-label').textContent = info.user.username;
    if (byId('auth-role-label'))
      byId('auth-role-label').textContent =
        info.user.role === 'admin' ? 'Administrator' : 'Viewer (Read-Only)';
    applyRoleControls();
    if (state.device) renderDeviceBadges({ device: state.device, latest: state.latest });
    return true;
  } catch {
    return false;
  }
}

function confirmAction({ title, message, confirmLabel = 'Confirm', tone = 'btn-warn' }) {
  const dlg = byId('confirm-dialog');
  if (!dlg || typeof dlg.showModal !== 'function') {
    return Promise.resolve(true);
  }
  byId('confirm-dialog-title').textContent = title;
  byId('confirm-dialog-message').textContent = message;
  const okBtn = byId('confirm-dialog-ok');
  okBtn.textContent = confirmLabel;
  okBtn.className = tone;
  dlg.returnValue = '';

  return new Promise((resolve) => {
    const onCancel = (e) => {
      if (typeof PinoyMotion !== 'undefined' && typeof PinoyMotion.closeTopLayerDialog === 'function') {
        e.preventDefault();
        PinoyMotion.closeTopLayerDialog(dlg, 'cancel');
      }
    };
    const onClose = () => {
      dlg.removeEventListener('cancel', onCancel);
      const accepted = dlg.returnValue === 'confirm';
      dlg.returnValue = '';
      resolve(accepted);
    };
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('close', onClose, { once: true });
    dlg.showModal();
  });
}

async function requireAdminAction(fn) {
  if (!state.auth.authenticated) {
    redirectToLogin('?expired=1');
    return;
  }
  if (!isAdmin()) {
    setToast('Administrator privileges are required for this action.');
    return;
  }
  try {
    await fn();
  } catch (err) {
    setToast(`Error: ${err.message}`);
  }
}

// =========================================================================
// PAGE-SPECIFIC LOADERS
// =========================================================================

async function loadAutoLogs() {
  const tbody = byId('auto-logs-tbody');
  if (!tbody) return;
  try {
    const source = byId('auto-log-source')?.value || 'all';
    const data = await LiveSource.listLogs({ source, recordKind: 'logged', limit: 30 });
    if (!data.readings.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No 3-minute periodic logs recorded yet for this source.</td></tr>';
      return;
    }
    tbody.innerHTML = data.readings
      .map(
        (r) => `<tr>
          <td class="mono">${escapeHtml(fmtTime(r.capturedAt))}</td>
          <td>${sourceBadgeHtml(r.source)}</td>
          <td>${escapeHtml(r.recordKind)}</td>
          <td class="num">${r.pm25 ?? '--'}</td>
          <td class="num">${r.gas?.value ?? '--'}</td>
          <td class="num">${r.temperature ?? '--'}</td>
          <td class="num">${r.humidity ?? '--'}</td>
          <td class="mono">${escapeHtml(r.fan?.mode || '--')}</td>
          <td>${r.syncedAt ? '<span class="badge badge-ok">Synced</span>' : '<span class="badge badge-neutral">Local</span>'}</td>
        </tr>`,
      )
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function loadCommandsTable() {
  const tbody = byId('commands-tbody');
  if (!tbody) return;
  try {
    const data = await LiveSource.listCommands(30);
    if (!data.commands.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No hardware commands issued yet.</td></tr>';
      return;
    }
    tbody.innerHTML = data.commands
      .map((c) => {
        const stClass =
          c.status === 'acknowledged'
            ? 'badge-ok'
            : c.status === 'pending' || c.status === 'dispatched'
              ? 'badge-cyan'
              : c.status === 'failed'
                ? 'badge-danger'
                : 'badge-warn';
        return `<tr>
          <td class="mono">${escapeHtml(fmtTime(c.createdAt))}</td>
          <td class="mono"><strong>${escapeHtml(c.commandType)}</strong></td>
          <td><code>${escapeHtml(JSON.stringify(c.payload || {}))}</code></td>
          <td><span class="badge ${stClass}">${escapeHtml(c.status.toUpperCase())}</span></td>
          <td>${sourceBadgeHtml(c.acknowledgment?.source || c.targetSource)}</td>
          <td>${escapeHtml(c.acknowledgment?.message || 'Awaiting device acknowledgment')}</td>
        </tr>`;
      })
      .join('');

    const lastCheck = data.commands.find(
      (c) => c.commandType === 'SENSOR_CHECK' && c.acknowledgment?.result,
    );
    const resBox = byId('sensor-check-result');
    if (resBox && lastCheck) {
      const r = lastCheck.acknowledgment.result;
      resBox.textContent =
        `Last Sensor Check (${fmtTime(lastCheck.acknowledgment.acknowledgedAt)}) [${lastCheck.acknowledgment.source.toUpperCase()}]:\n` +
        `PM2.5: ${r.pm25 ?? '--'} µg/m³ | TVOC: ${r.tvoc ?? r.gas?.value ?? '--'} ppb | Temp: ${r.temperature ?? '--'} °C | Humidity: ${r.humidity ?? '--'} % RH\n` +
        `${lastCheck.acknowledgment.message || ''}`;
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function loadModeHistory() {
  const tbody = byId('mode-history-tbody');
  if (!tbody || typeof LiveSource.listModeHistory !== 'function') return;
  try {
    const data = await LiveSource.listModeHistory(30);
    const rows = data.history || [];
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No mode transitions recorded yet.</td></tr>';
      return;
    }
    tbody.innerHTML = rows
      .map((h) => {
        const stClass =
          h.status === 'confirmed'
            ? 'badge-ok'
            : h.status === 'requested'
              ? 'badge-cyan'
              : h.status === 'failed' || h.status === 'expired'
                ? 'badge-danger'
                : 'badge-warn';
        const fromMode = h.previous_mode || 'UNKNOWN';
        const toMode = h.confirmed_mode || h.requested_mode || '--';
        return `<tr>
          <td class="mono">${escapeHtml(fmtTime(h.requested_at))}</td>
          <td class="mono"><strong>${escapeHtml(fromMode)} &rarr; ${escapeHtml(toMode)}</strong></td>
          <td><span class="badge ${stClass}">${escapeHtml((h.status || 'requested').toUpperCase())}</span></td>
          <td>${sourceBadgeHtml(h.source)}</td>
          <td>${escapeHtml(h.requested_by || '--')}</td>
          <td class="mono">${h.confirmed_at ? escapeHtml(fmtTime(h.confirmed_at)) : '--'}</td>
          <td>${escapeHtml(h.notes || '')}</td>
        </tr>`;
      })
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function loadSleepHistory() {
  const tbody = byId('sleep-tbody');
  const sensorTbody = byId('sleep-sensor-logs-tbody');
  if (!tbody) return;
  try {
    const source = byId('sleep-source-filter')?.value || 'all';
    const [data, logsData] = await Promise.all([
      LiveSource.listSleepSessions(source),
      LiveSource.listLogs({ source, limit: 25 }),
    ]);

    if (!data.sessions.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No sleep sessions recorded yet.</td></tr>';
    } else {
      tbody.innerHTML = data.sessions
        .map(
          (s) => `<tr>
            <td class="mono">${escapeHtml(fmtTime(s.sleep_started_at))}</td>
            <td class="mono">${escapeHtml(fmtTime(s.wake_at))}</td>
            <td class="num"><strong>${escapeHtml(fmtDuration(s.duration_seconds))}</strong></td>
            <td><span class="badge ${s.status === 'completed' ? 'badge-ok' : 'badge-cyan'}">${escapeHtml(s.status.toUpperCase())}</span></td>
            <td>${sourceBadgeHtml(s.source)}</td>
            <td>${escapeHtml(s.notes || '')}</td>
          </tr>`,
        )
        .join('');
    }

    if (sensorTbody) {
      if (!logsData.readings.length) {
        sensorTbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No historical sensor logs stored yet.</td></tr>';
      } else {
        sensorTbody.innerHTML = logsData.readings
          .map(
            (r) => `<tr>
              <td class="mono">${escapeHtml(fmtTime(r.capturedAt))}</td>
              <td>${sourceBadgeHtml(r.source)}</td>
              <td>${escapeHtml(r.recordKind)}</td>
              <td class="num">${r.pm25 ?? '--'}</td>
              <td class="num">${r.gas?.value ?? '--'}</td>
              <td class="num">${r.temperature ?? '--'}</td>
              <td class="num">${r.humidity ?? '--'}</td>
              <td class="mono">${escapeHtml(r.systemMode || 'AUTO')}</td>
            </tr>`,
          )
          .join('');
      }
    }
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
  }
}

async function loadSensorLogsTable(resetOffset = false) {
  const tbody = byId('logs-tbody');
  if (!tbody) return;
  if (resetOffset) state.logsOffset = 0;
  try {
    const params = {
      source: byId('logs-source')?.value || 'all',
      recordKind: byId('logs-kind')?.value || 'all',
      from: toIsoLocalInput('logs-from'),
      to: toIsoLocalInput('logs-to'),
      limit: LOGS_PAGE_SIZE,
      offset: state.logsOffset,
    };
    const data = await LiveSource.listLogs(params);
    state.logsTotal = data.total || 0;
    if (byId('logs-total-label')) byId('logs-total-label').textContent = `${state.logsTotal} total records`;

    const startIdx = state.logsTotal === 0 ? 0 : state.logsOffset + 1;
    const endIdx = Math.min(state.logsOffset + data.readings.length, state.logsTotal);
    if (byId('logs-page-info')) {
      byId('logs-page-info').textContent = `Showing ${startIdx}–${endIdx} of ${state.logsTotal}`;
    }
    if (byId('logs-prev-btn')) byId('logs-prev-btn').disabled = state.logsOffset <= 0;
    if (byId('logs-next-btn'))
      byId('logs-next-btn').disabled = state.logsOffset + LOGS_PAGE_SIZE >= state.logsTotal;

    if (!data.readings.length) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">No database records match the selected filters.</td></tr>';
      return;
    }
    tbody.innerHTML = data.readings
      .map(
        (r) => `<tr>
          <td class="mono">${escapeHtml(fmtTime(r.capturedAt))}</td>
          <td>${sourceBadgeHtml(r.source)}</td>
          <td>${escapeHtml(r.recordKind)}</td>
          <td class="num">${r.pm25 ?? '--'}</td>
          <td class="num">${r.gas?.value ?? '--'}</td>
          <td class="num">${r.temperature ?? '--'}</td>
          <td class="num">${r.humidity ?? '--'}</td>
          <td class="mono">${escapeHtml(r.fan?.mode || '--')}</td>
          <td class="mono">${escapeHtml(r.systemMode || 'AUTO')}</td>
          <td>${r.syncedAt ? '<span class="badge badge-ok">Synced</span>' : '<span class="badge badge-neutral">Queued</span>'}</td>
        </tr>`,
      )
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">${escapeHtml(err.message)}</td></tr>`;
  }
}

function fmtDelta(val, unit) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '--';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val} ${unit}`;
}

function renderAnalyticsChart() {
  const data = state.lastAnalytics;
  if (!data) return;
  const metricKey = METRIC_META[state.analyticsMetric] ? state.analyticsMetric : 'pm25';
  const meta = METRIC_META[metricKey];

  if (byId('analytics-chart-heading')) {
    byId('analytics-chart-heading').textContent = `Aggregated ${meta.label} Trend`;
  }
  document.querySelectorAll('[data-analytics-metric]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.analyticsMetric === metricKey));
  });

  const seriesVals = data.series.map((b) => b[meta.bucketKey]);
  renderWaveChart({
    pathId: 'analytics-wave',
    areaId: 'analytics-area',
    scaleId: 'analytics-scale-label',
    yMaxId: 'analytics-y-max',
    yMidId: 'analytics-y-mid',
    warnLineId: 'analytics-warn-line',
    critLineId: 'analytics-crit-line',
    legendId: 'analytics-chart-legend',
    echartsId: 'analytics-echarts',
    echartsEmptyId: 'analytics-echarts-empty',
    fallbackFrameId: 'analytics-chart-fallback',
    labels: data.series.map((b) => b.bucket),
    emptyMessage: 'No stored database buckets match the selected date range.',
    metricKey,
    values: seriesVals,
    latestVal: seriesVals[seriesVals.length - 1] ?? null,
  });
}

async function loadAnalytics() {
  try {
    const compareFrom = toIsoLocalInput('analytics-compare-from');
    const compareTo = toIsoLocalInput('analytics-compare-to');
    if ((compareFrom && !compareTo) || (!compareFrom && compareTo)) {
      setToast('Provide both Compare Period From and To dates to compare ranges.');
    }
    const params = {
      source: byId('analytics-source')?.value || 'all',
      granularity: byId('analytics-granularity')?.value || 'hourly',
      from: toIsoLocalInput('analytics-from'),
      to: toIsoLocalInput('analytics-to'),
      ...(compareFrom && compareTo ? { compareFrom, compareTo } : {}),
    };
    const data = await LiveSource.getAnalytics(params);
    state.lastAnalytics = data;
    const banner = byId('analytics-summary-banner');
    if (banner) {
      banner.className = 'info-banner' + (data.containsSimulatedData ? ' warn' : '');
      banner.textContent =
        data.trendSummary +
        (data.containsSimulatedData ? ' (Includes simulated development records.)' : '');
    }
    byId('an-pm').textContent = `${data.summary.pm25.avg ?? '--'} / ${data.summary.pm25.max ?? '--'} µg/m³`;
    byId('an-pm-min').textContent = `Min: ${data.summary.pm25.min ?? '--'} (n=${data.summary.pm25.count})`;
    byId('an-tvoc').textContent = `${data.summary.tvoc.avg ?? '--'} / ${data.summary.tvoc.max ?? '--'} ppb`;
    byId('an-tvoc-min').textContent = `Min: ${data.summary.tvoc.min ?? '--'} (n=${data.summary.tvoc.count})`;
    byId('an-temp').textContent = `${data.summary.temperature.avg ?? '--'} °C`;
    byId('an-temp-range').textContent = `Range: ${data.summary.temperature.min ?? '--'} – ${data.summary.temperature.max ?? '--'} °C`;
    byId('an-gaps').textContent = String(data.gaps.gapCount);
    byId('an-max-gap').textContent = `Max gap: ${data.gaps.maxGapSeconds}s`;

    const compPanel = byId('analytics-compare-panel');
    if (compPanel) {
      if (data.comparison) {
        compPanel.hidden = false;
        const c = data.comparison;
        if (byId('analytics-compare-meta')) {
          byId('analytics-compare-meta').textContent =
            `Baseline: ${c.totalSamples} samples (${fmtTime(c.from)} → ${fmtTime(c.to)})`;
        }
        if (byId('cmp-pm')) byId('cmp-pm').textContent = fmtDelta(c.deltas.pm25Avg, 'µg/m³');
        if (byId('cmp-pm-base'))
          byId('cmp-pm-base').textContent = `Baseline avg: ${c.summary.pm25.avg ?? '--'} µg/m³ (n=${c.summary.pm25.count})`;
        if (byId('cmp-tvoc')) byId('cmp-tvoc').textContent = fmtDelta(c.deltas.tvocAvg, 'ppb');
        if (byId('cmp-tvoc-base'))
          byId('cmp-tvoc-base').textContent = `Baseline avg: ${c.summary.tvoc.avg ?? '--'} ppb (n=${c.summary.tvoc.count})`;
        if (byId('cmp-temp')) byId('cmp-temp').textContent = fmtDelta(c.deltas.temperatureAvg, '°C');
        if (byId('cmp-temp-base'))
          byId('cmp-temp-base').textContent = `Baseline avg: ${c.summary.temperature.avg ?? '--'} °C (n=${c.summary.temperature.count})`;
        if (byId('cmp-hum')) byId('cmp-hum').textContent = fmtDelta(c.deltas.humidityAvg, '% RH');
        if (byId('cmp-hum-base'))
          byId('cmp-hum-base').textContent = `Baseline avg: ${c.summary.humidity.avg ?? '--'} % RH (n=${c.summary.humidity.count})`;
      } else {
        compPanel.hidden = true;
      }
    }

    byId('analytics-chart-meta').textContent = `${data.series.length} ${data.granularity} buckets`;
    renderAnalyticsChart();
    if (byId('analytics-start-label')) {
      byId('analytics-start-label').textContent = data.series.length ? data.series[0].bucket : 'Start';
    }
    if (byId('analytics-end-label')) {
      byId('analytics-end-label').textContent = data.series.length
        ? data.series[data.series.length - 1].bucket
        : 'End';
    }

    const exTbody = byId('analytics-exceed-tbody');
    exTbody.innerHTML = Object.values(data.exceedances)
      .map(
        (e) => `<tr>
          <td>${escapeHtml(e.label)}${e.provisional ? ' *' : ''}</td>
          <td class="num">${e.warningCount}</td>
          <td class="num">${e.criticalCount}</td>
          <td class="num">${e.estimatedWarningMinutes}</td>
          <td class="num">${e.estimatedCriticalMinutes}</td>
        </tr>`,
      )
      .join('');

    const corrTbody = byId('analytics-corr-tbody');
    corrTbody.innerHTML = data.correlations
      .map(
        (c) => `<tr>
          <td>${escapeHtml(c.label)}</td>
          <td class="num">${c.pairedSamples}</td>
          <td class="num">${c.pearsonR ?? '--'}</td>
          <td>${escapeHtml(c.interpretation)}</td>
        </tr>`,
      )
      .join('');
  } catch (err) {
    setToast(`Analytics error: ${err.message}`);
  }
}

async function loadAlertsAndThresholds() {
  try {
    const status = byId('alerts-status-filter')?.value || 'active';
    const [alertRes, threshRes] = await Promise.all([
      LiveSource.listAlerts(status),
      LiveSource.listThresholds(),
    ]);
    const admin = isAdmin();
    const tbody = byId('alerts-tbody');
    if (!alertRes.alerts.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No incidents match the current filter.</td></tr>';
    } else {
      tbody.innerHTML = alertRes.alerts
        .map((a) => {
          const sevClass = a.severity === 'critical' ? 'badge-danger' : a.severity === 'warning' ? 'badge-warn' : 'badge-cyan';
          const actions =
            a.status === 'resolved'
              ? '<span class="mono-dim">Resolved</span>'
              : `<button type="button" class="btn-sm" data-ack-alert="${escapeHtml(a.id)}" ${admin ? '' : 'disabled'}>Ack</button>
                 <button type="button" class="btn-sm btn-primary" data-resolve-alert="${escapeHtml(a.id)}" ${admin ? '' : 'disabled'}>Resolve</button>`;
          return `<tr>
            <td class="mono">${escapeHtml(fmtTime(a.started_at))}</td>
            <td><span class="badge ${sevClass}">${escapeHtml(a.severity.toUpperCase())}</span></td>
            <td>${sourceBadgeHtml(a.source)}</td>
            <td><strong>${escapeHtml(a.title)}</strong><br><small style="color:var(--text-secondary)">${escapeHtml(a.message)}</small></td>
            <td class="mono">${escapeHtml(a.status.toUpperCase())}</td>
            <td class="num">${a.occurrence_count}</td>
            <td class="num">${escapeHtml(fmtDuration(a.duration_seconds))}</td>
            <td>${actions}</td>
          </tr>`;
        })
        .join('');
    }

    const tBody = byId('thresholds-tbody');
    state.thresholds = threshRes.thresholds || [];
    tBody.innerHTML = state.thresholds
      .map(
        (t) => `<tr data-thresh-row="${escapeHtml(t.metric)}">
          <td><strong>${escapeHtml(t.label)}</strong> (${escapeHtml(t.unit)})</td>
          <td class="num"><input type="number" step="any" aria-label="${escapeHtml(t.label)} warning min" data-field="warning_min" value="${t.warning_min ?? ''}" ${admin ? '' : 'disabled'} /></td>
          <td class="num"><input type="number" step="any" aria-label="${escapeHtml(t.label)} critical min" data-field="critical_min" value="${t.critical_min ?? ''}" ${admin ? '' : 'disabled'} /></td>
          <td class="num"><input type="number" step="any" aria-label="${escapeHtml(t.label)} warning max" data-field="warning_max" value="${t.warning_max ?? ''}" ${admin ? '' : 'disabled'} /></td>
          <td class="num"><input type="number" step="any" aria-label="${escapeHtml(t.label)} critical max" data-field="critical_max" value="${t.critical_max ?? ''}" ${admin ? '' : 'disabled'} /></td>
          <td class="num"><input type="number" step="any" aria-label="${escapeHtml(t.label)} hysteresis" data-field="hysteresis" value="${t.hysteresis}" ${admin ? '' : 'disabled'} /></td>
          <td class="num"><input type="number" step="1" aria-label="${escapeHtml(t.label)} cooldown seconds" data-field="cooldown_seconds" value="${t.cooldown_seconds}" ${admin ? '' : 'disabled'} /></td>
          <td>
            <label class="checkbox-inline">
              <input type="checkbox" aria-label="Mark ${escapeHtml(t.label)} calibrated" data-field="calibrated" ${t.provisional ? '' : 'checked'} ${admin ? '' : 'disabled'} />
              <span class="badge ${t.provisional ? 'badge-warn' : 'badge-ok'}">${t.provisional ? 'Provisional' : 'Calibrated'}</span>
            </label>
          </td>
          <td><button type="button" class="btn-sm btn-primary" data-save-thresh="${escapeHtml(t.metric)}" ${admin ? '' : 'disabled'}>Save</button></td>
        </tr>`,
      )
      .join('');
    renderOverviewChart();
    if (state.lastAnalytics) renderAnalyticsChart();
  } catch (err) {
    setToast(`Incidents error: ${err.message}`);
  }
}

async function loadTestingSessions() {
  try {
    const data = await LiveSource.listTestingSessions();
    const p = data.progress;
    const admin = isAdmin();
    byId('testing-progress-pct').textContent = `${p.percentComplete}% of ${p.targetHours}h`;
    byId('testing-progress-fill').style.width = `${p.percentComplete}%`;
    byId('testing-progress-bar-wrap').setAttribute('aria-valuenow', String(p.percentComplete));
    byId('test-hw-hours').textContent = `${p.genuineHardwareHours} h`;
    byId('test-hw-rem').textContent = `${p.remainingHardwareHours} h`;
    byId('test-sim-hours').textContent = `${p.simulatedHours} h`;

    const tbody = byId('testing-tbody');
    if (!data.sessions.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No testing sessions recorded yet.</td></tr>';
      return;
    }
    tbody.innerHTML = data.sessions
      .map(
        (s) => `<tr>
          <td><strong>${escapeHtml(s.title)}</strong></td>
          <td>${sourceBadgeHtml(s.source)}</td>
          <td class="mono">${escapeHtml(fmtTime(s.started_at))}</td>
          <td class="mono">${s.ended_at ? escapeHtml(fmtTime(s.ended_at)) : '<span class="badge badge-cyan">ACTIVE</span>'}</td>
          <td class="num">${escapeHtml(fmtDuration(s.duration_seconds))}</td>
          <td class="num">${s.actual_logs} / ${s.expected_logs}</td>
          <td class="num">${s.missing_intervals}</td>
          <td>${
            s.status === 'active'
              ? `<button type="button" class="btn-sm btn-primary" data-end-test="${escapeHtml(s.id)}" ${admin ? '' : 'disabled'}>End Session</button>`
              : `<span class="mono-dim">${escapeHtml(s.status.toUpperCase())}</span>`
          }</td>
        </tr>`,
      )
      .join('');
  } catch (err) {
    setToast(`Testing tracker error: ${err.message}`);
  }
}

async function loadSettingsAdminData() {
  await pollHealthAndAlerts();
  if (!isAdmin()) return;
  try {
    const [bRes, uRes, aRes] = await Promise.all([
      LiveSource.listBackups(),
      LiveSource.listUsers(),
      LiveSource.listAuditLogs(),
    ]);
    const bBody = byId('backups-tbody');
    bBody.innerHTML = bRes.backups.length
      ? bRes.backups
          .map(
            (b) => `<tr>
              <td><code class="backup-filename" title="${escapeHtml(b.filename)}">${escapeHtml(b.filename)}</code></td>
              <td class="num">${Math.round(b.sizeBytes / 1024)} KB</td>
              <td class="mono">${escapeHtml(fmtTime(b.createdAt))}</td>
              <td><button type="button" class="btn-sm btn-warn" data-restore-backup="${escapeHtml(b.filename)}">Restore</button></td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="4" class="empty-cell">No backups created yet.</td></tr>';

    const uBody = byId('users-tbody');
    const currentUserId = state.auth.user?.id;
    uBody.innerHTML = uRes.users
      .map((u) => {
        const isSelf = u.id === currentUserId;
        const isActive = Boolean(u.active);
        return `<tr>
          <td><strong>${escapeHtml(u.username)}</strong>${isSelf ? ' <span class="mono-dim">(you)</span>' : ''}</td>
          <td><span class="badge ${u.role === 'admin' ? 'badge-cyan' : 'badge-neutral'}">${escapeHtml(u.role.toUpperCase())}</span></td>
          <td><span class="badge ${isActive ? 'badge-ok' : 'badge-danger'}">${isActive ? 'ACTIVE' : 'DISABLED'}</span></td>
          <td class="mono" title="${escapeHtml(fmtTime(u.created_at))}">${escapeHtml(u.created_at ? new Date(u.created_at).toLocaleDateString() : '--')}</td>
          <td><button type="button" class="btn-sm ${isActive ? 'btn-warn' : 'btn-primary'}" data-toggle-user="${escapeHtml(u.id)}" data-next-active="${isActive ? '0' : '1'}" data-username="${escapeHtml(u.username)}" ${isSelf ? 'disabled' : ''}>${isActive ? 'Disable' : 'Enable'}</button></td>
        </tr>`;
      })
      .join('');

    const aBody = byId('audit-tbody');
    aBody.innerHTML = aRes.logs.length
      ? aRes.logs
          .map(
            (l) => `<tr>
              <td class="mono">${escapeHtml(fmtTime(l.created_at))}</td>
              <td>${escapeHtml(l.actor)}</td>
              <td class="mono">${escapeHtml(l.role || '--')}</td>
              <td><code>${escapeHtml(l.action)}</code></td>
              <td class="mono">${escapeHtml(l.target_type || '')} ${escapeHtml(l.target_id ? String(l.target_id).slice(0, 12) : '')}</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="5" class="empty-cell">No audit events recorded.</td></tr>';
  } catch {
    // ignore
  }
}

function onPageActivated(name) {
  state.activePage = name;
  if (name === 'auto') loadAutoLogs();
  else if (name === 'maintenance') {
    loadCommandsTable();
    loadModeHistory();
  } else if (name === 'sleep') loadSleepHistory();
  else if (name === 'logs') loadSensorLogsTable(false);
  else if (name === 'analytics') loadAnalytics();
  else if (name === 'alerts') loadAlertsAndThresholds();
  else if (name === 'testing') loadTestingSessions();
  else if (name === 'settings') loadSettingsAdminData();
}

function triggerReportDownload(format, overrides = {}) {
  const q = new URLSearchParams();
  q.set('type', overrides.type || byId('rep-type')?.value || 'sensor');
  q.set('source', overrides.source || byId('rep-source')?.value || 'all');
  const from = overrides.from ?? toIsoLocalInput('rep-from');
  const to = overrides.to ?? toIsoLocalInput('rep-to');
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (overrides.recordKind) q.set('recordKind', overrides.recordKind);
  const url = `/api/v1/reports/${format}?${q.toString()}`;
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setToast(`Started ${format.toUpperCase()} download from SQLite database.`);
}

function bindOverviewChartHover() {
  const svg = byId('overview-chart-svg');
  const readout = byId('overview-chart-hover');
  if (!svg || !readout || typeof svg.addEventListener !== 'function') return;

  svg.addEventListener('pointermove', (e) => {
    const recent = state.samples.slice(-CHART_SAMPLES);
    if (!recent.length) return;
    const rect = svg.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (recent.length - 1));
    const sample = recent[idx];
    if (!sample) return;
    const metricKey = METRIC_META[state.overviewMetric] ? state.overviewMetric : 'pm25';
    const meta = METRIC_META[metricKey];
    const val = sample[meta.sampleKey];
    const unit = metricKey === 'tvoc' && sample.gasUnit ? sample.gasUnit : meta.unit;
    const formatted =
      typeof val === 'number' && Number.isFinite(val)
        ? `${meta.decimals > 0 && metricKey !== 'pm25' ? val.toFixed(meta.decimals) : val} ${unit}`
        : '--';
    readout.textContent = `${fmtShortTime(sample.timestamp)} · ${meta.label} ${formatted}`;
  });

  svg.addEventListener('pointerleave', () => {
    readout.textContent = '';
  });
}

function bindUiEvents() {
  bindOverviewChartHover();

  // Multi-sensor trend switchers (Overview & Analytics)
  document.querySelectorAll('[data-overview-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.overviewMetric;
      if (!METRIC_META[m]) return;
      state.overviewMetric = m;
      if (byId('overview-chart-hover')) byId('overview-chart-hover').textContent = '';
      renderOverviewChart();
    });
  });

  document.querySelectorAll('[data-analytics-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.analyticsMetric;
      if (!METRIC_META[m]) return;
      state.analyticsMetric = m;
      renderAnalyticsChart();
    });
  });

  byId('analytics-clear-compare')?.addEventListener('click', () => {
    if (byId('analytics-compare-from')) byId('analytics-compare-from').value = '';
    if (byId('analytics-compare-to')) byId('analytics-compare-to').value = '';
    if (byId('analytics-compare-panel')) byId('analytics-compare-panel').hidden = true;
    loadAnalytics();
  });

  byId('logout-btn')?.addEventListener('click', async () => {
    try {
      await LiveSource.authLogout();
    } catch {
      // redirect regardless so local view clears
    }
    redirectToLogin('?signedout=1');
  });

  // Re-verify session if browser restores page from bfcache (back-button after logout)
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pageshow', (event) => {
      if (event && event.persisted) {
        refreshAuthState();
      }
    });
  }

  // Quick mode buttons
  document.querySelectorAll('[data-quick-mode]').forEach((btn) => {
    btn.addEventListener('click', () =>
      requireAdminAction(async () => {
        const mode = btn.dataset.quickMode;
        if (mode === 'SLEEP') {
          const ok = await confirmAction({
            title: 'Send SLEEP command?',
            message:
              'This instructs the Arduino microcontroller to enter low-power sleep and pauses live sensor readings until a WAKE command is acknowledged.',
            confirmLabel: 'Send SLEEP',
            tone: 'btn-warn',
          });
          if (!ok) return;
          await LiveSource.sendSleep();
        } else {
          await LiveSource.sendMode(mode);
        }
        setToast(`Queued ${mode} command. Waiting for device acknowledgment…`);
        await pollLive();
        loadCommandsTable();
        loadModeHistory();
      }),
    );
  });

  byId('btn-enter-auto')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      await LiveSource.sendMode('AUTO');
      setToast('Queued AUTO mode command.');
      await pollLive();
      loadModeHistory();
    }),
  );
  byId('btn-enter-maint')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      await LiveSource.sendMode('MAINTENANCE');
      setToast('Queued MAINTENANCE mode command.');
      await pollLive();
      loadCommandsTable();
      loadModeHistory();
    }),
  );
  byId('btn-return-auto')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      await LiveSource.sendMode('AUTO');
      setToast('Queued return to AUTO mode.');
      await pollLive();
      loadCommandsTable();
      loadModeHistory();
    }),
  );

  // Sensor checks
  document.querySelectorAll('.btn-sensor-check').forEach((btn) => {
    btn.addEventListener('click', () =>
      requireAdminAction(async () => {
        await LiveSource.sendSensorCheck(btn.dataset.sensor);
        setToast(`Queued on-demand sensor check (${btn.dataset.sensor}).`);
        loadCommandsTable();
      }),
    );
  });

  // Manual fan controls
  document.querySelectorAll('.btn-fan').forEach((btn) => {
    btn.addEventListener('click', () =>
      requireAdminAction(async () => {
        await LiveSource.sendFan(btn.dataset.fanMode);
        setToast(`Queued manual extractor command: ${btn.dataset.fanMode}. Awaiting device ACK…`);
        loadCommandsTable();
      }),
    );
  });

  // Sleep & Wake
  byId('btn-sleep-cmd')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      const ok = await confirmAction({
        title: 'Send SLEEP command?',
        message:
          'The Arduino will enter SLEEP_MODE_PWR_DOWN and live telemetry will pause while the ESP remains online listening for WAKE.',
        confirmLabel: 'Send SLEEP',
        tone: 'btn-warn',
      });
      if (!ok) return;
      await LiveSource.sendSleep();
      setToast('Queued SLEEP command. Waiting for device acknowledgment…');
      await pollLive();
      loadSleepHistory();
    }),
  );
  byId('btn-wake-cmd')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      await LiveSource.sendWake();
      setToast('Queued WAKE command (→ AUTO). Waiting for device confirmation…');
      await pollLive();
      loadSleepHistory();
    }),
  );

  // Filters, pagination & refresh buttons
  byId('auto-log-source')?.addEventListener('change', loadAutoLogs);
  byId('auto-refresh-logs')?.addEventListener('click', loadAutoLogs);
  byId('refresh-commands-btn')?.addEventListener('click', loadCommandsTable);
  byId('refresh-mode-history-btn')?.addEventListener('click', loadModeHistory);
  byId('sleep-source-filter')?.addEventListener('change', loadSleepHistory);
  byId('refresh-sleep-btn')?.addEventListener('click', loadSleepHistory);
  byId('logs-apply-btn')?.addEventListener('click', () => loadSensorLogsTable(true));
  byId('logs-prev-btn')?.addEventListener('click', () => {
    state.logsOffset = Math.max(0, state.logsOffset - LOGS_PAGE_SIZE);
    loadSensorLogsTable(false);
  });
  byId('logs-next-btn')?.addEventListener('click', () => {
    if (state.logsOffset + LOGS_PAGE_SIZE < state.logsTotal) {
      state.logsOffset += LOGS_PAGE_SIZE;
      loadSensorLogsTable(false);
    }
  });
  byId('analytics-run-btn')?.addEventListener('click', loadAnalytics);
  byId('alerts-status-filter')?.addEventListener('change', loadAlertsAndThresholds);
  byId('refresh-alerts-btn')?.addEventListener('click', loadAlertsAndThresholds);
  byId('refresh-testing-btn')?.addEventListener('click', loadTestingSessions);
  byId('testing-export-pdf')?.addEventListener('click', () =>
    triggerReportDownload('pdf', { type: 'testing', source: 'all' }),
  );
  byId('refresh-audit-btn')?.addEventListener('click', loadSettingsAdminData);

  // Report downloads
  byId('download-pdf-btn')?.addEventListener('click', () => triggerReportDownload('pdf'));
  byId('download')?.addEventListener('click', () => triggerReportDownload('csv'));
  byId('logs-export-csv')?.addEventListener('click', () =>
    triggerReportDownload('csv', {
      type: 'sensor',
      source: byId('logs-source')?.value || 'all',
      recordKind: byId('logs-kind')?.value || 'all',
      from: toIsoLocalInput('logs-from'),
      to: toIsoLocalInput('logs-to'),
    }),
  );
  byId('logs-export-pdf')?.addEventListener('click', () =>
    triggerReportDownload('pdf', {
      type: 'sensor',
      source: byId('logs-source')?.value || 'all',
      recordKind: byId('logs-kind')?.value || 'all',
      from: toIsoLocalInput('logs-from'),
      to: toIsoLocalInput('logs-to'),
    }),
  );

  // Incidents ack/resolve & thresholds save via delegation
  byId('alerts-tbody')?.addEventListener('click', (e) => {
    const ackId = e.target.getAttribute('data-ack-alert');
    const resId = e.target.getAttribute('data-resolve-alert');
    if (ackId) {
      requireAdminAction(async () => {
        await LiveSource.ackAlert(ackId);
        setToast('Incident acknowledged.');
        loadAlertsAndThresholds();
      });
    } else if (resId) {
      requireAdminAction(async () => {
        await LiveSource.resolveAlert(resId);
        setToast('Incident resolved.');
        loadAlertsAndThresholds();
        pollHealthAndAlerts();
      });
    }
  });

  byId('thresholds-tbody')?.addEventListener('click', (e) => {
    const metric = e.target.getAttribute('data-save-thresh');
    if (!metric) return;
    requireAdminAction(async () => {
      const row = e.target.closest('tr');
      const patch = {};
      row.querySelectorAll('input[data-field]').forEach((inp) => {
        if (inp.dataset.field === 'calibrated') {
          patch.provisional = !inp.checked;
        } else {
          patch[inp.dataset.field] = inp.value === '' ? null : Number(inp.value);
        }
      });
      await LiveSource.updateThreshold(metric, patch);
      setToast(`Updated ${metric.toUpperCase()} threshold.`);
      await loadAlertsAndThresholds();
    });
  });

  // Testing sessions start / end
  byId('start-testing-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    requireAdminAction(async () => {
      await LiveSource.startTestingSession({
        title: byId('test-title').value,
        source: byId('test-source').value,
        notes: byId('test-notes').value,
      });
      byId('test-title').value = '';
      byId('test-notes').value = '';
      setToast('Testing session started.');
      loadTestingSessions();
    });
  });

  byId('testing-tbody')?.addEventListener('click', (e) => {
    const id = e.target.getAttribute('data-end-test');
    if (!id) return;
    requireAdminAction(async () => {
      await LiveSource.endTestingSession(id, 'completed');
      setToast('Testing session completed and saved to database.');
      loadTestingSessions();
    });
  });

  // Sync, AP config, Backups, Users
  byId('btn-sync-now')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      await LiveSource.triggerSync();
      setToast('Synchronization cycle executed.');
      pollHealthAndAlerts();
    }),
  );
  byId('btn-sync-retry')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      await LiveSource.retrySync();
      setToast('Requeued failed sync records.');
      pollHealthAndAlerts();
    }),
  );
  byId('ap-config-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    requireAdminAction(async () => {
      await LiveSource.sendApConfig({
        staSsid: byId('ap-ssid').value.trim(),
        serverUrl: byId('ap-server-url').value.trim(),
        logIntervalSeconds: Number(byId('ap-interval').value),
      });
      setToast('Queued device configuration update command.');
    });
  });
  byId('btn-purge-simulated')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      const ok = await confirmAction({
        title: 'Clear all simulated test data?',
        message:
          'This permanently deletes all simulated (source="test") sensor readings, alerts, sessions, and commands from SQLite. Genuine hardware records, user accounts, and threshold settings are preserved.',
        confirmLabel: 'Clear Simulated Data',
        tone: 'btn-danger',
      });
      if (!ok) return;
      const res = await LiveSource.purgeSimulatedData();
      const d = res.deleted || {};
      state.samples = [];
      state.count = 0;
      state.pmCount = 0;
      state.totalPM = 0;
      state.lastLiveId = null;
      setToast(
        `Cleared simulated records (${d.sensor_readings || 0} readings, ${d.alerts || 0} alerts, ${d.hardware_commands || 0} commands). Genuine hardware data preserved.`,
      );
      await Promise.all([loadSettingsAdminData(), pollLive(), hydrateRecentChart()]);
      renderOverviewChart();
    }),
  );
  byId('btn-create-backup')?.addEventListener('click', () =>
    requireAdminAction(async () => {
      const res = await LiveSource.createBackup();
      setToast(`Created SQLite backup: ${res.backup.filename}`);
      loadSettingsAdminData();
    }),
  );
  byId('backups-tbody')?.addEventListener('click', (e) => {
    const file = e.target.getAttribute('data-restore-backup');
    if (!file) return;
    requireAdminAction(async () => {
      const ok = await confirmAction({
        title: 'Restore SQLite backup?',
        message: `This replaces the active SQLite database with ${file} after verifying integrity and saving a pre-restore snapshot.`,
        confirmLabel: 'Restore Backup',
        tone: 'btn-danger',
      });
      if (!ok) return;
      await LiveSource.restoreBackup(file);
      setToast(`Restored SQLite database from ${file}.`);
      loadSettingsAdminData();
      pollLive();
    });
  });
  byId('create-user-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    requireAdminAction(async () => {
      await LiveSource.createUser({
        username: byId('new-username').value.trim(),
        password: byId('new-password').value,
        role: byId('new-role').value,
      });
      byId('new-username').value = '';
      byId('new-password').value = '';
      setToast('Created user account.');
      loadSettingsAdminData();
    });
  });
  byId('users-tbody')?.addEventListener('click', (e) => {
    const userId = e.target.getAttribute('data-toggle-user');
    if (!userId) return;
    const nextActive = e.target.getAttribute('data-next-active') === '1';
    const username = e.target.getAttribute('data-username') || 'this user';
    requireAdminAction(async () => {
      if (!nextActive) {
        const ok = await confirmAction({
          title: `Disable account "${username}"?`,
          message:
            'Disabling this account signs out any active sessions immediately and prevents future sign-ins until re-enabled.',
          confirmLabel: 'Disable Account',
          tone: 'btn-warn',
        });
        if (!ok) return;
      }
      await LiveSource.setUserStatus(userId, nextActive);
      setToast(
        nextActive
          ? `Re-enabled account "${username}".`
          : `Disabled account "${username}" and revoked active sessions.`,
      );
      loadSettingsAdminData();
    });
  });
  byId('change-password-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const currentInput = byId('cp-current');
    const nextInput = byId('cp-new');
    const currentPassword = currentInput ? currentInput.value : '';
    const newPassword = nextInput ? nextInput.value : '';
    if (newPassword.length < 8) {
      setToast('New password must be at least 8 characters long.');
      return;
    }
    try {
      await LiveSource.changePassword(currentPassword, newPassword);
      if (currentInput) currentInput.value = '';
      if (nextInput) nextInput.value = '';
      setToast('Password updated. Other sessions for your account have been signed out.');
    } catch (err) {
      setToast(`Error: ${err.message}`);
    }
  });
}

async function hydrateRecentChart() {
  if (typeof LiveSource.listLogs !== 'function' || state.samples.length > 0) return;
  try {
    const data = await LiveSource.listLogs({ limit: CHART_SAMPLES, order: 'desc' });
    if (!data || !Array.isArray(data.readings) || !data.readings.length) return;
    const chronological = [...data.readings].reverse();
    for (const r of chronological) {
      if (state.samples.some((s) => s.id === r.id)) continue;
      state.count++;
      if (r.pm25 !== null && r.pm25 !== undefined) {
        state.totalPM += r.pm25;
        state.pmCount++;
      }
      state.samples.push({
        id: r.id,
        timestamp: r.capturedAt,
        pm: r.pm25,
        gas: r.gas?.value ?? null,
        gasUnit: r.gas?.unit || 'ppb',
        temperature: r.temperature,
        humidity: r.humidity,
        fan: r.fan?.mode || '--',
        source: r.source,
      });
      state.lastLiveId = r.id;
    }
    if (state.samples.length > 0) {
      if (byId('sample-count')) byId('sample-count').textContent = state.count;
      renderOverviewChart();
    }
  } catch {
    // non-fatal
  }
}

function startMonitoring() {
  if (state.started !== null) return;
  state.started = Date.now();
  showConnection('CONNECTING', 'Checking device connection and SQLite database.', false);
  refreshAuthState();
  hydrateRecentChart();
  pollLive();
  pollHealthAndAlerts();
  setInterval(pollLive, POLL_INTERVAL_MS);
  setInterval(pollHealthAndAlerts, HEALTH_POLL_MS);
}

bindUiEvents();
