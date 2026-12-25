import { finishIdempotentTask, tryStartIdempotentTask } from "../db/idempotency";
import { searchMemoriesByText } from "../db/memories";
import {
  getMessagesByIds,
  listMessagesByNamespace,
} from "../db/messages";
import {
  getProcessingCursor,
  setProcessingCursor,
} from "../db/conversations";
import { extractMemoriesFromMessages, type ExtractedMemory } from "./extract";
import { persistMemoryWithMerge } from "./merge";
import { canonical, eligibleMessages, excludedFromMemory, explicitRequest, memoryText, writeOnce } from "./writePolicy";
import type { Env, MemoryMaintenanceQueueMessage, MessageRecord } from "../types";

const EXTRACT_BATCH_SIZE = 30;

function getMinImportance(env: Env): number {
  const value = Number(env.MEMORY_MIN_IMPORTANCE || 0.55);
  return Number.isFinite(value) ? value : 0.55;
}

async function isDuplicateMemory(
  env: Env,
  input: { namespace: string; memory: ExtractedMemory }
): Promise<boolean> {
  const existing = await searchMemoriesByText(env, {
    namespace: input.namespace,
    query: input.memory.content,
    strict: true,
    limit: 5
  });
  const content = canonical(input.memory.content);
  return existing.some((record) => canonical(record.content) === content);
}

function buildExplicitMemoryFallback(messages: MessageRecord[]): ExtractedMemory[] {
  return messages.flatMap((message): ExtractedMemory[] => {
    if (message.role !== "user") return [];
    const content = memoryText(message.content);
    if (!explicitRequest(content)) return [];
    return [
      {
        type: "note",
        content,
        importance: 0.72,
        confidence: 0.78,
        tags: ["explicit-memory"],
        source_message_ids: [message.id]
      }
    ];
  });
}

// Explicit requests are processed immediately. Other messages are summarized in batches.
export async function runMemoryMaintenance(
  env: Env,
  message: MemoryMaintenanceQueueMessage
): Promise<{ processed: boolean }> {
  if (env.ENABLE_AUTO_MEMORY === "false" || env.MEMORY_MODE === "none" || env.ENABLE_INCREMENTAL_MEMORY !== "true") return { processed: false };

  const started = await tryStartIdempotentTask(env.DB, {
    key: message.idempotencyKey,
    taskType: message.type
  });
  if (!started) return { processed: false };

  try {
    // Always scan current batch for explicit memory keywords (即时记忆).
    const currentBatch = await getMessagesByIds(env.DB, {
      namespace: message.namespace,
      ids: [message.fromMessageId, message.toMessageId]
    });

    const explicitMemories = buildExplicitMemoryFallback(currentBatch);
    for (const memory of explicitMemories) {
      if (memory.importance < getMinImportance(env)) continue;
      if (memory.confidence < 0.6) continue;
      await writeOnce(env, message.namespace, canonical(memory.content), async () => {
        if (await isDuplicateMemory(env, { namespace: message.namespace, memory })) return false;
        const saved = await persistMemoryWithMerge(env, {
          namespace: message.namespace,
          memory,
          source: message.source,
          evidence: currentBatch.find(row => row.id === memory.source_message_ids[0]),
          sourceMessageIds: memory.source_message_ids
        });
        if (!saved) throw new Error("Explicit memory write not confirmed");
        return true;
      });
    }

    // Check how many messages are pending extraction since last cursor.
    const cursor = await getProcessingCursor(env.DB, message.namespace);
    const batch = await listMessagesByNamespace(env.DB, message.namespace, cursor?.value ?? null, EXTRACT_BATCH_SIZE);
    if (batch.length < EXTRACT_BATCH_SIZE) {
      await finishIdempotentTask(env.DB, {
        key: message.idempotencyKey,
        status: "done"
      });
      return { processed: false };
    }

    // Only advance the cursor after all required writes have been confirmed.
    // Don't promote raw transcript fragments to permanent memory on a model outage.
    const eligible = eligibleMessages(batch);
    if (eligible.length) {
      const pageKey = JSON.stringify(["batch", ...batch.map(m => m.id)]);
      await writeOnce(env, message.namespace, pageKey, async () => {
        const extraction = await extractMemoriesFromMessages(env, eligible);
        const summaryContent = extraction.summary_patch?.trim();
        if (!summaryContent || excludedFromMemory(summaryContent)) {
          throw new Error("Batch summary missing or unsafe; keep the extraction cursor");
        }
        const summaryMemory: ExtractedMemory = {
          type: "summary",
          content: summaryContent,
          importance: 0.6,
          confidence: 0.9,
          tags: ["batch-summary"],
          source_message_ids: eligible.map(m => m.id)
        };
        if (await isDuplicateMemory(env, { namespace: message.namespace, memory: summaryMemory })) return false;
        const saved = await persistMemoryWithMerge(env, {
          namespace: message.namespace,
          memory: summaryMemory,
          source: "batch_summary",
          sourceMessageIds: summaryMemory.source_message_ids
        });
        if (!saved) throw new Error("Batch summary write not confirmed");
        return true;
      });
    }

    // Advance cursor to the last message's created_at.
    const lastMessage = batch[batch.length - 1];
    if (lastMessage?.created_at) {
      await setProcessingCursor(env.DB, message.namespace, `${lastMessage.created_at}|${lastMessage.id}`);
    }

    await finishIdempotentTask(env.DB, {
      key: message.idempotencyKey,
      status: "done"
    });
    return { processed: true };
  } catch (error) {
    await finishIdempotentTask(env.DB, {
      key: message.idempotencyKey,
      status: "failed"
    });
    throw error;
  }
}
