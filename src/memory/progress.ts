import type { MemoryApiRecord, MessageRecord } from "../types";
import { canonical, excludedFromMemory } from "./writePolicy";

// Store the identity and the last *user message* time on the existing row.
// Neither a topic match nor an embedding score authorizes an edit.
const KEY = "progress:";
const AT = "progress-at:";
const FIRST = "起初，";
const NOW = "后来，";

export function ordinaryTags(tags: string[]): string[] {
  return tags.filter(tag => !tag.startsWith(KEY) && !tag.startsWith(AT));
}

export function progressKey(tags: string[]): string | undefined {
  return tags.find(tag => tag.startsWith(KEY))?.slice(KEY.length);
}

export function progressTime(tags: string[]): number {
  return Number(tags.find(tag => tag.startsWith(AT))?.slice(AT.length)) || 0;
}

// A single ranked slot per exact person/goal in each namespace. Never hide
// pinned, unmarked or read-only rows, and never rewrite the underlying history.
export function onePerGoal<T extends {
  id: string; tags?: string[]; namespace: string; pinned?: boolean; status: string
}>(rows: T[]): T[] {
  const slots = new Map<string, number>();
  const result: T[] = [];
  for (const row of rows) {
    const key = progressKey(row.tags ?? []);
    if (!key || row.pinned || row.status !== "active" || !row.id.startsWith("am-") ||
        row.namespace === "sweepy-mirror") {
      result.push(row);
      continue;
    }
    const identity = JSON.stringify([row.namespace, key]);
    const slot = slots.get(identity);
    if (slot === undefined) {
      slots.set(identity, result.length);
      result.push(row);
    } else if (progressTime(row.tags ?? []) > progressTime(result[slot].tags ?? [])) {
      result[slot] = row;
    }
  }
  return result;
}

// Spend a few existing prompt slots on relevant plans outside the high-priority
// head. Overlap influences visibility only. No per-message embedding requests.
export function digestContext(pool: MemoryApiRecord[], messages: MessageRecord[], limit: number) {
  if (pool.length <= limit) return pool;
  const head = pool.slice(0, limit);
  const slots = Math.min(12, Math.ceil(limit / 5), head.filter(row => !row.pinned).length);
  if (!slots) return head;
  const words = (s: string) => {
    const parts = new Set<string>();
    for (const match of s.normalize("NFKC").toLowerCase().matchAll(/(?=([\p{Script=Han}]{2}))|([a-z0-9]{3,})/gu)) {
      parts.add(match[1] || match[2]);
    }
    return parts;
  };
  const used = words(messages.filter(m => m.role === "user").map(m => m.content.slice(0, 1200)).join("|"));
  let keep = head.filter(row => !row.pinned).length - slots;
  const fixed = head.filter(row => row.pinned || keep-- > 0);
  const ids = new Set(fixed.map(row => row.id));
  const extra = pool.filter(row => !ids.has(row.id) && !row.pinned && row.id.startsWith("am-") &&
    !["summary", "daily_summary", "excerpt"].includes(row.type)).map(row => {
      const key = progressKey(row.tags);
      const overlap = [...words(row.content.slice(0, 260))].filter(word => used.has(word)).length;
      const goal = key ? [...words(key.split("/")[1] || "")].filter(word => used.has(word)).length : 0;
      return {row, score: overlap + 3 * goal};
    }).filter(item => item.score > 0).sort((a,b) => b.score - a.score).slice(0, slots);
  for (const {row} of extra) ids.add(row.id);
  const fill = head.filter(row => !ids.has(row.id)).slice(0, slots - extra.length);
  return [...fixed, ...extra.map(item => item.row), ...fill];
}

export interface ProgressInput {
  progress_key?: string;
  target_id?: string;
  content?: string;
  source_message_ids?: string[];
  tags?: string[];
}

export interface Progress {
  key: string;
  target?: string;
  current: string;
  initial: string;
  refs: string[];
  at: number;
  tags: string[];
}

// Fold same-page stages in transcript order, not provider JSON order. Only
// accept a bounded actor/goal and actual eligible user turns in this page.
export function collectProgress(items: ProgressInput[], messages: MessageRecord[]): Progress[] {
  const users = new Map(messages.filter(m => m.role === "user").map((m, i) => [m.id, {m, i}]));
  const groups = new Map<string, Progress>();
  const ambiguous = new Set<string>();
  const stages = items.flatMap(item => {
    if (!item.progress_key) return [];
    const key = canonical(item.progress_key);
    const refs = [...new Set(item.source_message_ids)];
    const current = item.content?.trim();
    if (!/^[\p{L}\p{N}_-]{1,20}\/[\p{L}\p{N}_.-]{2,48}$/u.test(key) ||
        !current || current.length > 180 || excludedFromMemory([key, current, ...(item.tags || [])].join(" ")) ||
        !refs.length || !refs.every(id => users.has(id))) return [];
    const last = refs.map(id => users.get(id)!).sort((a, b) => b.i - a.i)[0];
    const at = Date.parse(last.m.created_at);
    if (!Number.isFinite(at)) return [];
    return [{key, refs, current, at, order:last.i, target:item.target_id, tags:ordinaryTags(item.tags || [])}];
  }).sort((a, b) => a.order - b.order || Number(!!a.target) - Number(!!b.target));
  for (const stage of stages) {
    const previous = groups.get(stage.key);
    if (previous?.target && stage.target && previous.target !== stage.target) ambiguous.add(stage.key);
    groups.set(stage.key, {
      ...stage, target:stage.target || previous?.target,
      initial:previous?.initial || stage.current,
      refs:[...new Set([...(previous?.refs || []), ...stage.refs])]
    });
  }
  return [...groups.values()].filter(stage => !ambiguous.has(stage.key));
}

export function progressPatch(stage: Progress, old?: MemoryApiRecord) {
  const previous = old?.content.trim() || stage.initial;
  const boundary = previous.indexOf(NOW, FIRST.length);
  const first = old && progressKey(old.tags) && previous.startsWith(FIRST) && boundary > FIRST.length
    ? previous.slice(FIRST.length, boundary) : previous;
  const sentence = /[。！？.!?]$/u.test(first) ? first : first + "。";
  const content = canonical(first) === canonical(stage.current)
    ? stage.current : FIRST + sentence + NOW + stage.current;
  return {
    content,
    // Keep stable labels, not an ever-growing list of past stages.
    tags:[...new Set([...ordinaryTags(old?.tags ?? stage.tags.slice(0, 6)), KEY + stage.key, AT + stage.at])],
    sourceMessageIds:[...new Set([...(old?.source_message_ids || []), ...stage.refs])]
  };
}
