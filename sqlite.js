'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

const DEFAULT_THRESHOLDS = [
  {
    metric: 'pm25',
    label: 'PM2.5 Particulate Matter',
    unit: 'µg/m³',
    warning_min: null,
    warning_max: 35,
    critical_min: null,
    critical_max: 75,
    hysteresis: 5,
    cooldown_seconds: 180,
    provisional: 1,
    recommendation_warning:
      'Elevated PM2.5 detected (provisional threshold). Increase extractor fan speed and verify solder fume hood positioning.',
    recommendation_critical:
      'High PM2.5 concentration detected (provisional threshold). Run extractor at MAX, pause heavy soldering, and ventilate the workstation.',
  },
  {
    metric: 'tvoc',
    label: 'TVOC Volatile Organic Compounds',
    unit: 'ppb',
    warning_min: null,
    warning_max: 500,
    critical_min: null,
    critical_max: 1500,
    hysteresis: 50,
    cooldown_seconds: 180,
    provisional: 1,
    recommendation_warning:
      'Elevated TVOC concentration detected (provisional threshold). Increase airflow and inspect flux or solvent containers.',
    recommendation_critical:
      'High TVOC concentration detected (provisional threshold). Maximize fume extraction and ventilate the area before continuing.',
  },
  {
    metric: 'temperature',
    label: 'Ambient Temperature',
    unit: '°C',
    warning_min: 15,
    warning_max: 35,
    critical_min: 10,
    critical_max: 42,
    hysteresis: 1,
    cooldown_seconds: 300,
    provisional: 1,
    recommendation_warning:
      'Ambient workstation temperature outside nominal range (provisional threshold). Check enclosure airflow and heat sources.',
    recommendation_critical:
      'Extreme workstation temperature detected (provisional threshold). Inspect soldering equipment and cooling immediately.',
  },
  {
    metric: 'humidity',
    label: 'Relative Humidity',
    unit: '% RH',
    warning_min: 25,
    warning_max: 75,
    critical_min: 15,
    critical_max: 85,
    hysteresis: 3,
    cooldown_seconds: 300,
    provisional: 1,
    recommendation_warning:
      'Relative humidity outside nominal range (provisional threshold). Monitor ESD risk (low) or condensation risk (high).',
    recommendation_critical:
      'Critical relative humidity detected (provisional threshold). Protect exposed electronics from moisture or static buildup.',
  },
];

function createSqliteDatabase(options = {}) {
  const dbPath =
    options.dbPath ??
    process.env.SQLITE_PATH ??
    path.join(__dirname, '..', '..', 'data', 'pinoyflux.sqlite');
  const isMemory = dbPath === ':memory:';
  const now = options.now ?? Date.now;

  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  let db = new DatabaseSync(dbPath);
  configurePragmas(db, isMemory);
  runMigrations(db, now);
  seedDefaults(db, options.deviceId || process.env.DEVICE_ID || 'workstation-01', now);

  function configurePragmas(instance, memory) {
    instance.exec('PRAGMA foreign_keys = ON;');
    instance.exec('PRAGMA busy_timeout = 5000;');
    if (!memory) {
      instance.exec('PRAGMA journal_mode = WAL;');
      instance.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  function runMigrations(instance, clock) {
    instance.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = new Set(
      instance
        .prepare('SELECT version FROM schema_migrations')
        .all()
        .map((row) => row.version),
    );

    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d+_.*\.sql$/.test(name))
      .sort();

    for (const file of files) {
      const version = Number(file.split('_')[0]);
      if (applied.has(version)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      instance.exec('BEGIN IMMEDIATE;');
      try {
        instance.exec(sql);
        instance
          .prepare(
            'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(version, file, new Date(clock()).toISOString());
        instance.exec('COMMIT;');
      } catch (err) {
        try {
          instance.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    }
  }

  function seedDefaults(instance, defaultDeviceId, clock) {
    const ts = new Date(clock()).toISOString();
    instance
      .prepare(
        `INSERT OR IGNORE INTO devices (
          device_id, display_name, esp_status, mcu_power_state,
          requested_mode, confirmed_mode, confirmed_fan_mode, source_type, updated_at
        ) VALUES (?, ?, 'offline', 'unknown', 'AUTO', 'UNKNOWN', 'UNKNOWN', 'hardware', ?)`,
      )
      .run(defaultDeviceId, `Pinoyflux ${defaultDeviceId}`, ts);

    const insertThreshold = instance.prepare(`
      INSERT OR IGNORE INTO environmental_thresholds (
        metric, label, unit, warning_min, warning_max, critical_min, critical_max,
        hysteresis, cooldown_seconds, provisional, recommendation_warning,
        recommendation_critical, updated_at, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'system')
    `);

    for (const t of DEFAULT_THRESHOLDS) {
      insertThreshold.run(
        t.metric,
        t.label,
        t.unit,
        t.warning_min,
        t.warning_max,
        t.critical_min,
        t.critical_max,
        t.hysteresis,
        t.cooldown_seconds,
        t.provisional,
        t.recommendation_warning,
        t.recommendation_critical,
        ts,
      );
    }
  }

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn(api);
      db.exec('COMMIT;');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw error;
    }
  }

  function enqueueSync(entityType, entityId, payload, operation = 'upsert') {
    const ts = new Date(now()).toISOString();
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO sync_queue (
        id, entity_type, entity_id, operation, payload_json, status,
        attempts, next_retry_at, last_error, created_at, updated_at, synced_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?, NULL)
      ON CONFLICT(entity_type, entity_id) DO UPDATE SET
        operation = excluded.operation,
        payload_json = excluded.payload_json,
        status = 'pending',
        next_retry_at = excluded.next_retry_at,
        last_error = NULL,
        updated_at = excluded.updated_at,
        synced_at = NULL`,
    ).run(id, entityType, String(entityId), operation, JSON.stringify(payload), ts, ts, ts);
  }

  function healthCheck() {
    try {
      const probe = db.prepare('SELECT 1 AS ok').get();
      const migrations = db
        .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
        .all();
      const counts = {
        readings: db.prepare('SELECT COUNT(*) AS c FROM sensor_readings').get().c,
        hardwareReadings: db
          .prepare("SELECT COUNT(*) AS c FROM sensor_readings WHERE source = 'hardware'")
          .get().c,
        testReadings: db
          .prepare("SELECT COUNT(*) AS c FROM sensor_readings WHERE source = 'test'")
          .get().c,
        sleepSessions: db.prepare('SELECT COUNT(*) AS c FROM sleep_sessions').get().c,
        testingSessions: db.prepare('SELECT COUNT(*) AS c FROM testing_sessions').get().c,
        openAlerts: db
          .prepare("SELECT COUNT(*) AS c FROM alerts WHERE status != 'resolved'")
          .get().c,
      };
      let fileSizeBytes = 0;
      if (!isMemory && fs.existsSync(dbPath)) {
        fileSizeBytes = fs.statSync(dbPath).size;
      }
      return {
        status: probe && probe.ok === 1 ? 'healthy' : 'degraded',
        engine: 'node:sqlite',
        path: isMemory ? ':memory:' : dbPath,
        fileSizeBytes,
        migrations,
        counts,
      };
    } catch (error) {
      return {
        status: 'error',
        engine: 'node:sqlite',
        path: isMemory ? ':memory:' : dbPath,
        error: error.message,
      };
    }
  }

  function createBackup(backupDir) {
    if (isMemory) {
      throw new Error('Cannot create file backup for an in-memory database.');
    }
    const dir = backupDir || path.join(path.dirname(dbPath), '..', 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const filename = `pinoyflux-backup-${stamp}.sqlite`;
    const targetPath = path.join(dir, filename);
    const escaped = targetPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}';`);
    const stat = fs.statSync(targetPath);
    return {
      filename,
      path: targetPath,
      sizeBytes: stat.size,
      createdAt: new Date(now()).toISOString(),
    };
  }

  function listBackups(backupDir) {
    if (isMemory) return [];
    const dir = backupDir || path.join(path.dirname(dbPath), '..', 'backups');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.sqlite'))
      .map((name) => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return {
          filename: name,
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function restoreBackup(filename, backupDir) {
    if (isMemory) {
      throw new Error('Cannot restore file backup into an in-memory database.');
    }
    if (!/^[A-Za-z0-9._-]+\.sqlite$/.test(filename)) {
      throw new Error('Invalid backup filename.');
    }
    const dir = backupDir || path.join(path.dirname(dbPath), '..', 'backups');
    const sourcePath = path.join(dir, filename);
    if (!fs.existsSync(sourcePath)) {
      throw new Error('Backup file not found.');
    }
    // Validate backup file before swapping
    const testDb = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      const check = testDb.prepare('PRAGMA integrity_check;').get();
      if (!check || check.integrity_check !== 'ok') {
        throw new Error('Backup integrity check failed.');
      }
    } finally {
      testDb.close();
    }
    // Create pre-restore safety snapshot
    const preRestore = createBackup(dir);
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const p = dbPath + suffix;
      if (suffix && fs.existsSync(p)) fs.unlinkSync(p);
    }
    fs.copyFileSync(sourcePath, dbPath);
    db = new DatabaseSync(dbPath);
    configurePragmas(db, false);
    runMigrations(db, now);
    return { restoredFrom: filename, preRestoreBackup: preRestore.filename };
  }

  function getMeta(key, fallback = null) {
    const row = db
      .prepare('SELECT value FROM system_metadata WHERE key = ?')
      .get(key);
    return row ? row.value : fallback;
  }

  function setMeta(key, value) {
    const ts = new Date(now()).toISOString();
    db.prepare(
      `INSERT INTO system_metadata (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, String(value), ts);
  }

  function purgeSimulatedData(targetDeviceId = null) {
    const deleted = {};
    transaction(() => {
      const runDel = (key, sql, ...params) => {
        deleted[key] = db.prepare(sql).run(...params).changes;
      };
      runDel('sensor_readings', "DELETE FROM sensor_readings WHERE source = 'test'");
      runDel('sleep_sessions', "DELETE FROM sleep_sessions WHERE source = 'test'");
      runDel('testing_sessions', "DELETE FROM testing_sessions WHERE source = 'test'");
      runDel('alerts', "DELETE FROM alerts WHERE source = 'test'");
      runDel('system_mode_history', "DELETE FROM system_mode_history WHERE source = 'test'");
      runDel('command_acknowledgments', "DELETE FROM command_acknowledgments WHERE source = 'test'");
      runDel('hardware_commands', "DELETE FROM hardware_commands WHERE target_source = 'test'");
      runDel(
        'sync_queue',
        `DELETE FROM sync_queue
         WHERE status IN ('pending', 'failed')
           AND (
             payload_json LIKE '%"source":"test"%'
             OR payload_json LIKE '%"target_source":"test"%'
           )`,
      );
      if (targetDeviceId) {
        db.prepare(
          `UPDATE devices
           SET esp_status = 'offline',
               mcu_power_state = 'unknown',
               confirmed_mode = 'UNKNOWN',
               confirmed_fan_mode = 'UNKNOWN',
               requested_fan_mode = NULL,
               last_heartbeat_at = NULL,
               last_reading_at = NULL,
               source_type = 'hardware',
               updated_at = ?
           WHERE device_id = ? AND source_type = 'test'`,
        ).run(new Date(now()).toISOString(), targetDeviceId);
      }
    });
    return deleted;
  }

  function close() {
    try {
      db.close();
    } catch {
      // ignore if already closed
    }
  }

  const api = {
    get raw() {
      return db;
    },
    dbPath,
    isMemory,
    prepare(sql) {
      return db.prepare(sql);
    },
    exec(sql) {
      return db.exec(sql);
    },
    transaction,
    enqueueSync,
    healthCheck,
    createBackup,
    listBackups,
    restoreBackup,
    getMeta,
    setMeta,
    purgeSimulatedData,
    close,
  };

  return api;
}

module.exports = { createSqliteDatabase, DEFAULT_THRESHOLDS };
