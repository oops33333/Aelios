// Only the history compressor uses this policy. Never retry the actual chat.
const MAX_EXTRA_CALLS = 2; // shared by all uncached segments in one client request
const MAX_WAIT_MS = 8_000;
const ATTEMPT_MS = 30_000;
const SEGMENT_MS = 55_000;

type Failure = number | "timeout" | "network" | "invalid output" | "empty content" | "only thinking content";

function retryAfter(value: string | null): number {
  if (!value) return 0;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

export class CompressionFailure extends Error {
  constructor(
    readonly code: Failure,
    readonly waitMs = 0,
    readonly stop = false,
    readonly sharedLimit = false,
  ) {
    // Keep the existing status-only log format for the Cloudflare log reader.
    super(`Compress model returned ${code}`);
  }

  get transient(): boolean {
    return !this.stop && (typeof this.code !== "number" ||
      [408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524].includes(this.code));
  }

  get hint(): string {
    if (this.code === 429) return this.sharedLimit
      ? "OpenRouter 账户限流（429），请稍后重试。"
      : "压缩服务限流（429），请稍后重试。";
    if (this.code === 402) return "压缩服务额度受限（402），请检查余额、密钥额度或预算。";
    if (this.code === 401 || this.code === 403) return "请检查压缩服务的授权或权限。";
    if (this.code === "timeout" || this.code === 408 || this.code === 504) return "压缩服务超时，请稍后重试。";
    return this.transient ? "压缩服务暂时不可用，请稍后重试。" : "请检查压缩服务状态或请求参数。";
  }
}

// Read only the status and retry hints. Never pass payloads or free-form
// provider messages to logs, the caller, or another model.
export async function readCompressionResult(response: Response): Promise<string> {
  const data = await response.json<{
    error?: { code?: number; metadata?: { limit_source?: string } };
    choices?: { finish_reason?: string; message?: { content?: unknown } }[];
  }>().catch(() => null);
  if (!response.ok || data?.error) {
    const code = !response.ok ? response.status : Number(data?.error?.code);
    if (!Number.isInteger(code) || code < 400 || code > 599) throw new CompressionFailure("invalid output", 0, true);
    throw new CompressionFailure(
      code, retryAfter(response.headers.get("Retry-After")),
      response.headers.get("X-Should-Retry")?.toLowerCase() === "false",
      code === 429 && data?.error?.metadata?.limit_source === "openrouter_guardrail_rate_limit",
    );
  }
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "content_filter") throw new CompressionFailure(403);
  if (!data) throw new CompressionFailure("invalid output");
  const text = choice?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new CompressionFailure("empty content");
  return text;
}

// One instance per cascade, never global. A working fallback can finish this
// request without hammering the primary again. The next request starts fresh.
export class CompressionRoute {
  private extra = 0;
  private waited = 0;
  private sharedLimit = false;
  private readonly backup?: string;

  constructor(private model: string, fallback?: string) {
    const candidate = fallback?.trim();
    if (candidate && candidate.toLowerCase() !== model.trim().toLowerCase()) this.backup = candidate;
  }

  async run(segment: number, call: (model: string, signal: AbortSignal) => Promise<string>): Promise<string> {
    const deadline = Date.now() + SEGMENT_MS;
    for (;;) {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(ATTEMPT_MS, deadline - Date.now())));
      try {
        return await call(this.model, signal);
      } catch (error) {
        if (!(error instanceof CompressionFailure)) throw error;
        this.sharedLimit ||= error.sharedLimit;
        // A later 429 may omit the metadata sent with the first one.
        const failure = this.sharedLimit && error.code === 429
          ? new CompressionFailure(429, error.waitMs, error.stop, true) : error;
        if (!failure.transient || this.extra >= MAX_EXTRA_CALLS) throw failure;
        // A timed-out or unusable generation may already have incurred a charge.
        // Skip re-running it on the same model. A shared limit cannot be
        // addressed by switching models on the same account.
        const switchNow = typeof failure.code === "string" && failure.code !== "network";
        const next = !this.sharedLimit && (switchNow || this.extra > 0) ? this.backup : undefined;
        if (switchNow && (!next || this.model === next)) throw failure;
        const base = 1000 * 2 ** this.extra;
        const delay = Math.max(failure.waitMs, base + Math.floor(Math.random() * base / 4));
        // Never truncate Retry-After to fit our budget or race a parallel call.
        if (this.waited + delay > MAX_WAIT_MS || Date.now() + delay >= deadline) throw failure;
        if (next) this.model = next;
        this.extra++;
        this.waited += delay;
        console.warn(`[compress] retry segment ${segment} cause=${failure.code} wait_ms=${delay} next=${this.model === this.backup ? "fallback" : "primary"}`);
        await new Promise(resolve => setTimeout(resolve, delay));
        if (Date.now() >= deadline) throw failure;
      }
    }
  }
}
