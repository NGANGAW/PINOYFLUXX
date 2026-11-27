'use strict';

// Persistent 180-second (3-minute) backend sensor logging service.
// Runs independently of whether any dashboard browser tab is open.
// Never fabricates readings when hardware is disconnected or sleeping.
// Strictly separates genuine 'hardware' records from development 'test' records.

const DEFAULT_LOG_INTERVAL_SECONDS = 180;
const INTERVAL_JITTER_TOLERANCE_MS = 5000;

function createLoggerService({
  db,
  alerts,
  deviceId = 'workstation-01',
  now = Date.now,
  logIntervalSeconds = DEFAULT_LOG_INTERVAL_SECONDS,
}) {
  const intervalSec = Math.max(10, Number(logIntervalSeconds) || DEFAULT_LOG_INTERVAL_SECONDS);

  function getLastPeriodic(targetDeviceId, source) {
    return db
      .prepare(
        `SELECT captured_at, received_at FROM sensor_readings
         WHERE device_id = ? AND source = ? AND record_kind = 'periodic'
         ORDER BY captured_at DESC
         LIMIT 1`,
      )
      .get(targetDeviceId, source);
  }

  function saveReading(reading, { recordKind = null, systemMode = 'AUTO' } = {}) {
    const receivedIso = reading.receivedAt || new Date(now()).toISOString();
    const capturedMs = Date.parse(reading.capturedAt);
    let kind = recordKind;

    if (!kind) {
      const lastPeriodic = getLastPeriodic(reading.deviceId, reading.source);
      if (!lastPeriodic) {
        kind = 'periodic';
      } else {
        const elapsedMs = capturedMs - Date.parse(lastPeriodic.captured_at);
        if (elapsedMs >= intervalSec * 1000 - INTERVAL_JITTER_TOLERANCE_MS) {
          kind = 'periodic';
        } else {
          kind = 'live';
        }
      }
    }

    const row = {
      id: `${reading.deviceId}:${reading.bootId}:${reading.sequence}`,
      device_id: reading.deviceId,
      source: reading.source,
      record_kind: kind,
      boot_id: reading.bootId,
      sequence: reading.sequence,
      captured_at: reading.capturedAt,
      received_at: receivedIso,
      pm25: reading.pm25,
      temperature: reading.temperature,
      humidity: reading.humidity,
      gas_model: reading.gas.model,
      gas_unit: reading.gas.unit,
      gas_value: reading.gas.value,
      fan_mode: reading.fan.mode,
      system_mode: systemMode,
      synced_at: null,
    };

    db.transaction(() => {
      db.prepare(
        `INSERT INTO sensor_readings (
          id, device_id, source, record_kind, boot_id, sequence,
          captured_at, received_at, pm25, temperature, humidity,
          gas_model, gas_unit, gas_value, fan_mode, system_mode, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        row.id,
        row.device_id,
        row.source,
        row.record_kind,
        row.boot_id,
        row.sequence,
        row.captured_at,
        row.received_at,
        row.pm25,
        row.temperature,
        row.humidity,
        row.gas_model,
        row.gas_unit,
        row.gas_value,
        row.fan_mode,
        row.system_mode,
      );

      db.prepare(
        `INSERT INTO device_boots (device_id, boot_id, last_sequence, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(device_id, boot_id) DO UPDATE SET
           last_sequence = MAX(device_boots.last_sequence, excluded.last_sequence),
           last_seen_at = excluded.last_seen_at`,
      ).run(
        reading.deviceId,
        reading.bootId,
        reading.sequence,
        receivedIso,
        receivedIso,
      );

      // Update device live state only for real-time readings (never let historical buffered backfill overwrite active bootId/state)
      if (kind !== 'buffered') {
        db.prepare(
          `INSERT INTO devices (
            device_id, display_name, esp_status, mcu_power_state,
            requested_mode, confirmed_mode, confirmed_fan_mode,
            last_heartbeat_at, last_reading_at, last_boot_id, last_sequence,
            source_type, updated_at
          ) VALUES (?, ?, 'online', 'awake', 'AUTO', ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(device_id) DO UPDATE SET
            esp_status = 'online',
            mcu_power_state = CASE
              WHEN devices.mcu_power_state IN ('unknown', 'wake_pending') THEN 'awake'
              ELSE devices.mcu_power_state
            END,
            confirmed_fan_mode = excluded.confirmed_fan_mode,
            last_heartbeat_at = excluded.last_heartbeat_at,
            last_reading_at = excluded.last_reading_at,
            last_boot_id = excluded.last_boot_id,
            last_sequence = excluded.last_sequence,
            source_type = excluded.source_type,
            updated_at = excluded.updated_at`,
        ).run(
          reading.deviceId,
          `Pinoyflux ${reading.deviceId}`,
          systemMode,
          reading.fan.mode,
          receivedIso,
          receivedIso,
          reading.bootId,
          reading.sequence,
          reading.source,
          receivedIso,
        );
      }

      db.enqueueSync('sensor_readings', row.id, row);
    });

    if (alerts && kind !== 'buffered') {
      alerts.processReading(reading);
    }

    return formatReadingRow(row);
  }

  function checkSequenceConstraint(targetDeviceId, bootId, sequence) {
    const device = db
      .prepare('SELECT last_boot_id FROM devices WHERE device_id = ?')
      .get(targetDeviceId);
    const bootRow = db
      .prepare('SELECT last_sequence FROM device_boots WHERE device_id = ? AND boot_id = ?')
      .get(targetDeviceId, bootId);

    if (device && device.last_boot_id && bootId !== device.last_boot_id && bootRow) {
      return { ok: false, status: 409, error: 'Retired bootId.' };
    }
    if (bootRow && sequence <= bootRow.last_sequence) {
      return { ok: false, status: 409, error: 'Duplicate or out-of-order sequence.' };
    }
    return { ok: true };
  }

  function getLatestReading(targetDeviceId = deviceId, source = null) {
    const sql = source && source !== 'all'
      ? 'SELECT * FROM sensor_readings WHERE device_id = ? AND source = ? ORDER BY received_at DESC, captured_at DESC LIMIT 1'
      : 'SELECT * FROM sensor_readings WHERE device_id = ? ORDER BY received_at DESC, captured_at DESC LIMIT 1';
    const row = source && source !== 'all'
      ? db.prepare(sql).get(targetDeviceId, source)
      : db.prepare(sql).get(targetDeviceId);
    return row ? formatReadingRow(row) : null;
  }

  function queryReadings({
    deviceId: targetDeviceId = deviceId,
    source = 'all',
    recordKind = 'all',
    from = null,
    to = null,
    limit = 200,
    offset = 0,
    order = 'desc',
  } = {}) {
    const where = ['device_id = ?'];
    const params = [targetDeviceId];
    if (source && source !== 'all') {
      where.push('source = ?');
      params.push(source);
    }
    if (recordKind && recordKind !== 'all') {
      if (recordKind === 'logged') {
        where.push("record_kind IN ('periodic', 'buffered')");
      } else {
        where.push('record_kind = ?');
        params.push(recordKind);
      }
    }
    if (from) {
      where.push('captured_at >= ?');
      params.push(new Date(from).toISOString());
    }
    if (to) {
      where.push('captured_at <= ?');
      params.push(new Date(to).toISOString());
    }

    const whereSql = 'WHERE ' + where.join(' AND ');
    const total = db
      .prepare(`SELECT COUNT(*) AS c FROM sensor_readings ${whereSql}`)
      .get(...params).c;

    const dir = order === 'asc' ? 'ASC' : 'DESC';
    const safeLimit = Math.min(Math.max(1, Number(limit) || 200), 2000);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const rows = db
      .prepare(
        `SELECT * FROM sensor_readings ${whereSql} ORDER BY captured_at ${dir} LIMIT ? OFFSET ?`,
      )
      .all(...params, safeLimit, safeOffset);

    return {
      total,
      limit: safeLimit,
      offset: safeOffset,
      logIntervalSeconds: intervalSec,
      readings: rows.map(formatReadingRow),
    };
  }

  function getLoggingSummary(targetDeviceId = deviceId, source = 'all') {
    const where = ['device_id = ?'];
    const params = [targetDeviceId];
    if (source && source !== 'all') {
      where.push('source = ?');
      params.push(source);
    }
    const w = 'WHERE ' + where.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS c FROM sensor_readings ${w}`).get(...params).c;
    const periodic = db
      .prepare(`SELECT COUNT(*) AS c FROM sensor_readings ${w} AND record_kind IN ('periodic', 'buffered')`)
      .get(...params).c;
    const lastPeriodic = db
      .prepare(
        `SELECT captured_at FROM sensor_readings ${w} AND record_kind IN ('periodic', 'buffered') ORDER BY captured_at DESC LIMIT 1`,
      )
      .get(...params);

    return {
      logIntervalSeconds: intervalSec,
      totalSamples: total,
      periodicLogsCount: periodic,
      lastPeriodicLogAt: lastPeriodic ? lastPeriodic.captured_at : null,
    };
  }

  return {
    logIntervalSeconds: intervalSec,
    saveReading,
    checkSequenceConstraint,
    getLatestReading,
    queryReadings,
    getLoggingSummary,
  };
}

function formatReadingRow(row) {
  return {
    id: `${row.boot_id}:${row.sequence}`,
    dbId: row.id,
    schemaVersion: 1,
    deviceId: row.device_id,
    source: row.source,
    recordKind: row.record_kind,
    bootId: row.boot_id,
    sequence: row.sequence,
    capturedAt: row.captured_at,
    receivedAt: row.received_at,
    pm25: row.pm25,
    temperature: row.temperature,
    humidity: row.humidity,
    gas: {
      model: row.gas_model,
      unit: row.gas_unit,
      value: row.gas_value,
    },
    fan: {
      mode: row.fan_mode,
    },
    systemMode: row.system_mode,
    syncedAt: row.synced_at,
  };
}

module.exports = { createLoggerService, formatReadingRow, DEFAULT_LOG_INTERVAL_SECONDS };
