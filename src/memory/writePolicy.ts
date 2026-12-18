import { finishIdempotentTask, tryStartIdempotentTask } from "../db/idempotency";
import { sha256Hex } from "../utils/hash";
import type { Env, MessageRecord } from "../types";

// Use the same non-thinking JSON settings as the Qwen memory filter.
// No changes to the main chat or to other providers' reasoning controls.
export function memoryJsonOptions(model: string) {
  return {
    response_format: { type: "json_object" as const },
    ...(model === "qwen/qwen3.7-flash" ? {
      reasoning: { enabled: false },
      enable_thinking: false
    } : {})
  };
}

// Automatic and historical writes must not copy credentials or opt-outs.
// This policy is separate from the user's authenticated manual memory tools.
export function excludedFromMemory(text: string): boolean {
  return /(?:忘记这|删掉这|撤回这|不(?:要|用|必|需要|能|允许|可以)?(?:你|再|帮我|给我|把.{0,12})?记(?:住|录|下|忆)|别(?:再|帮我)?记|密码|口令|密钥|验证码|令牌|\b(?:password|bearer|authorization|token|secret)\b|api[ _-]?key|(?:access|refresh)[ _-]?token|sk-[a-z0-9_-]{12,}|https?:\/\/\S*[?&#](?:key|token|auth|signature)=|[a-f0-9]{32,}|data:[^\s;,]+;base64,)/iu.test(text);
}

// RikkaHub also sends OpenAI multipart user turns. D1 serializes these as JSON.
// Only original text blocks are eligible, never attachments or tool results.
export function memoryText(content: string): string {
  const text = content.trim();
  if (!text.startsWith("[")) return text;
  try {
    const blocks = JSON.parse(text);
    if (Array.isArray(blocks) && blocks.some(b => typeof b?.type === "string")) {
      return blocks.filter(b => b?.type === "text" && typeof b.text === "string")
        .map(b => b.text.trim()).join("\n").trim();
    }
  } catch {
    // A regular message can also start with a bracket.
  }
  return text;
}

export function eligibleMessages(rows: MessageRecord[]): MessageRecord[] {
  return rows.flatMap(row => {
    const content = memoryText(row.content);
    return content && !excludedFromMemory(content) ? [{...row, content}] : [];
  });
}

export function explicitRequest(text: string): boolean {
  if (text.length < 5 || text.length > 500 || excludedFromMemory(text) ||
      /(?:忘记|删掉|撤回|[？?]|https?:|[0-9a-z_-]{24,})/i.test(text)) return false;
  return /^(?:(?:请|麻烦)?你?(?:帮我)?(?:长期|一直)?记住[：:，, ]*|(?:稳定长期偏好|长期偏好|稳定偏好|我的偏好是)[：: ]*).{2,}/u.test(text);
}

export function canonical(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

// The search index can lag behind a successful write. Share durable receipts
// across queue deliveries and the digest without logging or storing plaintext.
export async function writeOnce(
  env: Env, namespace: string, identity: string, save: () => Promise<boolean>
): Promise<boolean> {
  const key = "memory-write:" + await sha256Hex(JSON.stringify([namespace, identity]));
  if (!await tryStartIdempotentTask(env.DB, { key, taskType: "memory_write" })) {
    const row = await env.DB.prepare("SELECT status FROM idempotency_keys WHERE key = ?")
      .bind(key).first<{status: string}>();
    if (row?.status === "done") return false;
    throw new Error("Concurrent memory write; retry later");
  }
  try {
    const added = await save();
    await finishIdempotentTask(env.DB, {key, status: "done"});
    return added;
  } catch (error) {
    await finishIdempotentTask(env.DB, {key, status: "failed"});
    throw error;
  }
}
