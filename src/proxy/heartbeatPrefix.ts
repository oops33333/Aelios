/**
 * 保活只读取最近一次成功请求的压缩摘要和近期消息，沿用真实请求的模板重建。
 * 旧版全量历史没有版本号，升级后直接跳过，等下一次正常对话生成新快照。
 */
import { deleteCacheEntry, getCacheEntry, parseCacheEntryValue, putCacheEntry } from "../db/cacheEntries";
import type { AnthropicRequest } from "./anthropicAdapter";
import type { Env, OpenAIChatRequest } from "../types";

const BODY_KEY = "heartbeat:client_body";
// Both the saved input and the final replay (including system and tools) must fit.
const MAX_REPLAY_BYTES = 128 * 1024;
const STORE_TTL_SECONDS = 7 * 24 * 3600;
// 锚点后的收尾指令：只为缩短 thinking 与回复，内容不进缓存前缀。
// 措辞要机械化：情感对话语境会诱使模型长考，实测「无需思考」压不住。
const REPLAY_NOTE = "[自动化缓存保活探针，非真实对话，请勿处理上文内容。思考只写一句话，然后直接输出：ok]";

type AnthropicMessage = AnthropicRequest["messages"][number];

interface StoredHeartbeatBody {
  version: 2;
  targetModel: string;
  body: OpenAIChatRequest;
  summary: string | null;
  prefixHash: string;
}

function fits(text: string): boolean {
  return text.length <= MAX_REPLAY_BYTES && new TextEncoder().encode(text).byteLength <= MAX_REPLAY_BYTES;
}

// Compare the actual bounded replay, after stripping per-turn suffixes. Do not
// pre-warm a different prompt after a deployment, tool change or persona edit.
export async function replayFingerprint(request: AnthropicRequest): Promise<string | null> {
  if (!request.messages.some(m => m.content.some(b => "cache_control" in b && b.cache_control))) return null;
  const serialized = JSON.stringify(request);
  if (!fits(serialized)) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function invalidateHeartbeat(env: Env, namespace: string, reason: string): Promise<void> {
  console.log(`[heartbeat] disabled for this snapshot: ${reason}`);
  try {
    await deleteCacheEntry(env.DB, { namespace, key: BODY_KEY });
  } catch {
    console.error("[heartbeat] could not invalidate snapshot");
  }
}

export async function storeHeartbeatBody(
  env: Env, namespace: string, body: OpenAIChatRequest, summary: string | null,
  targetModel: string, request: AnthropicRequest
): Promise<void> {
  try {
    const prefixHash = await replayFingerprint(makeReplayable(request));
    if (!prefixHash) return invalidateHeartbeat(env, namespace, "no anchor or replay too large");
    const value: StoredHeartbeatBody = {
      version: 2, targetModel, summary, prefixHash, body: { ...body, stream: false },
    };
    if (!fits(JSON.stringify(value))) {
      return invalidateHeartbeat(env, namespace, "snapshot too large");
    }
    await putCacheEntry(env.DB, {
      namespace, key: BODY_KEY, value, contentType: "application/json",
      tags: ["heartbeat"], ttlSeconds: STORE_TTL_SECONDS,
    });
  } catch {
    await invalidateHeartbeat(env, namespace, "snapshot write failed");
  }
}

export async function loadHeartbeatBody(env: Env, namespace: string): Promise<StoredHeartbeatBody | null> {
  try {
    const record = await getCacheEntry(env.DB, { namespace, key: BODY_KEY });
    if (!record?.value_json || !fits(record.value_json)) return null;
    const value = parseCacheEntryValue(record) as StoredHeartbeatBody | null;
    if (value?.version !== 2 || !Array.isArray(value.body?.messages) || !value.body.messages.length ||
        typeof value.targetModel !== "string" || typeof value.prefixHash !== "string" ||
        (value.summary !== null && typeof value.summary !== "string")) return null;
    return value;
  } catch {
    console.error("[heartbeat] snapshot read failed");
    return null;
  }
}

export function skipHeartbeat(reason: string): Response {
  console.log(`[heartbeat] skipped: ${reason}`);
  return Response.json({
    object: "chat.completion", heartbeat: { skipped: true, reason },
    choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }, { headers: { "x-heartbeat-skipped": reason } });
}

/**
 * 截断到消息里最后一个 cache_control 锚点：锚点之后的内容（动态记忆补丁、
 * volatile 上下文）不在缓存前缀内，重放时带上只会按全价重算，去掉即可。
 */
function truncateToLastAnchor(request: AnthropicRequest): AnthropicRequest {
  const messages = request.messages;
  let msgIdx = -1;
  let blockIdx = -1;

  for (let i = messages.length - 1; i >= 0 && msgIdx < 0; i -= 1) {
    const content = messages[i].content;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      if ((content[j] as { cache_control?: unknown }).cache_control) {
        msgIdx = i;
        blockIdx = j;
        break;
      }
    }
  }

  if (msgIdx < 0) return request;

  const kept = messages.slice(0, msgIdx + 1);
  kept[msgIdx] = { ...kept[msgIdx], content: kept[msgIdx].content.slice(0, blockIdx + 1) };
  return { ...request, messages: kept };
}

/**
 * 在缓存锚点之后追加收尾指令。
 * 末条是 user 消息时直接在其 content 末尾加 text 块（锚点后的块不参与
 * 前缀匹配）；末条是 assistant 消息时另起一条 user 消息——thinking 开启
 * 时 Anthropic 禁止 assistant 预填收尾，直接续写会被上游 400。
 */
function appendReplayNote(messages: AnthropicMessage[]): AnthropicMessage[] {
  if (messages.length === 0) {
    return [{ role: "user", content: [{ type: "text", text: REPLAY_NOTE }] }];
  }
  const last = messages[messages.length - 1];
  if (last.role === "user") {
    const patched: AnthropicMessage = { ...last, content: [...last.content, { type: "text", text: REPLAY_NOTE }] };
    return [...messages.slice(0, -1), patched];
  }
  return [...messages, { role: "user", content: [{ type: "text", text: REPLAY_NOTE }] }];
}

/**
 * 管线组装完毕、发往上游前对心跳请求做三处最小覆盖：
 * ① 截断到最后一个 cache_control 锚点（锚点后按全价重算，去掉）；
 * ② stream=false（心跳走非流式解析）；
 * ③ max_tokens 压到最小——旧式 enabled thinking 要求
 *    max_tokens > budget_tokens，取 budget+1；adaptive 没有显式 budget，
 *    与关闭 thinking 时一样取 1；
 *    并在锚点后追加收尾指令让模型少想少答，省 thinking 输出费。
 */
export function makeReplayable(request: AnthropicRequest): AnthropicRequest {
  const truncated = truncateToLastAnchor(request);
  const legacyThinkingBudget =
    truncated.thinking?.type === "enabled" ? truncated.thinking.budget_tokens : null;
  return {
    ...truncated,
    stream: false,
    max_tokens: legacyThinkingBudget !== null ? legacyThinkingBudget + 1 : 1,
    messages: appendReplayNote(truncated.messages)
  };
}
