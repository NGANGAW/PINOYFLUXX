'use strict';

// Offline-first automatic synchronization worker: SQLite sync_queue -> Supabase PostgreSQL.

const BASE_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 300000;

function createSyncService({ db, supabase, now = Date.now, intervalMs = 15000 }) {
  let timer = null;
  let running = false;
  let lastError = null;
  let lastAttemptAt = null;
  let lastCloudHealth = {
    configured: supabase.configured,
    connected: false,
    status: supabase.configured ? 'unknown' : 'unconfigured',
    message: supabase.configured
      ? 'Awaiting first synchronization check.'
      : 'Supabase credentials not configured; local SQLite mode active.',
  };

  // Recover any items stuck in 'processing' if the server crashed mid-sync
  db.prepare(
    "UPDATE sync_queue SET status = 'pending', updated_at = ? WHERE status = 'processing'",
  ).run(new Date(now()).toISOString());

  async function processBatch(limit = 50) {
    if (running) return getStatus();
    if (!supabase.configured) {
      lastCloudHealth = {
        configured: false,
        connected: false,
        status: 'unconfigured',
        message: 'Supabase credentials not configured; records safely queued in SQLite.',
      };
      return getStatus();
    }

    running = true;
    lastAttemptAt = new Date(now()).toISOString();
    let syncedCount = 0;

    try {
      const currentIso = new Date(now()).toISOString();
      const items = db
        .prepare(
          `SELECT * FROM sync_queue
           WHERE status IN ('pending', 'failed')
             AND attempts < max_attempts
             AND next_retry_at <= ?
           ORDER BY created_at ASC
           LIMIT ?`,
        )
        .all(currentIso, limit);

      if (items.length === 0) {
        lastCloudHealth = await supabase.healthCheck();
        return getStatus();
      }

      for (const item of items) {
        const startIso = new Date(now()).toISOString();
        db.prepare(
          "UPDATE sync_queue SET status = 'processing', updated_at = ? WHERE id = ?",
        ).run(startIso, item.id);

        try {
          const payload = JSON.parse(item.payload_json);
          await supabase.upsert(item.entity_type, payload);
          const doneIso = new Date(now()).toISOString();
          db.prepare(
            `UPDATE sync_queue
             SET status = 'synced', last_error = NULL, updated_at = ?, synced_at = ?
             WHERE id = ?`,
          ).run(doneIso, doneIso, item.id);

          if (item.entity_type === 'sensor_readings') {
            db.prepare('UPDATE sensor_readings SET synced_at = ? WHERE id = ?').run(
              doneIso,
              item.entity_id,
            );
          }
          syncedCount++;
          lastError = null;
          lastCloudHealth = {
            configured: true,
            connected: true,
            status: 'healthy',
            message: 'Connected to Supabase PostgreSQL.',
          };
          db.setMeta('last_successful_sync_at', doneIso);
        } catch (err) {
          const attempts = item.attempts + 1;
          const backoffMs = Math.min(
            MAX_BACKOFF_MS,
            BASE_BACKOFF_MS * Math.pow(2, Math.min(attempts - 1, 6)),
          );
          const nextRetryIso = new Date(now() + backoffMs).toISOString();
          const failIso = new Date(now()).toISOString();
          const status = attempts >= item.max_attempts ? 'failed' : 'pending';
          lastError = err.message;
          db.prepare(
            `UPDATE sync_queue
             SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?
             WHERE id = ?`,
          ).run(status, attempts, nextRetryIso, err.message, failIso, item.id);
          lastCloudHealth = {
            configured: true,
            connected: false,
            status: 'offline',
            message: err.message,
          };
          // Stop batch early if network/cloud is unreachable so we don't hammer offline endpoints
          break;
        }
      }

      return { ...getStatus(), batchSynced: syncedCount };
    } finally {
      running = false;
    }
  }

  function retryFailed() {
    const ts = new Date(now()).toISOString();
    const result = db
      .prepare(
        `UPDATE sync_queue
         SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = NULL, updated_at = ?
         WHERE status IN ('failed', 'pending')`,
      )
      .run(ts, ts);
    return { requeued: result.changes };
  }

  function getStatus() {
    const rows = db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM sync_queue
         GROUP BY status`,
      )
      .all();
    const counts = { pending: 0, processing: 0, synced: 0, failed: 0 };
    for (const r of rows) counts[r.status] = r.count;

    const recentErrors = db
      .prepare(
        `SELECT entity_type, entity_id, attempts, last_error, next_retry_at, updated_at
         FROM sync_queue
         WHERE last_error IS NOT NULL AND status != 'synced'
         ORDER BY updated_at DESC
         LIMIT 5`,
      )
      .all();

    return {
      configured: supabase.configured,
      cloud: lastCloudHealth,
      running,
      pendingCount: counts.pending + counts.processing,
      failedCount: counts.failed,
      syncedCount: counts.synced,
      lastSuccessfulSyncAt: db.getMeta('last_successful_sync_at', null),
      lastAttemptAt,
      lastError,
      recentErrors,
    };
  }

  function start() {
    if (timer || intervalMs <= 0) return;
    timer = setInterval(() => {
      processBatch().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    processBatch,
    retryFailed,
    getStatus,
    start,
    stop,
  };
}

module.exports = { createSyncService };
