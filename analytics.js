'use strict';

// Database-backed environmental analytics engine.
// All statistics come strictly from SQLite records; never fabricates results.

function createAnalyticsService({ db, alerts, deviceId = 'workstation-01', logIntervalSeconds = 180 }) {
  function fetchRows({ targetDeviceId = deviceId, source = 'all', from = null, to = null } = {}) {
    const where = ['device_id = ?'];
    const params = [targetDeviceId];
    if (source && source !== 'all') {
      where.push('source = ?');
      params.push(source);
    }
    if (from) {
      where.push('captured_at >= ?');
      params.push(new Date(from).toISOString());
    }
    if (to) {
      where.push('captured_at <= ?');
      params.push(new Date(to).toISOString());
    }
    return db
      .prepare(
        `SELECT * FROM sensor_readings WHERE ${where.join(' AND ')} ORDER BY captured_at ASC`,
      )
      .all(...params);
  }

  function summarize(rows) {
    const metrics = [
      { key: 'pm25', field: 'pm25', unit: 'µg/m³' },
      { key: 'tvoc', field: 'gas_value', unit: 'ppb' },
      { key: 'temperature', field: 'temperature', unit: '°C' },
      { key: 'humidity', field: 'humidity', unit: '% RH' },
    ];
    const stats = {};
    for (const m of metrics) {
      const vals = rows
        .map((r) => r[m.field])
        .filter((v) => typeof v === 'number' && Number.isFinite(v));
      if (vals.length === 0) {
        stats[m.key] = {
          unit: m.unit,
          count: 0,
          missingCount: rows.length,
          min: null,
          max: null,
          avg: null,
        };
      } else {
        let min = vals[0];
        let max = vals[0];
        let sum = 0;
        for (const v of vals) {
          if (v < min) min = v;
          if (v > max) max = v;
          sum += v;
        }
        stats[m.key] = {
          unit: m.unit,
          count: vals.length,
          missingCount: rows.length - vals.length,
          min: round2(min),
          max: round2(max),
          avg: round2(sum / vals.length),
        };
      }
    }
    return stats;
  }

  function aggregateBuckets(rows, granularity = 'hourly') {
    const sliceLen = granularity === 'daily' ? 10 : 13;
    const buckets = new Map();
    for (const r of rows) {
      const key = r.captured_at.slice(0, sliceLen) + (granularity === 'daily' ? '' : ':00Z');
      if (!buckets.has(key)) {
        buckets.set(key, {
          bucket: key,
          count: 0,
          pm25: [],
          tvoc: [],
          temperature: [],
          humidity: [],
        });
      }
      const b = buckets.get(key);
      b.count++;
      if (isNum(r.pm25)) b.pm25.push(r.pm25);
      if (isNum(r.gas_value)) b.tvoc.push(r.gas_value);
      if (isNum(r.temperature)) b.temperature.push(r.temperature);
      if (isNum(r.humidity)) b.humidity.push(r.humidity);
    }
    return [...buckets.values()].map((b) => ({
      bucket: b.bucket,
      sampleCount: b.count,
      pm25Avg: avgOf(b.pm25),
      pm25Max: maxOf(b.pm25),
      tvocAvg: avgOf(b.tvoc),
      tvocMax: maxOf(b.tvoc),
      temperatureAvg: avgOf(b.temperature),
      humidityAvg: avgOf(b.humidity),
    }));
  }

  function computeExceedances(rows) {
    const thresholds = alerts ? alerts.getThresholds() : [];
    const maxStepSec = logIntervalSeconds * 1.5;
    const out = {};

    for (const t of thresholds) {
      const field = t.metric === 'tvoc' ? 'gas_value' : t.metric;
      let warningCount = 0;
      let criticalCount = 0;
      let warningDurationSec = 0;
      let criticalDurationSec = 0;

      for (let i = 0; i < rows.length; i++) {
        const val = rows[i][field];
        const res = alerts.evaluateMetric(val, t);
        if (res.level !== 'warning' && res.level !== 'critical') continue;

        let stepSec = logIntervalSeconds;
        if (i + 1 < rows.length) {
          const delta =
            (Date.parse(rows[i + 1].captured_at) - Date.parse(rows[i].captured_at)) / 1000;
          if (delta > 0 && delta <= maxStepSec) stepSec = delta;
          else if (delta > maxStepSec) stepSec = logIntervalSeconds;
        }

        if (res.level === 'critical') {
          criticalCount++;
          criticalDurationSec += stepSec;
        } else {
          warningCount++;
          warningDurationSec += stepSec;
        }
      }

      out[t.metric] = {
        label: t.label,
        unit: t.unit,
        provisional: Boolean(t.provisional),
        warningMax: t.warning_max,
        criticalMax: t.critical_max,
        warningCount,
        criticalCount,
        estimatedWarningMinutes: round2(warningDurationSec / 60),
        estimatedCriticalMinutes: round2(criticalDurationSec / 60),
      };
    }
    return out;
  }

  function computeCorrelations(rows) {
    const pairs = [
      { id: 'pm25_vs_tvoc', label: 'PM2.5 vs TVOC', a: 'pm25', b: 'gas_value' },
      { id: 'temp_vs_humidity', label: 'Temperature vs Humidity', a: 'temperature', b: 'humidity' },
      { id: 'pm25_vs_humidity', label: 'PM2.5 vs Humidity', a: 'pm25', b: 'humidity' },
    ];
    return pairs.map((p) => {
      const xs = [];
      const ys = [];
      for (const r of rows) {
        if (isNum(r[p.a]) && isNum(r[p.b])) {
          xs.push(r[p.a]);
          ys.push(r[p.b]);
        }
      }
      if (xs.length < 5) {
        return {
          id: p.id,
          label: p.label,
          status: 'insufficient_data',
          pairedSamples: xs.length,
          minRequired: 5,
          pearsonR: null,
          interpretation: 'At least 5 paired non-null readings are required.',
        };
      }
      const r = pearson(xs, ys);
      return {
        id: p.id,
        label: p.label,
        status: r === null ? 'constant_series' : 'computed',
        pairedSamples: xs.length,
        minRequired: 5,
        pearsonR: r === null ? null : round3(r),
        interpretation: interpretR(r),
      };
    });
  }

  function detectGaps(rows) {
    if (rows.length < 2) {
      return { gapCount: 0, maxGapSeconds: 0, expectedIntervalSeconds: logIntervalSeconds };
    }
    const thresholdSec = logIntervalSeconds * 1.5;
    let gapCount = 0;
    let maxGapSeconds = 0;
    for (let i = 1; i < rows.length; i++) {
      const deltaSec =
        (Date.parse(rows[i].captured_at) - Date.parse(rows[i - 1].captured_at)) / 1000;
      if (deltaSec > maxGapSeconds) maxGapSeconds = deltaSec;
      if (deltaSec > thresholdSec) {
        gapCount += Math.floor(deltaSec / logIntervalSeconds) - 1;
      }
    }
    return {
      gapCount,
      maxGapSeconds: Math.round(maxGapSeconds),
      expectedIntervalSeconds: logIntervalSeconds,
    };
  }

  function analyze({
    targetDeviceId = deviceId,
    source = 'all',
    from = null,
    to = null,
    compareFrom = null,
    compareTo = null,
    granularity = 'hourly',
  } = {}) {
    const rows = fetchRows({ targetDeviceId, source, from, to });
    const summary = summarize(rows);
    const series = aggregateBuckets(rows, granularity === 'daily' ? 'daily' : 'hourly');
    const exceedances = computeExceedances(rows);
    const correlations = computeCorrelations(rows);
    const gaps = detectGaps(rows);

    let comparison = null;
    if (compareFrom && compareTo) {
      const compRows = fetchRows({
        targetDeviceId,
        source,
        from: compareFrom,
        to: compareTo,
      });
      const compSummary = summarize(compRows);
      comparison = {
        from: compareFrom,
        to: compareTo,
        totalSamples: compRows.length,
        summary: compSummary,
        deltas: {
          pm25Avg: deltaOf(summary.pm25.avg, compSummary.pm25.avg),
          tvocAvg: deltaOf(summary.tvoc.avg, compSummary.tvoc.avg),
          temperatureAvg: deltaOf(summary.temperature.avg, compSummary.temperature.avg),
          humidityAvg: deltaOf(summary.humidity.avg, compSummary.humidity.avg),
        },
      };
    }

    const sourcesPresent = [...new Set(rows.map((r) => r.source))];
    const trendSummary = buildTrendSummary(rows, summary, source);

    return {
      deviceId: targetDeviceId,
      sourceFilter: source,
      sourcesPresent,
      containsSimulatedData: sourcesPresent.includes('test'),
      from,
      to,
      granularity: granularity === 'daily' ? 'daily' : 'hourly',
      totalSamples: rows.length,
      insufficientData: rows.length < 2,
      summary,
      series,
      exceedances,
      correlations,
      gaps,
      comparison,
      trendSummary,
    };
  }

  return { analyze, summarize };
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function round3(n) {
  return Math.round(n * 1000) / 1000;
}
function avgOf(arr) {
  if (!arr.length) return null;
  return round2(arr.reduce((a, b) => a + b, 0) / arr.length);
}
function maxOf(arr) {
  if (!arr.length) return null;
  return round2(Math.max(...arr));
}
function deltaOf(curr, prev) {
  if (!isNum(curr) || !isNum(prev)) return null;
  return round2(curr - prev);
}
function pearson(xs, ys) {
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX === 0 || denY === 0) return null;
  return num / Math.sqrt(denX * denY);
}
function interpretR(r) {
  if (r === null) return 'No variance in one or both metrics.';
  const abs = Math.abs(r);
  const dir = r >= 0 ? 'positive' : 'negative';
  if (abs >= 0.7) return `Strong ${dir} linear association (r=${round3(r)}).`;
  if (abs >= 0.4) return `Moderate ${dir} linear association (r=${round3(r)}).`;
  if (abs >= 0.2) return `Weak ${dir} linear association (r=${round3(r)}).`;
  return `Negligible linear association (r=${round3(r)}).`;
}
function buildTrendSummary(rows, summary, source) {
  if (rows.length === 0) {
    return 'No database records match the selected filters. Connect hardware or broaden the date range to compute analytics.';
  }
  if (rows.length === 1) {
    return 'Only 1 record is available in this range; collect additional 3-minute samples to establish trends.';
  }
  const parts = [];
  const label = source === 'test' ? 'Simulated test dataset' : source === 'hardware' ? 'Genuine hardware dataset' : 'Selected dataset';
  parts.push(`${label} contains ${rows.length} database records.`);
  if (isNum(summary.pm25.avg)) {
    parts.push(`PM2.5 averaged ${summary.pm25.avg} µg/m³ (range ${summary.pm25.min}–${summary.pm25.max} µg/m³).`);
  }
  if (isNum(summary.tvoc.avg)) {
    parts.push(`TVOC averaged ${summary.tvoc.avg} ppb (peak ${summary.tvoc.max} ppb).`);
  }
  return parts.join(' ');
}

module.exports = { createAnalyticsService };
