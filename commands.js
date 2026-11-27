'use strict';

const crypto = require('node:crypto');

const SYSTEM_MODES = ['AUTO', 'MAINTENANCE', 'SLEEP'];
const FAN_STATES = ['OFF', 'LOW', 'MAX', 'AUTO'];
const SENSOR_TARGETS = ['all', 'pm25', 'tvoc', 'temperature', 'humidity'];
const ESP_HEARTBEAT_STALE_MS = 30000;
const SENSOR_FRESH_MS = 30000;
const DEFAULT_COMMAND_TTL_MS = 30000;

function createCommandService({
  db,
  alerts,
  logger,
  deviceId = 'workstation-01',
  now = Date.now,
  commandTtlMs = DEFAULT_COMMAND_TTL_MS,
}) {
  function getDeviceRow(targetDeviceId = deviceId) {
    return db
      .prepare('SELECT * FROM devices WHERE device_id = ?')
      .get(targetDeviceId);
  }

  function expireStaleCommands() {
    const currentIso = new Date(now()).toISOString();
    const expired = db
      .prepare(
        `SELECT * FROM hardware_commands
         WHERE status IN ('pending', 'dispatched') AND expires_at <= ?`,
      )
      .all(currentIso);

    for (const cmd of expired) {
      const nextStatus = cmd.status === 'dispatched' ? 'timeout' : 'expired';
      db.transaction(() => {
        db.prepare(
          `UPDATE hardware_commands SET status = ?, completed_at = ? WHERE id = ?`,
        ).run(nextStatus, currentIso, cmd.id);

        db.prepare(
          `UPDATE system_mode_history SET status = 'timeout', notes = ? WHERE command_id = ? AND status = 'requested'`,
        ).run(`Command ${nextStatus} without device acknowledgment.`, cmd.id);

        if (cmd.command_type === 'SLEEP') {
          db.prepare(
            `UPDATE sleep_sessions
             SET status = 'unknown', notes = ?, updated_at = ?
             WHERE sleep_command_id = ? AND status = 'sleep_pending'`,
          ).run('SLEEP command timed out before device confirmed power-down.', currentIso, cmd.id);
          db.prepare(
            `UPDATE devices SET mcu_power_state = 'unknown', updated_at = ?
             WHERE device_id = ? AND mcu_power_state = 'sleep_pending'`,
          ).run(currentIso, cmd.device_id);
        } else if (cmd.command_type === 'WAKE') {
          db.prepare(
            `UPDATE sleep_sessions
             SET status = 'unknown', notes = ?, updated_at = ?
             WHERE wake_command_id = ? AND status = 'wake_pending'`,
          ).run('WAKE command timed out before device confirmed wake-up.', currentIso, cmd.id);
          db.prepare(
            `UPDATE devices SET mcu_power_state = 'unknown', updated_at = ?
             WHERE device_id = ? AND mcu_power_state = 'wake_pending'`,
          ).run(currentIso, cmd.device_id);
        }

        const updated = db
          .prepare('SELECT * FROM hardware_commands WHERE id = ?')
          .get(cmd.id);
        db.enqueueSync('hardware_commands', cmd.id, updated);
      });

      if (alerts) {
        alerts.triggerOrUpdateAlert({
          deviceId: cmd.device_id,
          source: cmd.target_source || 'hardware',
          metric: 'command_ack',
          category: 'command',
          severity: 'warning',
          title: `Command ${cmd.command_type} ${nextStatus.toUpperCase()}`,
          message: `Command ${cmd.id.slice(0, 8)} (${cmd.command_type}) did not receive a device acknowledgment before expiration.`,
          recommendation:
            'Verify ESP connectivity and Arduino serial/interrupt wiring before retrying the command.',
          cooldownSeconds: 60,
        });
      }
    }
    return expired.length;
  }

  function getDeviceStatus(targetDeviceId = deviceId) {
    expireStaleCommands();
    const row = getDeviceRow(targetDeviceId);
    const currentMs = now();
    const latestReading = logger ? logger.getLatestReading(targetDeviceId) : null;

    if (!row) {
      return {
        deviceId: targetDeviceId,
        espConnected: false,
        espStatus: 'offline',
        sensorFresh: false,
        mcuPowerState: 'unknown',
        requestedMode: 'AUTO',
        confirmedMode: 'UNKNOWN',
        requestedFanMode: null,
        confirmedFanMode: 'UNKNOWN',
        lastHeartbeatAt: null,
        lastReadingAt: null,
        lastStateChangeAt: null,
        sourceType: 'hardware',
        firmwareVersion: null,
      };
    }

    const espConnected = Boolean(
      row.last_heartbeat_at &&
        currentMs - Date.parse(row.last_heartbeat_at) < ESP_HEARTBEAT_STALE_MS,
    );
    const sensorFresh = Boolean(
      latestReading &&
        currentMs - Date.parse(latestReading.receivedAt) < SENSOR_FRESH_MS &&
        currentMs - Date.parse(latestReading.capturedAt) < SENSOR_FRESH_MS,
    );

    const activeSleep = db
      .prepare(
        `SELECT * FROM sleep_sessions
         WHERE device_id = ? AND status IN ('sleep_pending', 'asleep', 'wake_pending')
         ORDER BY sleep_started_at DESC LIMIT 1`,
      )
      .get(targetDeviceId);

    const pendingCommands = db
      .prepare(
        `SELECT id, command_type, payload_json, status, created_at, expires_at
         FROM hardware_commands
         WHERE device_id = ? AND status IN ('pending', 'dispatched')
         ORDER BY created_at DESC`,
      )
      .all(targetDeviceId);

    return {
      deviceId: row.device_id,
      displayName: row.display_name,
      firmwareVersion: row.firmware_version,
      espConnected,
      espStatus: espConnected ? 'online' : 'offline',
      sensorFresh,
      mcuPowerState: row.mcu_power_state,
      requestedMode: row.requested_mode,
      confirmedMode: row.confirmed_mode,
      requestedFanMode: row.requested_fan_mode,
      confirmedFanMode: row.confirmed_fan_mode,
      lastHeartbeatAt: row.last_heartbeat_at,
      lastReadingAt: row.last_reading_at,
      lastStateChangeAt: row.last_state_change_at,
      sourceType: row.source_type,
      apConfig: row.ap_config_json ? safeParseJson(row.ap_config_json) : null,
      activeSleepSession: activeSleep || null,
      pendingCommands: pendingCommands.map((c) => ({
        ...c,
        payload: safeParseJson(c.payload_json),
      })),
    };
  }

  function createCommand({
    targetDeviceId = deviceId,
    commandType,
    payload = {},
    requestedBy = 'admin',
    ttlMs = commandTtlMs,
  }) {
    expireStaleCommands();
    const device = getDeviceStatus(targetDeviceId);

    if (!['SET_MODE', 'SENSOR_CHECK', 'SET_FAN', 'SLEEP', 'WAKE', 'UPDATE_CONFIG'].includes(commandType)) {
      throw new Error(`Unsupported commandType: ${commandType}`);
    }

    if (commandType === 'SET_MODE') {
      if (!SYSTEM_MODES.includes(payload.mode)) {
        throw new Error(`mode must be one of: ${SYSTEM_MODES.join(', ')}.`);
      }
      if (payload.mode === 'SLEEP') {
        return createCommand({
          targetDeviceId,
          commandType: 'SLEEP',
          payload: { mode: 'SLEEP' },
          requestedBy,
          ttlMs,
        });
      }
    }

    if (commandType === 'SET_FAN') {
      if (!FAN_STATES.includes(payload.fanMode)) {
        throw new Error(`fanMode must be one of: ${FAN_STATES.join(', ')}.`);
      }
      if (device.confirmedMode !== 'MAINTENANCE') {
        const err = new Error(
          'Manual extractor controls require confirmed MAINTENANCE mode to prevent conflicting automatic and manual operation.',
        );
        err.status = 409;
        throw err;
      }
    }

    if (commandType === 'SENSOR_CHECK') {
      const sensor = payload.sensor || 'all';
      if (!SENSOR_TARGETS.includes(sensor)) {
        throw new Error(`sensor must be one of: ${SENSOR_TARGETS.join(', ')}.`);
      }
      payload = { sensor };
    }

    const currentMs = now();
    const createdIso = new Date(currentMs).toISOString();
    const expiresIso = new Date(currentMs + Math.max(5000, ttlMs)).toISOString();
    const id = crypto.randomUUID();
    const targetSource = device.sourceType || 'hardware';

    const cmdRow = {
      id,
      device_id: targetDeviceId,
      command_type: commandType,
      payload_json: JSON.stringify(payload),
      status: 'pending',
      requested_by: requestedBy,
      target_source: targetSource,
      created_at: createdIso,
      dispatched_at: null,
      expires_at: expiresIso,
      completed_at: null,
    };

    db.transaction(() => {
      // Cancel superseded pending commands of conflicting types so they cannot replay on reconnect
      if (['SET_MODE', 'SLEEP', 'WAKE'].includes(commandType)) {
        db.prepare(
          `UPDATE hardware_commands
           SET status = 'cancelled', completed_at = ?
           WHERE device_id = ? AND status = 'pending'
             AND command_type IN ('SET_MODE', 'SLEEP', 'WAKE', 'SET_FAN')`,
        ).run(createdIso, targetDeviceId);
      } else if (commandType === 'SET_FAN') {
        db.prepare(
          `UPDATE hardware_commands
           SET status = 'cancelled', completed_at = ?
           WHERE device_id = ? AND status = 'pending' AND command_type = 'SET_FAN'`,
        ).run(createdIso, targetDeviceId);
      }

      db.prepare(
        `INSERT INTO hardware_commands (
          id, device_id, command_type, payload_json, status, requested_by,
          target_source, created_at, dispatched_at, expires_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      ).run(
        cmdRow.id,
        cmdRow.device_id,
        cmdRow.command_type,
        cmdRow.payload_json,
        cmdRow.status,
        cmdRow.requested_by,
        cmdRow.target_source,
        cmdRow.created_at,
        cmdRow.expires_at,
      );

      if (commandType === 'SET_MODE' || commandType === 'SLEEP' || commandType === 'WAKE') {
        const requestedMode =
          commandType === 'SLEEP'
            ? 'SLEEP'
            : commandType === 'WAKE'
              ? 'AUTO'
              : payload.mode;
        const nextMcuState =
          commandType === 'SLEEP'
            ? 'sleep_pending'
            : commandType === 'WAKE'
              ? 'wake_pending'
              : device.mcuPowerState;

        db.prepare(
          `UPDATE devices
           SET requested_mode = ?, mcu_power_state = ?, updated_at = ?
           WHERE device_id = ?`,
        ).run(requestedMode, nextMcuState, createdIso, targetDeviceId);

        const modeHist = {
          id: crypto.randomUUID(),
          device_id: targetDeviceId,
          source: targetSource,
          previous_mode: device.confirmedMode || 'UNKNOWN',
          requested_mode: requestedMode,
          confirmed_mode: null,
          status: 'requested',
          command_id: cmdRow.id,
          requested_by: requestedBy,
          requested_at: createdIso,
          confirmed_at: null,
          notes: `Queued ${commandType} command.`,
        };
        db.prepare(
          `INSERT INTO system_mode_history (
            id, device_id, source, previous_mode, requested_mode, confirmed_mode,
            status, command_id, requested_by, requested_at, confirmed_at, notes
          ) VALUES (?, ?, ?, ?, ?, NULL, 'requested', ?, ?, ?, NULL, ?)`,
        ).run(
          modeHist.id,
          modeHist.device_id,
          modeHist.source,
          modeHist.previous_mode,
          modeHist.requested_mode,
          modeHist.command_id,
          modeHist.requested_by,
          modeHist.requested_at,
          modeHist.notes,
        );
        db.enqueueSync('system_mode_history', modeHist.id, modeHist);

        if (commandType === 'SLEEP') {
          const latest = logger ? logger.getLatestReading(targetDeviceId) : null;
          const sleepRow = {
            id: crypto.randomUUID(),
            device_id: targetDeviceId,
            source: targetSource,
            status: 'sleep_pending',
            sleep_command_id: cmdRow.id,
            wake_command_id: null,
            sleep_started_at: createdIso,
            wake_at: null,
            duration_seconds: null,
            last_known_pm25: latest ? latest.pm25 : null,
            last_known_gas: latest && latest.gas ? latest.gas.value : null,
            last_known_temp: latest ? latest.temperature : null,
            last_known_humidity: latest ? latest.humidity : null,
            notes: 'Awaiting confirmed SLEEP_MODE_PWR_DOWN acknowledgment from device.',
            updated_at: createdIso,
          };
          db.prepare(
            `INSERT INTO sleep_sessions (
              id, device_id, source, status, sleep_command_id, wake_command_id,
              sleep_started_at, wake_at, duration_seconds, last_known_pm25,
              last_known_gas, last_known_temp, last_known_humidity, notes, updated_at
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
          ).run(
            sleepRow.id,
            sleepRow.device_id,
            sleepRow.source,
            sleepRow.status,
            sleepRow.sleep_command_id,
            sleepRow.sleep_started_at,
            sleepRow.last_known_pm25,
            sleepRow.last_known_gas,
            sleepRow.last_known_temp,
            sleepRow.last_known_humidity,
            sleepRow.notes,
            sleepRow.updated_at,
          );
          db.enqueueSync('sleep_sessions', sleepRow.id, sleepRow);
        } else if (commandType === 'WAKE') {
          const activeSleep = db
            .prepare(
              `SELECT * FROM sleep_sessions
               WHERE device_id = ? AND status IN ('asleep', 'sleep_pending')
               ORDER BY sleep_started_at DESC LIMIT 1`,
            )
            .get(targetDeviceId);
          if (activeSleep) {
            const updatedSleep = {
              ...activeSleep,
              status: 'wake_pending',
              wake_command_id: cmdRow.id,
              notes: 'WAKE command queued; awaiting hardware interrupt wake confirmation.',
              updated_at: createdIso,
            };
            db.prepare(
              `UPDATE sleep_sessions
               SET status = 'wake_pending', wake_command_id = ?, notes = ?, updated_at = ?
               WHERE id = ?`,
            ).run(cmdRow.id, updatedSleep.notes, createdIso, activeSleep.id);
            db.enqueueSync('sleep_sessions', activeSleep.id, updatedSleep);
          }
        }
      } else if (commandType === 'SET_FAN') {
        db.prepare(
          `UPDATE devices SET requested_fan_mode = ?, updated_at = ? WHERE device_id = ?`,
        ).run(payload.fanMode, createdIso, targetDeviceId);
      }

      db.enqueueSync('hardware_commands', cmdRow.id, cmdRow);
    });

    return {
      ...cmdRow,
      payload,
      espConnectedAtQueueTime: device.espConnected,
    };
  }

  function pollPendingCommands(targetDeviceId = deviceId) {
    expireStaleCommands();
    const currentIso = new Date(now()).toISOString();
    const pending = db
      .prepare(
        `SELECT * FROM hardware_commands
         WHERE device_id = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at ASC`,
      )
      .all(targetDeviceId, currentIso);

    if (pending.length > 0) {
      db.transaction(() => {
        for (const cmd of pending) {
          db.prepare(
            `UPDATE hardware_commands SET status = 'dispatched', dispatched_at = ? WHERE id = ?`,
          ).run(currentIso, cmd.id);
          const updated = db
            .prepare('SELECT * FROM hardware_commands WHERE id = ?')
            .get(cmd.id);
          db.enqueueSync('hardware_commands', cmd.id, updated);
        }
      });
    }

    return pending.map((cmd) => ({
      commandId: cmd.id,
      commandType: cmd.command_type,
      payload: safeParseJson(cmd.payload_json),
      createdAt: cmd.created_at,
      expiresAt: cmd.expires_at,
    }));
  }

  function handleHeartbeat({
    targetDeviceId = deviceId,
    source = 'hardware',
    firmwareVersion = null,
    systemMode = null,
    fanMode = null,
    mcuPowerState = null,
    apConfig = null,
  }) {
    if (!['hardware', 'test'].includes(source)) {
      throw new Error('source must be hardware or test.');
    }
    const ts = new Date(now()).toISOString();
    const existing = getDeviceRow(targetDeviceId);

    const confirmedMode =
      systemMode && SYSTEM_MODES.includes(systemMode)
        ? systemMode
        : existing
          ? existing.confirmed_mode
          : 'UNKNOWN';
    const confirmedFan =
      fanMode && [...FAN_STATES, 'UNKNOWN'].includes(fanMode)
        ? fanMode
        : existing
          ? existing.confirmed_fan_mode
          : 'UNKNOWN';
    const validMcuStates = ['awake', 'asleep', 'unknown'];
    const nextMcuState =
      mcuPowerState && validMcuStates.includes(mcuPowerState)
        ? mcuPowerState
        : existing
          ? existing.mcu_power_state
          : 'unknown';

    const stateChanged =
      !existing ||
      existing.confirmed_mode !== confirmedMode ||
      existing.mcu_power_state !== nextMcuState;
    const lastStateChangeAt = stateChanged
      ? ts
      : existing?.last_state_change_at || ts;

    // Sanitize apConfig: NEVER store Wi-Fi passwords in plaintext or expose them
    let safeApConfigJson = existing?.ap_config_json || null;
    if (apConfig && typeof apConfig === 'object') {
      const sanitized = {
        staSsid: apConfig.staSsid ? String(apConfig.staSsid).slice(0, 64) : null,
        serverUrl: apConfig.serverUrl ? String(apConfig.serverUrl).slice(0, 200) : null,
        apModeSupported: Boolean(apConfig.apModeSupported),
        eepromVersion: apConfig.eepromVersion ? String(apConfig.eepromVersion).slice(0, 32) : null,
        logIntervalSeconds: Number(apConfig.logIntervalSeconds) || 180,
        updatedAt: ts,
      };
      safeApConfigJson = JSON.stringify(sanitized);
    }

    db.prepare(
      `INSERT INTO devices (
        device_id, display_name, firmware_version, esp_status, mcu_power_state,
        requested_mode, confirmed_mode, confirmed_fan_mode, last_heartbeat_at,
        last_state_change_at, source_type, ap_config_json, updated_at
      ) VALUES (?, ?, ?, 'online', ?, 'AUTO', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        firmware_version = COALESCE(excluded.firmware_version, devices.firmware_version),
        esp_status = 'online',
        mcu_power_state = excluded.mcu_power_state,
        confirmed_mode = excluded.confirmed_mode,
        confirmed_fan_mode = excluded.confirmed_fan_mode,
        last_heartbeat_at = excluded.last_heartbeat_at,
        last_state_change_at = excluded.last_state_change_at,
        source_type = excluded.source_type,
        ap_config_json = COALESCE(excluded.ap_config_json, devices.ap_config_json),
        updated_at = excluded.updated_at`,
    ).run(
      targetDeviceId,
      `Pinoyflux ${targetDeviceId}`,
      firmwareVersion ? String(firmwareVersion).slice(0, 64) : null,
      nextMcuState,
      confirmedMode,
      confirmedFan,
      ts,
      lastStateChangeAt,
      source,
      safeApConfigJson,
      ts,
    );

    const updatedDevice = getDeviceRow(targetDeviceId);
    db.enqueueSync('devices', targetDeviceId, updatedDevice);

    if (alerts) {
      alerts.autoResolveByKey(targetDeviceId, source, 'esp_connection', 'connectivity', 'system');
    }

    const commands = pollPendingCommands(targetDeviceId);
    return {
      ok: true,
      serverTime: ts,
      deviceId: targetDeviceId,
      commands,
    };
  }

  function acknowledgeCommand({
    commandId,
    targetDeviceId = deviceId,
    source = 'hardware',
    status,
    reportedMode = null,
    reportedFanMode = null,
    reportedMcuState = null,
    message = '',
    result = null,
    acknowledgedAt = null,
  }) {
    if (!['hardware', 'test'].includes(source)) {
      throw new Error('source must be hardware or test.');
    }
    if (!['ok', 'error', 'rejected'].includes(status)) {
      throw new Error('status must be ok, error, or rejected.');
    }

    const cmd = db
      .prepare('SELECT * FROM hardware_commands WHERE id = ? AND device_id = ?')
      .get(commandId, targetDeviceId);
    if (!cmd) {
      const err = new Error('Command not found.');
      err.status = 404;
      throw err;
    }

    // Handle duplicate acknowledgment idempotently
    if (cmd.status === 'acknowledged' || cmd.status === 'failed') {
      const priorAck = db
        .prepare(
          'SELECT * FROM command_acknowledgments WHERE command_id = ? ORDER BY received_at DESC LIMIT 1',
        )
        .get(commandId);
      return {
        duplicate: true,
        commandStatus: cmd.status,
        acknowledgment: priorAck,
      };
    }

    const receivedIso = new Date(now()).toISOString();
    const ackIso =
      acknowledgedAt && Number.isFinite(Date.parse(acknowledgedAt))
        ? new Date(acknowledgedAt).toISOString()
        : receivedIso;
    const ackRow = {
      id: crypto.randomUUID(),
      command_id: commandId,
      device_id: targetDeviceId,
      source,
      status,
      reported_mode: reportedMode || null,
      reported_fan_mode: reportedFanMode || null,
      reported_mcu_state: reportedMcuState || null,
      message: String(message || '').slice(0, 300),
      result_json: result ? JSON.stringify(result) : null,
      acknowledged_at: ackIso,
      received_at: receivedIso,
    };

    const nextCmdStatus = status === 'ok' ? 'acknowledged' : 'failed';
    const payload = safeParseJson(cmd.payload_json) || {};

    db.transaction(() => {
      db.prepare(
        `INSERT INTO command_acknowledgments (
          id, command_id, device_id, source, status, reported_mode,
          reported_fan_mode, reported_mcu_state, message, result_json,
          acknowledged_at, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        ackRow.id,
        ackRow.command_id,
        ackRow.device_id,
        ackRow.source,
        ackRow.status,
        ackRow.reported_mode,
        ackRow.reported_fan_mode,
        ackRow.reported_mcu_state,
        ackRow.message,
        ackRow.result_json,
        ackRow.acknowledged_at,
        ackRow.received_at,
      );

      db.prepare(
        `UPDATE hardware_commands
         SET status = ?, target_source = ?, completed_at = ?
         WHERE id = ?`,
      ).run(nextCmdStatus, source, receivedIso, commandId);

      const updatedCmd = db
        .prepare('SELECT * FROM hardware_commands WHERE id = ?')
        .get(commandId);
      db.enqueueSync('hardware_commands', commandId, updatedCmd);
      db.enqueueSync('command_acknowledgments', ackRow.id, ackRow);

      const dev = getDeviceRow(targetDeviceId);

      if (status === 'ok') {
        let nextConfirmedMode = dev?.confirmed_mode || 'UNKNOWN';
        let nextConfirmedFan = dev?.confirmed_fan_mode || 'UNKNOWN';
        let nextMcuState = dev?.mcu_power_state || 'unknown';

        if (cmd.command_type === 'SET_MODE') {
          nextConfirmedMode = reportedMode || payload.mode || nextConfirmedMode;
          if (nextConfirmedMode !== 'SLEEP') nextMcuState = reportedMcuState || 'awake';
        } else if (cmd.command_type === 'SET_FAN') {
          nextConfirmedFan = reportedFanMode || payload.fanMode || nextConfirmedFan;
        } else if (cmd.command_type === 'SLEEP') {
          nextConfirmedMode = 'SLEEP';
          nextMcuState = 'asleep';
          const sleepSess = db
            .prepare(
              `SELECT * FROM sleep_sessions WHERE sleep_command_id = ? ORDER BY sleep_started_at DESC LIMIT 1`,
            )
            .get(commandId);
          if (sleepSess) {
            const updatedSleep = {
              ...sleepSess,
              source,
              status: 'asleep',
              sleep_started_at: ackIso,
              notes:
                source === 'test'
                  ? 'Simulated SLEEP acknowledgment (development simulator).'
                  : 'Confirmed SLEEP_MODE_PWR_DOWN acknowledgment from device.',
              updated_at: receivedIso,
            };
            db.prepare(
              `UPDATE sleep_sessions
               SET source = ?, status = 'asleep', sleep_started_at = ?, notes = ?, updated_at = ?
               WHERE id = ?`,
            ).run(
              updatedSleep.source,
              updatedSleep.sleep_started_at,
              updatedSleep.notes,
              updatedSleep.updated_at,
              sleepSess.id,
            );
            db.enqueueSync('sleep_sessions', sleepSess.id, updatedSleep);
          }
        } else if (cmd.command_type === 'WAKE') {
          nextConfirmedMode = reportedMode || 'AUTO';
          nextMcuState = 'awake';
          const sleepSess = db
            .prepare(
              `SELECT * FROM sleep_sessions
               WHERE device_id = ? AND status IN ('wake_pending', 'asleep', 'sleep_pending')
               ORDER BY sleep_started_at DESC LIMIT 1`,
            )
            .get(targetDeviceId);
          if (sleepSess) {
            const durationSec = Math.max(
              0,
              Math.round(
                (Date.parse(ackIso) - Date.parse(sleepSess.sleep_started_at)) / 1000,
              ),
            );
            const updatedSleep = {
              ...sleepSess,
              source,
              status: 'completed',
              wake_command_id: commandId,
              wake_at: ackIso,
              duration_seconds: durationSec,
              notes:
                source === 'test'
                  ? 'Simulated WAKE acknowledgment; returned to AUTO.'
                  : 'Confirmed hardware-interrupt wake; returned to AUTO.',
              updated_at: receivedIso,
            };
            db.prepare(
              `UPDATE sleep_sessions
               SET source = ?, status = 'completed', wake_command_id = ?, wake_at = ?,
                   duration_seconds = ?, notes = ?, updated_at = ?
               WHERE id = ?`,
            ).run(
              updatedSleep.source,
              updatedSleep.wake_command_id,
              updatedSleep.wake_at,
              updatedSleep.duration_seconds,
              updatedSleep.notes,
              updatedSleep.updated_at,
              sleepSess.id,
            );
            db.enqueueSync('sleep_sessions', sleepSess.id, updatedSleep);
          }
        } else if (cmd.command_type === 'SENSOR_CHECK' && result && logger) {
          // Optionally log sensor check result as a sensor_check reading if full fields provided
          if (result.bootId && Number.isSafeInteger(result.sequence)) {
            try {
              logger.saveReading(
                {
                  deviceId: targetDeviceId,
                  source,
                  bootId: result.bootId,
                  sequence: result.sequence,
                  capturedAt: ackIso,
                  receivedAt: receivedIso,
                  pm25: result.pm25 ?? null,
                  temperature: result.temperature ?? null,
                  humidity: result.humidity ?? null,
                  gas: result.gas || { model: 'SGP30', unit: 'ppb', value: null },
                  fan: { mode: reportedFanMode || nextConfirmedFan },
                },
                { recordKind: 'sensor_check', systemMode: nextConfirmedMode },
              );
            } catch {
              // ignore duplicate sequence on sensor check
            }
          }
        }

        if (reportedMode && SYSTEM_MODES.includes(reportedMode)) {
          nextConfirmedMode = reportedMode;
        }
        if (reportedFanMode && [...FAN_STATES, 'UNKNOWN'].includes(reportedFanMode)) {
          nextConfirmedFan = reportedFanMode;
        }

        db.prepare(
          `UPDATE devices
           SET esp_status = 'online',
               confirmed_mode = ?,
               confirmed_fan_mode = ?,
               mcu_power_state = ?,
               last_heartbeat_at = ?,
               last_state_change_at = ?,
               source_type = ?,
               updated_at = ?
           WHERE device_id = ?`,
        ).run(
          nextConfirmedMode,
          nextConfirmedFan,
          nextMcuState,
          receivedIso,
          ackIso,
          source,
          receivedIso,
          targetDeviceId,
        );

        const updatedDev = getDeviceRow(targetDeviceId);
        db.enqueueSync('devices', targetDeviceId, updatedDev);

        db.prepare(
          `UPDATE system_mode_history
           SET source = ?, confirmed_mode = ?, status = 'confirmed', confirmed_at = ?, notes = ?
           WHERE command_id = ?`,
        ).run(source, nextConfirmedMode, ackIso, ackRow.message || 'Confirmed by device.', commandId);
      } else {
        db.prepare(
          `UPDATE system_mode_history
           SET source = ?, status = 'failed', notes = ?
           WHERE command_id = ?`,
        ).run(source, ackRow.message || 'Command failed on device.', commandId);

        if (cmd.command_type === 'SLEEP') {
          db.prepare(
            `UPDATE sleep_sessions SET status = 'interrupted', notes = ?, updated_at = ?
             WHERE sleep_command_id = ? AND status = 'sleep_pending'`,
          ).run(ackRow.message || 'Device rejected SLEEP command.', receivedIso, commandId);
          db.prepare(
            `UPDATE devices SET mcu_power_state = 'awake', updated_at = ?
             WHERE device_id = ? AND mcu_power_state = 'sleep_pending'`,
          ).run(receivedIso, targetDeviceId);
        } else if (cmd.command_type === 'WAKE') {
          db.prepare(
            `UPDATE sleep_sessions SET status = 'unknown', notes = ?, updated_at = ?
             WHERE wake_command_id = ? AND status = 'wake_pending'`,
          ).run(ackRow.message || 'Device failed to confirm WAKE.', receivedIso, commandId);
        }

        if (alerts) {
          alerts.triggerOrUpdateAlert({
            deviceId: targetDeviceId,
            source,
            metric: 'command_ack',
            category: 'command',
            severity: 'warning',
            title: `Command ${cmd.command_type} ${status.toUpperCase()}`,
            message: ackRow.message || `Device reported ${status} for ${cmd.command_type}.`,
            recommendation: 'Inspect device logs and hardware wiring before retrying.',
            cooldownSeconds: 30,
          });
        }
      }
    });

    return {
      duplicate: false,
      commandStatus: nextCmdStatus,
      acknowledgment: ackRow,
    };
  }

  function listCommands({ targetDeviceId = deviceId, limit = 50 } = {}) {
    expireStaleCommands();
    const rows = db
      .prepare(
        `SELECT c.*,
                a.status AS ack_status,
                a.source AS ack_source,
                a.message AS ack_message,
                a.result_json AS ack_result_json,
                a.acknowledged_at AS ack_at
         FROM hardware_commands c
         LEFT JOIN command_acknowledgments a ON a.command_id = c.id
         WHERE c.device_id = ?
         ORDER BY c.created_at DESC
         LIMIT ?`,
      )
      .all(targetDeviceId, Math.min(Math.max(1, Number(limit) || 50), 200));

    return rows.map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      commandType: r.command_type,
      payload: safeParseJson(r.payload_json),
      status: r.status,
      requestedBy: r.requested_by,
      targetSource: r.target_source,
      createdAt: r.created_at,
      dispatchedAt: r.dispatched_at,
      expiresAt: r.expires_at,
      completedAt: r.completed_at,
      acknowledgment: r.ack_status
        ? {
            status: r.ack_status,
            source: r.ack_source,
            message: r.ack_message,
            result: safeParseJson(r.ack_result_json),
            acknowledgedAt: r.ack_at,
          }
        : null,
    }));
  }

  function listSleepSessions({ targetDeviceId = deviceId, source = 'all', from = null, to = null, limit = 100 } = {}) {
    expireStaleCommands();
    const where = ['device_id = ?'];
    const params = [targetDeviceId];
    if (source && source !== 'all') {
      where.push('source = ?');
      params.push(source);
    }
    if (from) {
      where.push('sleep_started_at >= ?');
      params.push(new Date(from).toISOString());
    }
    if (to) {
      where.push('sleep_started_at <= ?');
      params.push(new Date(to).toISOString());
    }
    const rows = db
      .prepare(
        `SELECT * FROM sleep_sessions
         WHERE ${where.join(' AND ')}
         ORDER BY sleep_started_at DESC
         LIMIT ?`,
      )
      .all(...params, Math.min(Math.max(1, Number(limit) || 100), 500));

    return rows;
  }

  function listModeHistory({ targetDeviceId = deviceId, limit = 50 } = {}) {
    return db
      .prepare(
        `SELECT * FROM system_mode_history
         WHERE device_id = ?
         ORDER BY requested_at DESC
         LIMIT ?`,
      )
      .all(targetDeviceId, Math.min(Math.max(1, Number(limit) || 50), 200));
  }

  return {
    SYSTEM_MODES,
    FAN_STATES,
    SENSOR_TARGETS,
    expireStaleCommands,
    getDeviceStatus,
    createCommand,
    pollPendingCommands,
    handleHeartbeat,
    acknowledgeCommand,
    listCommands,
    listSleepSessions,
    listModeHistory,
  };
}

function safeParseJson(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

module.exports = {
  createCommandService,
  SYSTEM_MODES,
  FAN_STATES,
  SENSOR_TARGETS,
  ESP_HEARTBEAT_STALE_MS,
  SENSOR_FRESH_MS,
};
