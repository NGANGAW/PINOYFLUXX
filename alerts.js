'use strict';

const crypto = require('node:crypto');

function createAlertService({ db, now = Date.now }) {
  function getThresholds() {
    return db
      .prepare('SELECT * FROM environmental_thresholds ORDER BY metric ASC')
      .all();
  }

  function updateThreshold(metric, patch, actor = 'admin') {
    const existing = db
      .prepare('SELECT * FROM environmental_thresholds WHERE metric = ?')
      .get(metric);
    if (!existing) {
      throw new Error(`Unknown threshold metric: ${metric}`);
    }

    const numOrNull = (val, fallback) => {
      if (val === undefined) return fallback;
      if (val === null || val === '') return null;
      const n = Number(val);
      if (!Number.isFinite(n)) throw new Error('Threshold values must be finite numbers.');
      return n;
    };

    const next = {
      metric,
      label: patch.label ? String(patch.label).slice(0, 80) : existing.label,
      unit: existing.unit,
      warning_min: numOrNull(patch.warning_min, existing.warning_min),
      warning_max: numOrNull(patch.warning_max, existing.warning_max),
      critical_min: numOrNull(patch.critical_min, existing.critical_min),
      critical_max: numOrNull(patch.critical_max, existing.critical_max),
      hysteresis: Math.max(0, Number(patch.hysteresis ?? existing.hysteresis) || 0),
      cooldown_seconds: Math.max(
        10,
        Math.round(Number(patch.cooldown_seconds ?? existing.cooldown_seconds) || 180),
      ),
      provisional:
        patch.provisional !== undefined
          ? patch.provisional
            ? 1
            : 0
          : existing.provisional,
      recommendation_warning:
        patch.recommendation_warning !== undefined
          ? String(patch.recommendation_warning).slice(0, 400)
          : existing.recommendation_warning,
      recommendation_critical:
        patch.recommendation_critical !== undefined
          ? String(patch.recommendation_critical).slice(0, 400)
          : existing.recommendation_critical,
      updated_at: new Date(now()).toISOString(),
      updated_by: actor,
    };

    if (
      next.warning_max !== null &&
      next.critical_max !== null &&
      next.warning_max > next.critical_max
    ) {
      throw new Error('warning_max cannot exceed critical_max.');
    }
    if (
      next.warning_min !== null &&
      next.critical_min !== null &&
      next.warning_min < next.critical_min
    ) {
      throw new Error('warning_min cannot be below critical_min.');
    }

    db.prepare(
      `UPDATE environmental_thresholds
       SET label = ?, warning_min = ?, warning_max = ?, critical_min = ?, critical_max = ?,
           hysteresis = ?, cooldown_seconds = ?, provisional = ?,
           recommendation_warning = ?, recommendation_critical = ?,
           updated_at = ?, updated_by = ?
       WHERE metric = ?`,
    ).run(
      next.label,
      next.warning_min,
      next.warning_max,
      next.critical_min,
      next.critical_max,
      next.hysteresis,
      next.cooldown_seconds,
      next.provisional,
      next.recommendation_warning,
      next.recommendation_critical,
      next.updated_at,
      next.updated_by,
      metric,
    );

    db.enqueueSync('environmental_thresholds', metric, next);
    return next;
  }

  function evaluateMetric(value, threshold) {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      return { level: 'unavailable', breachedThreshold: null };
    }
    if (threshold.critical_max !== null && value >= threshold.critical_max) {
      return { level: 'critical', direction: 'high', breachedThreshold: threshold.critical_max };
    }
    if (threshold.critical_min !== null && value <= threshold.critical_min) {
      return { level: 'critical', direction: 'low', breachedThreshold: threshold.critical_min };
    }
    if (threshold.warning_max !== null && value >= threshold.warning_max) {
      return { level: 'warning', direction: 'high', breachedThreshold: threshold.warning_max };
    }
    if (threshold.warning_min !== null && value <= threshold.warning_min) {
      return { level: 'warning', direction: 'low', breachedThreshold: threshold.warning_min };
    }
    return { level: 'normal', breachedThreshold: null };
  }

  function isRecovered(value, threshold) {
    if (value === null || value === undefined || !Number.isFinite(value)) return false;
    const h = threshold.hysteresis || 0;
    const highOk =
      threshold.warning_max === null || value <= threshold.warning_max - h;
    const lowOk =
      threshold.warning_min === null || value >= threshold.warning_min + h;
    return highOk && lowOk;
  }

  function getRecommendations(reading) {
    if (!reading) return [];
    const thresholds = getThresholds();
    const values = {
      pm25: reading.pm25,
      tvoc: reading.gas ? reading.gas.value : reading.gas_value,
      temperature: reading.temperature,
      humidity: reading.humidity,
    };

    const items = [];
    for (const t of thresholds) {
      const val = values[t.metric];
      const evalRes = evaluateMetric(val, t);
      if (evalRes.level === 'warning' || evalRes.level === 'critical') {
        items.push({
          metric: t.metric,
          label: t.label,
          severity: evalRes.level,
          measuredValue: val,
          thresholdValue: evalRes.breachedThreshold,
          unit: t.unit,
          provisional: Boolean(t.provisional),
          recommendation:
            evalRes.level === 'critical'
              ? t.recommendation_critical
              : t.recommendation_warning,
        });
      } else if (evalRes.level === 'unavailable') {
        items.push({
          metric: t.metric,
          label: t.label,
          severity: 'info',
          measuredValue: null,
          thresholdValue: null,
          unit: t.unit,
          provisional: Boolean(t.provisional),
          recommendation: `${t.label} reading is currently unavailable (sensor warming up, missing, or disconnected). Verify wiring and sensor readiness before relying on this metric.`,
        });
      }
    }
    return items;
  }

  function triggerOrUpdateAlert({
    deviceId,
    source,
    metric,
    category,
    severity,
    title,
    message,
    recommendation = null,
    measuredValue = null,
    thresholdValue = null,
    unit = null,
    cooldownSeconds = 180,
  }) {
    const ts = new Date(now()).toISOString();
    const existing = db
      .prepare(
        `SELECT * FROM alerts
         WHERE device_id = ? AND source = ? AND metric = ? AND category = ?
           AND status IN ('open', 'acknowledged')
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .get(deviceId, source, metric, category);

    if (existing) {
      const elapsedSec =
        (now() - Date.parse(existing.last_triggered_at)) / 1000;
      const escalated =
        existing.severity === 'warning' && severity === 'critical';
      if (elapsedSec < cooldownSeconds && !escalated) {
        // Suppress repeated spam within cooldown window
        return existing;
      }
      const nextSeverity = escalated ? severity : existing.severity;
      const nextCount = existing.occurrence_count + 1;
      const updated = {
        ...existing,
        severity: nextSeverity,
        title,
        message,
        recommendation,
        measured_value: measuredValue,
        threshold_value: thresholdValue,
        unit,
        occurrence_count: nextCount,
        last_triggered_at: ts,
      };
      db.prepare(
        `UPDATE alerts
         SET severity = ?, title = ?, message = ?, recommendation = ?,
             measured_value = ?, threshold_value = ?, unit = ?,
             occurrence_count = ?, last_triggered_at = ?
         WHERE id = ?`,
      ).run(
        updated.severity,
        updated.title,
        updated.message,
        updated.recommendation,
        updated.measured_value,
        updated.threshold_value,
        updated.unit,
        updated.occurrence_count,
        updated.last_triggered_at,
        existing.id,
      );
      db.enqueueSync('alerts', existing.id, updated);
      return updated;
    }

    const alert = {
      id: crypto.randomUUID(),
      device_id: deviceId,
      source,
      metric,
      category,
      severity,
      status: 'open',
      title,
      message,
      recommendation,
      measured_value: measuredValue,
      threshold_value: thresholdValue,
      unit,
      occurrence_count: 1,
      started_at: ts,
      last_triggered_at: ts,
      acknowledged_at: null,
      acknowledged_by: null,
      resolved_at: null,
      resolved_by: null,
      duration_seconds: null,
    };

    db.prepare(
      `INSERT INTO alerts (
        id, device_id, source, metric, category, severity, status, title, message,
        recommendation, measured_value, threshold_value, unit, occurrence_count,
        started_at, last_triggered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      alert.id,
      alert.device_id,
      alert.source,
      alert.metric,
      alert.category,
      alert.severity,
      alert.status,
      alert.title,
      alert.message,
      alert.recommendation,
      alert.measured_value,
      alert.threshold_value,
      alert.unit,
      alert.occurrence_count,
      alert.started_at,
      alert.last_triggered_at,
    );
    db.enqueueSync('alerts', alert.id, alert);
    return alert;
  }

  function autoResolveByKey(deviceId, source, metric, category, actor = 'system') {
    const open = db
      .prepare(
        `SELECT * FROM alerts
         WHERE device_id = ? AND source = ? AND metric = ? AND category = ?
           AND status IN ('open', 'acknowledged')`,
      )
      .all(deviceId, source, metric, category);

    const ts = new Date(now()).toISOString();
    for (const row of open) {
      const durationSec = Math.max(
        0,
        Math.round((now() - Date.parse(row.started_at)) / 1000),
      );
      const updated = {
        ...row,
        status: 'resolved',
        resolved_at: ts,
        resolved_by: actor,
        duration_seconds: durationSec,
      };
      db.prepare(
        `UPDATE alerts
         SET status = 'resolved', resolved_at = ?, resolved_by = ?, duration_seconds = ?
         WHERE id = ?`,
      ).run(ts, actor, durationSec, row.id);
      db.enqueueSync('alerts', row.id, updated);
    }
  }

  function processReading(reading) {
    const thresholds = getThresholds();
    const values = {
      pm25: reading.pm25,
      tvoc: reading.gas ? reading.gas.value : reading.gas_value,
      temperature: reading.temperature,
      humidity: reading.humidity,
    };
    const deviceId = reading.deviceId || reading.device_id;
    const source = reading.source;

    // Resolve any active connectivity / stale alerts since a fresh valid reading arrived
    autoResolveByKey(deviceId, source, 'esp_connection', 'connectivity', 'system');
    autoResolveByKey(deviceId, source, 'sensor_stream', 'stale_data', 'system');

    const triggered = [];
    for (const t of thresholds) {
      const val = values[t.metric];
      const evalRes = evaluateMetric(val, t);
      if (evalRes.level === 'warning' || evalRes.level === 'critical') {
        const provisionalNote = t.provisional ? ' [Provisional Threshold]' : '';
        const alert = triggerOrUpdateAlert({
          deviceId,
          source,
          metric: t.metric,
          category: 'threshold',
          severity: evalRes.level,
          title: `${t.label} ${evalRes.level.toUpperCase()}${provisionalNote}`,
          message: `${t.label} measured ${val} ${t.unit} (threshold ${evalRes.breachedThreshold} ${t.unit}).`,
          recommendation:
            evalRes.level === 'critical'
              ? t.recommendation_critical
              : t.recommendation_warning,
          measuredValue: val,
          thresholdValue: evalRes.breachedThreshold,
          unit: t.unit,
          cooldownSeconds: t.cooldown_seconds,
        });
        triggered.push(alert);
      } else if (isRecovered(val, t)) {
        autoResolveByKey(deviceId, source, t.metric, 'threshold', 'system');
      }
    }
    return triggered;
  }

  function recordInvalidReading({ deviceId, source = 'hardware', reason }) {
    return triggerOrUpdateAlert({
      deviceId,
      source,
      metric: 'sensor_payload',
      category: 'invalid_data',
      severity: 'warning',
      title: 'Invalid Sensor Payload Rejected',
      message: `Device payload rejected by validation: ${reason}. Note: rejected data may indicate formatting, wiring, or warm-up issues rather than confirmed hardware failure.`,
      recommendation:
        'Check serial/JSON formatting, NTP clock synchronization, and sensor warm-up state.',
      cooldownSeconds: 120,
    });
  }

  function recordConnectivityIssue({ deviceId, source = 'hardware', category, title, message }) {
    return triggerOrUpdateAlert({
      deviceId,
      source,
      metric: category === 'connectivity' ? 'esp_connection' : 'sensor_stream',
      category,
      severity: 'warning',
      title,
      message,
      recommendation:
        'Verify power supply, Wi-Fi connectivity, local server reachability, and Arduino-to-ESP link.',
      cooldownSeconds: 300,
    });
  }

  function acknowledgeAlert(id, actor) {
    const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id);
    if (!row) throw new Error('Alert not found.');
    if (row.status === 'resolved') return row;
    const ts = new Date(now()).toISOString();
    const updated = {
      ...row,
      status: 'acknowledged',
      acknowledged_at: ts,
      acknowledged_by: actor,
    };
    db.prepare(
      `UPDATE alerts SET status = 'acknowledged', acknowledged_at = ?, acknowledged_by = ? WHERE id = ?`,
    ).run(ts, actor, id);
    db.enqueueSync('alerts', id, updated);
    return updated;
  }

  function resolveAlert(id, actor) {
    const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id);
    if (!row) throw new Error('Alert not found.');
    if (row.status === 'resolved') return row;
    const ts = new Date(now()).toISOString();
    const durationSec = Math.max(
      0,
      Math.round((now() - Date.parse(row.started_at)) / 1000),
    );
    const updated = {
      ...row,
      status: 'resolved',
      resolved_at: ts,
      resolved_by: actor,
      duration_seconds: durationSec,
    };
    db.prepare(
      `UPDATE alerts SET status = 'resolved', resolved_at = ?, resolved_by = ?, duration_seconds = ? WHERE id = ?`,
    ).run(ts, actor, durationSec, id);
    db.enqueueSync('alerts', id, updated);
    return updated;
  }

  function listAlerts({ source, status, severity, limit = 100 } = {}) {
    const where = [];
    const params = [];
    if (source && source !== 'all') {
      where.push('source = ?');
      params.push(source);
    }
    if (status && status !== 'all') {
      if (status === 'active') {
        where.push("status IN ('open', 'acknowledged')");
      } else {
        where.push('status = ?');
        params.push(status);
      }
    }
    if (severity && severity !== 'all') {
      where.push('severity = ?');
      params.push(severity);
    }
    const sql = `SELECT * FROM alerts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY started_at DESC LIMIT ?`;
    params.push(Math.min(Math.max(1, Number(limit) || 100), 500));
    return db.prepare(sql).all(...params);
  }

  return {
    getThresholds,
    updateThreshold,
    evaluateMetric,
    getRecommendations,
    processReading,
    triggerOrUpdateAlert,
    autoResolveByKey,
    recordInvalidReading,
    recordConnectivityIssue,
    acknowledgeAlert,
    resolveAlert,
    listAlerts,
  };
}

module.exports = { createAlertService };
