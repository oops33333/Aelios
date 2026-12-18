import { nowIso } from "../utils/time";

export async function tryStartIdempotentTask(
  db: D1Database,
  input: { key: string; taskType: string }
): Promise<boolean> {
  const now = nowIso();

  // Claim retryable and abandoned tasks atomically. A D1 error must be retried
  // by the queue, never treated as an already-completed delivery.
  const stale = new Date(Date.now() - 20 * 60_000).toISOString();
  const result = await db.prepare(
    `INSERT INTO idempotency_keys (key, task_type, status, created_at, updated_at)
     VALUES (?, ?, 'processing', ?, ?)
     ON CONFLICT(key) DO UPDATE SET status = 'processing', updated_at = excluded.updated_at
     WHERE idempotency_keys.status = 'failed' OR
       (idempotency_keys.status = 'processing' AND idempotency_keys.task_type IN ('memory_maintenance', 'memory_write')
        AND idempotency_keys.updated_at < ?)`
  ).bind(input.key, input.taskType, now, now, stale).run();
  return result.meta.changes === 1;
}

export async function finishIdempotentTask(
  db: D1Database,
  input: { key: string; status: "done" | "failed" }
): Promise<void> {
  await db
    .prepare("UPDATE idempotency_keys SET status = ?, updated_at = ? WHERE key = ?")
    .bind(input.status, nowIso(), input.key)
    .run();
}
