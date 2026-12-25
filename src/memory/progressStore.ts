import type { Env, MemoryApiRecord, MemoryRecord } from "../types";
import { getMemoryById, updateMemory } from "../db/memories";
import { toMemoryApiRecord } from "./search";
import { excludedFromMemory } from "./writePolicy";
import { progressKey, progressPatch, progressTime, type Progress } from "./progress";

export function confirmProgress(saved: MemoryRecord | null, stage: Progress, refs: string[]) {
  const row = saved && toMemoryApiRecord(saved);
  if (!row || progressKey(row.tags) !== stage.key || progressTime(row.tags) !== stage.at ||
      !refs.every(id => row.source_message_ids.includes(id))) {
    throw new Error("Progress metadata not confirmed");
  }
}

export async function editProgress(
  env: Env, namespace: string, stage: Progress, old: MemoryApiRecord
): Promise<{saved: MemoryRecord; changed: boolean} | null> {
  const key = progressKey(old.tags);
  if (old.namespace !== namespace || old.namespace === "sweepy-mirror" || !old.id.startsWith("am-") ||
      old.pinned || old.archived || old.status !== "active" || ["summary","daily_summary","excerpt","identity","persona","boundary"].includes(old.type) ||
      (key && key !== stage.key) || (!key && (old.id !== stage.target || old.content.length > 180)) ||
      excludedFromMemory(old.content)) return null;

  const live = await getMemoryById(env, {namespace, id:old.id, strict:true});
  if (!live || live.namespace !== namespace || live.status !== "active" || live.pinned || live.archived ||
      live.content !== old.content || live.updated_at !== old.updated_at) return null;
  const current = toMemoryApiRecord(live);
  if (progressKey(current.tags) !== key) return null;
  if (progressTime(current.tags) > stage.at ||
      (key && stage.refs.every(id => current.source_message_ids.includes(id)))) return {saved:live, changed:false};
  const patch = progressPatch(stage, current);
  const saved = await updateMemory(env, {namespace, id:old.id, patch});
  confirmProgress(saved, stage, patch.sourceMessageIds);
  return saved && {saved, changed:true};
}
