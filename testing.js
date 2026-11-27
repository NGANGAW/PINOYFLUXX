'use strict';

const crypto = require('node:crypto');

const TARGET_TESTING_HOURS = 36;

function createTestingService({
  db,
  deviceId = 'workstation-01',
  now = Date.now,
  logIntervalSeconds = 180,
}) {
  function countLogsForWindow(targetDeviceId, source, startedAt, endedAt, intervalSec) {
    const rows = db
      .prepare(
        `SELECT captured_at FROM sensor_readings
         WHERE device_id = ? AND source = ?
           AND record_kind IN ('periodic', 'buffered')
           AND captured_at >= ? AND captured_at <= ?
         ORDER BY captured_at ASC`,
      )
      .all(targetDeviceId, source, startedAt, endedAt);

    const durationSec = Math.max(
      0,
      Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000),
    );
    const expectedLogs =
      durationSec >= intervalSec ? Math.floor(durationSec / intervalSec) + 1 : durationSec > 0 ? 1 : 0;
    const actualLogs = rows.length;
    const missingIntervals = Math.max(0, expectedLogs - actualLogs);
    return { durationSec, expectedLogs, actualLogs, missingIntervals };
  }

  function startSession({
    targetDeviceId = deviceId,
    source = 'hardware',
    title = '',
    notes = '',
    intervalSec = logIntervalSeconds,
    createdBy = 'admin',
  }) {
    if (!['hardware', 'test'].includes(source)) {
      throw new Error('source must be hardware or test.');
    }
    const existingActive = db
      .prepare(
        `SELECT * FROM testing_sessions
         WHERE device_id = ? AND source = ? AND status = 'active'
         LIMIT 1`,
      )
      .get(targetDeviceId, source);
    if (existingActive) {
      const err = new Error(
        `An active ${source} testing session ("${existingActive.title}") is already running. End it before starting a new session to prevent overlapping durations.`,
      );
      err.status = 409;
      throw err;
    }

    const ts = new Date(now()).toISOString();
    const safeInterval = Math.max(60, Math.min(300, Number(intervalSec) || 180));
    const cleanTitle =
      String(title || '').trim().slice(0, 100) ||
      `${source === 'hardware' ? 'Genuine Hardware' : 'Simulated Dev'} Session ${ts.slice(0, 10)}`;

    const row = {
      id: crypto.randomUUID(),
      device_id: targetDeviceId,
      source,
      title: cleanTitle,
      started_at: ts,
      ended_at: null,
      status: 'active',
      log_interval_seconds: safeInterval,
      duration_seconds: 0,
      expected_logs: 0,
      actual_logs: 0,
      missing_intervals: 0,
      notes: String(notes || '').slice(0, 500),
      created_by: createdBy,
      updated_at: ts,
    };

    db.prepare(
      `INSERT INTO testing_sessions (
        id, device_id, source, title, started_at, ended_at, status,
        log_interval_seconds, duration_seconds, expected_logs, actual_logs,
        missing_intervals, notes, created_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, 0, 0, 0, 0, ?, ?, ?)`,
    ).run(
      row.id,
      row.device_id,
      row.source,
      row.title,
      row.started_at,
      row.log_interval_seconds,
      row.notes,
      row.created_by,
      row.updated_at,
    );
    db.enqueueSync('testing_sessions', row.id, row);
    return row;
  }

  function endSession(id, { notes = null, status = 'completed' } = {}) {
    if (!['completed', 'cancelled'].includes(status)) {
      throw new Error('status must be completed or cancelled.');
    }
    const row = db.prepare('SELECT * FROM testing_sessions WHERE id = ?').get(id);
    if (!row) {
      const err = new Error('Testing session not found.');
      err.status = 404;
      throw err;
    }
    if (row.status !== 'active') {
      const err = new Error('Testing session is already ended.');
      err.status = 409;
      throw err;
    }

    const endedAt = new Date(now()).toISOString();
    const metrics = countLogsForWindow(
      row.device_id,
      row.source,
      row.started_at,
      endedAt,
      row.log_interval_seconds,
    );
    const updated = {
      ...row,
      ended_at: endedAt,
      status,
      duration_seconds: status === 'completed' ? metrics.durationSec : 0,
      expected_logs: metrics.expectedLogs,
      actual_logs: metrics.actualLogs,
      missing_intervals: metrics.missingIntervals,
      notes: notes !== null ? String(notes).slice(0, 500) : row.notes,
      updated_at: endedAt,
    };

    db.prepare(
      `UPDATE testing_sessions
       SET ended_at = ?, status = ?, duration_seconds = ?, expected_logs = ?,
           actual_logs = ?, missing_intervals = ?, notes = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      updated.ended_at,
      updated.status,
      updated.duration_seconds,
      updated.expected_logs,
      updated.actual_logs,
      updated.missing_intervals,
      updated.notes,
      updated.updated_at,
      id,
    );
    db.enqueueSync('testing_sessions', id, updated);
    return updated;
  }

  function listSessions({ targetDeviceId = deviceId, source = 'all', limit = 100 } = {}) {
    const where = ['device_id = ?'];
    const params = [targetDeviceId];
    if (source && source !== 'all') {
      where.push('source = ?');
      params.push(source);
    }
    const rows = db
      .prepare(
        `SELECT * FROM testing_sessions WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT ?`,
      )
      .all(...params, Math.min(Math.max(1, Number(limit) || 100), 500));

    const currentIso = new Date(now()).toISOString();
    return rows.map((r) => {
      if (r.status !== 'active') return r;
      const live = countLogsForWindow(
        r.device_id,
        r.source,
        r.started_at,
        currentIso,
        r.log_interval_seconds,
      );
      return {
        ...r,
        duration_seconds: live.durationSec,
        expected_logs: live.expectedLogs,
        actual_logs: live.actualLogs,
        missing_intervals: live.missingIntervals,
      };
    });
  }

  function getProgress(targetDeviceId = deviceId) {
    const hardwareSessions = listSessions({ targetDeviceId, source: 'hardware', limit: 500 });
    const testSessions = listSessions({ targetDeviceId, source: 'test', limit: 500 });

    const validHardwareSec = hardwareSessions
      .filter((s) => s.status === 'completed' || s.status === 'active')
      .reduce((acc, s) => acc + (s.duration_seconds || 0), 0);
    const validTestSec = testSessions
      .filter((s) => s.status === 'completed' || s.status === 'active')
      .reduce((acc, s) => acc + (s.duration_seconds || 0), 0);

    const genuineHours = Math.round((validHardwareSec / 3600) * 100) / 100;
    const simulatedHours = Math.round((validTestSec / 3600) * 100) / 100;
    const percentComplete = Math.min(
      100,
      Math.round((genuineHours / TARGET_TESTING_HOURS) * 1000) / 10,
    );

    return {
      targetHours: TARGET_TESTING_HOURS,
      requiredLogIntervalSeconds: logIntervalSeconds,
      genuineHardwareSeconds: validHardwareSec,
      genuineHardwareHours: genuineHours,
      remainingHardwareHours: Math.max(
        0,
        Math.round((TARGET_TESTING_HOURS - genuineHours) * 100) / 100,
      ),
      percentComplete,
      completedHardwareSessions: hardwareSessions.filter((s) => s.status === 'completed').length,
      activeHardwareSession: hardwareSessions.find((s) => s.status === 'active') || null,
      simulatedSeconds: validTestSec,
      simulatedHours,
      activeTestSession: testSessions.find((s) => s.status === 'active') || null,
      note: 'Only genuine physical hardware sessions count toward the 36-hour validation target.',
    };
  }

  return {
    TARGET_TESTING_HOURS,
    startSession,
    endSession,
    listSessions,
    getProgress,
  };
}

module.exports = { createTestingService, TARGET_TESTING_HOURS };
