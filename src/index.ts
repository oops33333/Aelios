import { handleAdmin } from "./api/admin";
import { handleHealth } from "./api/health";
import { handleCache } from "./api/cache";
import { handleCacheHealth, handleVectorHealth, handleVectorReindex } from "./api/debug";
import { handleChatCompletions } from "./api/chatCompletions";
import { handleGuideDogChatCompletions } from "./api/guideDog";
import { handleIngestMessagesApi, handleMemories, handleSearchMemoriesApi } from "./api/memories";
import { handleMcp } from "./api/mcp";
import { handleAeliosMemoryMcp } from "./api/aeliosMemoryMcp";
import { handleModels } from "./api/models";
import { handleUsage } from "./api/usage";
import { runDailyMemoryDigest } from "./memory/dailyDigest";
import { recoverPendingMemories } from "./memory/recovery";
import { runMemoryRetention } from "./memory/retention";
import { handleQueueMessage } from "./queue/consumer";
import type { Env, QueueMessage } from "./types";
import { openAiError } from "./utils/json";

function getDailyDigestNamespace(env: Env): string {
  return env.DAILY_DIGEST_NAMESPACE?.trim() || "default";
}

function getDailyDigestMaxRuns(env: Env): number {
  const parsed = Number(env.DAILY_DIGEST_MAX_RUNS || 3);
  if (!Number.isFinite(parsed)) return 3;
  return Math.min(Math.max(Math.floor(parsed), 1), 10);
}

async function runDailyMemoryDigestBatches(env: Env, namespace: string): Promise<unknown[]> {
  const results: unknown[] = [];
  const maxRuns = getDailyDigestMaxRuns(env);

  for (let i = 0; i < maxRuns; i += 1) {
    const result = await runDailyMemoryDigest(env, namespace);
    results.push(result);
    if (!result.ran || !result.stats?.hasMore) break;
  }

  return results;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/admin" || url.pathname === "/memory-admin")) {
      return handleAdmin();
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return handleHealth(env);
    }

    if (request.method === "GET" && url.pathname === "/v1/models") {
      return handleModels(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/usage") {
      return handleUsage(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/last-activity") {
      const row = await env.DB.prepare(
        "SELECT MAX(created_at) as last_at FROM messages WHERE namespace = 'default'"
      ).first<{ last_at: string | null }>();
      return new Response(JSON.stringify({ lastActivity: row?.last_at || null }), {
        headers: { "content-type": "application/json" }
      });
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      return handleChatCompletions(request, env, ctx);
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/v1/guide-dog/chat/completions" || url.pathname === "/guide-dog/v1/chat/completions")
    ) {
      return handleGuideDogChatCompletions(request, env);
    }

    if (url.pathname === "/aelios-memory/mcp") {
      return handleAeliosMemoryMcp(request, env);
    }

    if (url.pathname === "/mcp" || url.pathname === "/memory-mcp") {
      return handleMcp(request, env, ctx);
    }

    if (url.pathname.startsWith("/v1/memories")) {
      return handleMemories(request, env, ctx);
    }

    if (url.pathname === "/v1/memory" || url.pathname.startsWith("/v1/memory/")) {
      return handleMemories(request, env, ctx);
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/v1/ingest/messages" || url.pathname === "/v1/messages/ingest")
    ) {
      return handleIngestMessagesApi(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/v1/search/memories") {
      return handleSearchMemoriesApi(request, env);
    }

    if (url.pathname.startsWith("/v1/cache/")) {
      return handleCache(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/debug/cache_health") {
      return handleCacheHealth(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/debug/vector_health") {
      return handleVectorHealth(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/debug/vector_reindex") {
      return handleVectorReindex(request, env);
    }

    return openAiError("Not found", 404);
  },

  async queue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        await handleQueueMessage(message.body, env);
        message.ack();
      } catch (error) {
        console.error("queue message failed", error);
        message.retry();
      }
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const namespace = getDailyDigestNamespace(env);
    // Hourly catch-up checks are cheap once the one-time snapshot has drained.
    // Keep the normal digest and lifecycle schedule at 04:10 Asia/Shanghai.
    if (controller.cron === "35 * * * *") {
      await recoverPendingMemories(env, namespace, true);
      return;
    }
    try {
      const digest = await runDailyMemoryDigestBatches(env, namespace);
      console.log("scheduled daily memory maintenance", {namespace, digest});
    } finally {
      await runMemoryRetention(env, namespace);
    }
  }
};
