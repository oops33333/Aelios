import { readCursor, writeCursor } from "../db/retention";
import type { Env } from "../types";
import { formatDate, getDateRangeForLabel, runDailyMemoryDigest } from "./dailyDigest";

// One snapshot per namespace, taken on first use after the storage migration.
// Never queue transcripts. D1 stores progress only, and keeps its usual retention policy.
export async function recoverPendingMemories(
  env: Env, namespace: string, hourly = false
): Promise<boolean> {
  if (env.ENABLE_DAILY_MEMORY_DIGEST === "false" || env.ENABLE_AUTO_MEMORY === "false" ||
      env.MEMORY_MODE === "none" || namespace !== (env.DAILY_DIGEST_NAMESPACE?.trim() || "default")) return false;
  const key = "memory_recovery_v1:" + namespace;
  const now = new Date().toISOString();
  let until = await readCursor(env.DB, key);
  if (!until) {
    await env.DB.prepare("INSERT OR IGNORE INTO processing_cursors(name, value, updated_at) VALUES (?, ?, ?)")
      .bind(key, now, now).run();
    until = await readCursor(env.DB, key);
  }
  if (!until) return false;
  const catchUp = until === "done";
  if (catchUp && !hourly) return false;
  const retryAt = await readCursor(env.DB, key + ":retry");
  if (retryAt && retryAt > now) return true;
  const zone = env.DAILY_DIGEST_TIME_ZONE?.trim() || "Asia/Singapore";
  if (catchUp) {
    // After the migration, resume failed or truncated daily jobs as well.
    // Keep today's data and the previous day until the normal 04:10 digest.
    const eligible = formatDate(new Date(Date.now() - (4 * 60 + 10) * 60_000), zone);
    until = getDateRangeForLabel(eligible, zone).startIso;
  }
  // Ask only for the first remaining timestamp, even if many old days are present.
  let start = "";
  for (;;) {
    const row = await env.DB.prepare(
      `SELECT MIN(created_at) AS first_at FROM messages WHERE namespace = ?
       AND role IN ('user','assistant') AND created_at >= ? AND created_at < ?`
    ).bind(namespace, start, until).first<{first_at: string | null}>();
    if (!row?.first_at) break;
    const day = formatDate(new Date(row.first_at), zone);
    const end = getDateRangeForLabel(day, zone).endIso;
    const cursor = await readCursor(env.DB, `daily_digest:${namespace}:${day}`);
    if (!cursor?.startsWith("done:")) {
      let result;
      try {
        result = await runDailyMemoryDigest(env, namespace, {dateLabel:day, recoverUntil:until});
      } catch (error) {
        // Chat traffic must not amplify a provider outage.
        await writeCursor(env.DB, key + ":retry", new Date(Date.now() + 15 * 60_000).toISOString());
        throw error;
      }
      if (result.ran) console.log("memory recovery", result.stats);
      if (result.stats?.hasMore) return true;
      if (end < until) return true;
    }
    if (end <= start) throw new Error("Unexpected recovery date");
    start = end;
  }
  if (catchUp) return false;
  await env.DB.prepare("UPDATE processing_cursors SET value='done', updated_at=? WHERE name=? AND value=?")
    .bind(now, key, until).run();
  return false;
}
