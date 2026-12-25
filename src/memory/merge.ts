import { createMemory, getMemoryById, updateMemory } from "../db/memories";
import { callOpenAICompat } from "../proxy/openaiAdapter";
import type { Env, MemoryApiRecord, MemoryRecord, MessageRecord, OpenAIChatRequest, OpenAIChatResponse } from "../types";
import { deleteMemoryEmbedding, upsertMemoryEmbedding } from "./embedding";
import type { ExtractedMemory } from "./extract";
import { excludedFromMemory, memoryJsonOptions } from "./writePolicy";
import { collectProgress, ordinaryTags, progressKey } from "./progress";
import { editProgress } from "./progressStore";
import { searchMemories } from "./search";

const MERGE_CANDIDATE_TOP_K = 5;
const MERGE_SCORE_THRESHOLD = 0.82;
const CORRECTION_PATTERN = /(之前|刚才|上次).{0,12}(说错|记错|错了|不是|改成|更正)|不是.+是|应(?:该)?改为|改成/;

type MergeAction = "keep_both" | "merge" | "supersede";

interface MemoryMergeDecision {
  action: MergeAction;
  target_id?: string;
  content?: string;
  type?: string;
  importance?: number;
  confidence?: number;
  tags?: string[];
}

interface PersistMemoryInput {
  namespace: string;
  memory: ExtractedMemory;
  source: string;
  sourceMessageIds: string[];
  evidence?: MessageRecord;
}

function parseJsonArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function clampScore(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : fallback;
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "");
}

function isCorrection(text: string): boolean {
  return CORRECTION_PATTERN.test(text);
}

function extractJsonObject(text: string): unknown | null {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Some models wrap JSON in prose.
  }

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

function parseDecision(text: string): MemoryMergeDecision | null {
  const parsed = extractJsonObject(text);
  if (!parsed || typeof parsed !== "object") return null;

  const raw = parsed as {
    action?: unknown;
    target_id?: unknown;
    content?: unknown;
    type?: unknown;
    importance?: unknown;
    confidence?: unknown;
    tags?: unknown;
  };

  if (raw.action !== "keep_both" && raw.action !== "merge" && raw.action !== "supersede") {
    return null;
  }

  return {
    action: raw.action,
    target_id: typeof raw.target_id === "string" ? raw.target_id : undefined,
    content: typeof raw.content === "string" && raw.content.trim() ? raw.content.trim() : undefined,
    type: typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : undefined,
    importance: typeof raw.importance === "number" && Number.isFinite(raw.importance) ? raw.importance : undefined,
    confidence: typeof raw.confidence === "number" && Number.isFinite(raw.confidence) ? raw.confidence : undefined,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : undefined
  };
}

// 记忆分家（2026-07-11）：sweepy-mirror 镜像行由服务端同步脚本独占管辖，
// 任何写入都会在下一轮全量同步被主库冲回。若把镜像行当 merge/supersede 目标，
// 合并进去的新内容会无声蒸发（C1 事故路径）。故镜像行一律视同 pinned：
// 只能 keep_both，新记忆必须落到 default namespace 自产区。
const MIRROR_NAMESPACE = "sweepy-mirror";

function isMirrorRecord(record: { namespace?: string | null }): boolean {
  return record.namespace === MIRROR_NAMESPACE;
}

function chooseFallbackDecision(
  incoming: ExtractedMemory,
  candidates: MemoryApiRecord[]
): MemoryMergeDecision {
  const target = candidates.find((candidate) => !candidate.pinned && !isMirrorRecord(candidate));
  if (!target) return { action: "keep_both" };

  if (isCorrection(incoming.content)) {
    return {
      action: "supersede",
      target_id: target.id,
      content: incoming.content,
      type: incoming.type,
      importance: incoming.importance,
      confidence: incoming.confidence,
      tags: incoming.tags
    };
  }

  return { action: "keep_both" };
}

function buildMergePrompt(input: { incoming: ExtractedMemory; candidates: MemoryApiRecord[] }): string {
  const candidates = input.candidates.map((candidate) => ({
    id: candidate.id,
    type: candidate.type,
    content: candidate.content,
    importance: candidate.importance,
    confidence: candidate.confidence,
    pinned: candidate.pinned || isMirrorRecord(candidate),
    tags: ordinaryTags(candidate.tags),
    progress_key: progressKey(candidate.tags),
    score: candidate.score
  }));

  return [
    "你是长期记忆去重与纠错器。请判断一条新记忆和候选旧记忆之间的关系。",
    "只输出 JSON，不要 markdown，不要解释。",
    "",
    "规则：",
    "- 如果新记忆和旧记忆表达同一稳定事实/偏好且兼容，action=merge。",
    "- 同一人同一目标的后续进展用 merge，意愿不等于行动。候选有 progress_key 时，content 只写用户确认的最新情况，程序会保留起点。不同人或目标分开。",
    "- 如果新记忆明确纠正旧记忆，例如\u201C之前说错了\u201D\u201C不是 X 是 Y\u201D\u201C改成 Y\u201D，action=supersede。",
    "- 如果不确定、只是主题相近、或会丢失细节，action=keep_both。",
    "- pinned=true 的候选记忆不能被 merge 或 supersede，只能 keep_both。",
    "- 不要添加输入里没有的新事实。",
    "",
    "输出格式：",
    JSON.stringify({
      action: "merge",
      target_id: "mem_x",
      content: "合并后的记忆正文",
      type: "preference",
      importance: 0.8,
      confidence: 0.9,
      tags: ["preference"]
    }),
    "",
    `新记忆：${JSON.stringify(input.incoming)}`,
    "",
    `候选旧记忆：${JSON.stringify(candidates)}`
  ].join("\n");
}

async function decideMemoryMerge(
  env: Env,
  incoming: ExtractedMemory,
  candidates: MemoryApiRecord[]
): Promise<MemoryMergeDecision> {
  const model = env.SUMMARY_MODEL || env.MEMORY_MODEL;
  if (!model || candidates.length === 0) {
    return chooseFallbackDecision(incoming, candidates);
  }

  const request: OpenAIChatRequest = {
    model,
    messages: [
      {
        role: "system",
        content: "你是严格的 JSON 生成器。你只输出 JSON。"
      },
      {
        role: "user",
        content: buildMergePrompt({ incoming, candidates })
      }
    ],
    temperature: 0,
    max_tokens: 700,
    ...memoryJsonOptions(model),
    stream: false
  };

  try {
    const response = await callOpenAICompat(env, request);
    if (!response.ok) return chooseFallbackDecision(incoming, candidates);

    const parsed = (await response.json()) as OpenAIChatResponse;
    const message = parsed.choices?.[0]?.message as
      | ({ content?: unknown })
      | undefined;
    const content = typeof message?.content === "string" ? message.content.trim() : "";
    return parseDecision(content) ?? chooseFallbackDecision(incoming, candidates);
  } catch (error) {
    console.error("memory merge decision failed", error);
    return chooseFallbackDecision(incoming, candidates);
  }
}

async function findMergeCandidates(
  env: Env,
  input: { namespace: string; memory: ExtractedMemory }
): Promise<MemoryApiRecord[]> {
  const matches = await searchMemories(env, {
    namespace: input.namespace,
    query: input.memory.content,
    topK: MERGE_CANDIDATE_TOP_K
  });

  const incomingText = normalizeText(input.memory.content);
  return matches.filter((match) => {
    if (match.status !== "active") return false;
    // Batch summaries cover many independent topics. They must never overwrite
    // a plan or get folded into one by the incremental merge model.
    if ((input.memory.type === "summary") !== (match.type === "summary")) return false;
    if (progressKey(match.tags) && input.memory.type === "summary") return false;
    if (normalizeText(match.content) === incomingText) return true;
    return typeof match.score === "number" && match.score >= MERGE_SCORE_THRESHOLD;
  });
}

async function createNewMemory(env: Env, input: PersistMemoryInput): Promise<MemoryRecord> {
  const created = await createMemory(env, {
    namespace: input.namespace,
    type: input.memory.type,
    content: input.memory.content,
    importance: input.memory.importance,
    confidence: input.memory.confidence,
    tags: input.memory.tags,
    source: input.source,
    sourceMessageIds: input.sourceMessageIds
  });

  await upsertMemoryEmbedding(env, created);
  return created;
}

function resolveTarget(decision: MemoryMergeDecision, candidates: MemoryApiRecord[]): MemoryApiRecord | null {
  if (decision.target_id) {
    return candidates.find((candidate) => candidate.id === decision.target_id) ?? null;
  }
  return candidates.find((candidate) => !candidate.pinned && !isMirrorRecord(candidate)) ?? null;
}

export async function persistMemoryWithMerge(
  env: Env,
  input: PersistMemoryInput
): Promise<MemoryRecord | null> {
  let candidates: MemoryApiRecord[];
  try {
    candidates = await findMergeCandidates(env, { namespace: input.namespace, memory: input.memory });
  } catch (error) {
    console.error("memory merge candidate search failed", error);
    return createNewMemory(env, input);
  }

  if (candidates.length === 0) return createNewMemory(env, input);

  const decision = await decideMemoryMerge(env, input.memory, candidates);
  if ((decision.action === "merge" || decision.action === "supersede") && !decision.target_id) {
    return createNewMemory(env, input);
  }

  if (decision.content && excludedFromMemory(decision.content)) {
    throw new Error("Unsafe automatic merge");
  }
  const target = resolveTarget(decision, candidates);
  if (!target || decision.action === "keep_both" || target.pinned || isMirrorRecord(target)) {
    return createNewMemory(env, input);
  }

  const key = progressKey(target.tags);
  if (key) {
    // Reuse the existing explicit-request merge decision and original evidence.
    // Never let a fallback correction supersede a tracked goal.
    if (decision.action !== "merge" || !input.evidence || !input.memory.tags.includes("explicit-memory")) {
      return createNewMemory(env, input);
    }
    const [stage] = collectProgress([{
      target_id:target.id, progress_key:key, content:decision.content, source_message_ids:input.sourceMessageIds
    }], [input.evidence]);
    if (!stage) return createNewMemory(env, input);
    const result = await editProgress(env, input.namespace, stage, target);
    if (!result) throw new Error("Progress changed before explicit write; retry");
    return result.saved;
  }

  const existing = await getMemoryById(env, { namespace: input.namespace, id: target.id, strict: true });
  if (!existing || existing.namespace !== input.namespace || existing.status !== "active" ||
      existing.archived || existing.pinned || isMirrorRecord(existing) || !existing.id.startsWith("am-") ||
      existing.content !== target.content || existing.updated_at !== target.updated_at) {
    return createNewMemory(env, input);
  }

  if (decision.action === "merge") {
    if (!decision.content) return createNewMemory(env, input);

    const merged = await updateMemory(env, {
      namespace: input.namespace,
      id: existing.id,
      patch: {
        type: decision.type ?? input.memory.type ?? existing.type,
        content: decision.content,
        importance: Math.max(existing.importance, clampScore(decision.importance, input.memory.importance)),
        confidence: Math.max(existing.confidence, clampScore(decision.confidence, input.memory.confidence)),
        tags: uniqueStrings([...parseJsonArray(existing.tags), ...input.memory.tags, ...ordinaryTags(decision.tags ?? [])]),
        sourceMessageIds: uniqueStrings([...parseJsonArray(existing.source_message_ids), ...input.sourceMessageIds])
      }
    });

    if (merged) await upsertMemoryEmbedding(env, merged);
    return merged;
  }

  if (decision.action === "supersede") {
    const replacement = await createNewMemory(env, {
      ...input,
      memory: {
        ...input.memory,
        type: decision.type ?? input.memory.type,
        content: decision.content ?? input.memory.content,
        importance: clampScore(decision.importance, input.memory.importance),
        confidence: clampScore(decision.confidence, input.memory.confidence),
        tags: uniqueStrings([...input.memory.tags, ...ordinaryTags(decision.tags ?? [])])
      }
    });

    const superseded = await updateMemory(env, {
      namespace: input.namespace,
      id: existing.id,
      patch: { status: "superseded" }
    });
    if (superseded) {
      try {
        await deleteMemoryEmbedding(env, superseded);
      } catch (error) {
        // D1 status is already superseded, and search filters inactive D1 records.
        // A stale vector is annoying but should not block writing the corrected memory.
        console.error("failed to delete superseded memory embedding", error);
      }
    }

    return replacement;
  }

  return createNewMemory(env, input);
}
