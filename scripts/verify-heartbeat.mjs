// Run the actual handler, assembler, compression loop and D1 cache helpers with
// synthetic history. All upstream and storage side effects stay in this process.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const doubles = {
  "../auth/apiKey": 'export const authenticate = () => ({ok:true, profile:{namespace:"test", scopes:["chat:proxy"]}});',
  "../db/conversations": 'export const getOrCreateConversation = () => ({id:"test"});',
  "../db/messages": `
    export const saveUserMessages = () => ["u"], saveAssistantMessage = () => "a";
    export const isNewUserRequest = () => true, findUserMessageForContinuation = () => null;`,
  "../db/usageLogs": "export const saveUsageLog = async () => {};",
  "../db/summaries": "export const getLatestSummary = () => null;",
  "../db/memories": "export const listMemories = () => [];",
  "../queue/producer": "export const enqueueMemoryMaintenanceIfNeeded = () => {}, enqueueRetentionIfNeeded = () => {};",
  "../memory/inject": `
    export const selectMemoriesForInjection = () => ({memories:[], commitMemoryIds:[]});
    export const fetchSweepyReminders = () => [];`,
  "../proxy/anthropicAdapter": "export const callAnthropicNative = (env, body) => env.claude(body);",
  "../proxy/openaiAdapter": "export const callOpenAICompat = (env, body, signal) => env.compress(body, signal);",
};
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/api/chatCompletions.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
  plugins: [{
    name: "synthetic-io",
    setup(builder) {
      builder.onResolve({filter: /^\.\.\//}, ({path, importer}) => {
        if (path in doubles && /\/(chatCompletions|compress|stablePack)\.ts$/.test(importer)) {
          return {path, namespace: "double", pluginData: dirname(importer)};
        }
      });
      builder.onLoad({filter: /.*/, namespace: "double"}, ({path, pluginData}) => ({
        contents: doubles[path] + '\nexport * from ' + JSON.stringify(resolve(pluginData, path + ".ts")),
        resolveDir: pluginData,
      }));
    },
  }],
});
globalThis.fetch = () => { throw new Error("Unexpected network request"); };
const {handleChatCompletions} = await import("data:text/javascript;base64," +
  Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const key = "heartbeat:client_body";
const records = new Map();
const calls = [];
let compressions = 0;
let failAt = 0;
let claudeStatus = 200;
const env = {
  CHAT_MODEL: "anthropic/claude-opus-5-5", ANTHROPIC_CACHE_TTL: "1h",
  HISTORY_COMPRESS_MODEL: "qwen/test", ENABLE_HISTORY_COMPRESSION: "true",
  HISTORY_COMPRESS_THRESHOLD: "30", HISTORY_KEEP_RECENT: "5",
  DB: {
    prepare(sql) {
      return {bind: (...args) => ({
        first: () => records.get(args[1]) ?? null,
        run() {
          if (/INSERT INTO cache_entries/.test(sql)) {
            records.set(args[2], {value_json:args[3], value_text:args[4], expires_at:args[8]});
          } else if (/DELETE FROM cache_entries/.test(sql)) records.delete(args[1]);
          else throw new Error("Unexpected write");
          return {meta:{changes:1}};
        },
      })};
    },
  },
  compress() {
    if (++compressions === failAt) return new Response(null, {status:402});
    return Response.json({choices:[{message:{content:"summary-" + compressions}}]});
  },
  claude(body) {
    calls.push(body);
    return Response.json({content:[{type:"text", text:"ok"}], stop_reason:"end_turn"}, {status:claudeStatus});
  },
};

async function send(messages = []) {
  const pending = [];
  const request = new Request("https://test.invalid/v1/chat/completions", {
    method:"POST", headers:messages.length ? {} : {"x-heartbeat":"true"},
    body:JSON.stringify({model:"companion", messages}),
  });
  const result = await handleChatCompletions(request, env, {waitUntil:p => pending.push(p)});
  await Promise.all(pending);
  return result;
}
async function expectSkip(reason) {
  const before = [calls.length, compressions];
  const response = await send();
  assert.equal(response.headers.get("x-heartbeat-skipped"), reason);
  assert.equal((await response.json()).usage.total_tokens, 0);
  assert.deepEqual([calls.length, compressions], before);
}
function history(n) {
  return Array.from({length:n}, (_,i) => ({role:i%2 ? "assistant" : "user", content:"message-" + i}));
}

await expectSkip("no_safe_snapshot");
records.set(key, {value_json:JSON.stringify({body:{messages:history(35)}})});
await expectSkip("no_safe_snapshot");
failAt = 1;
assert.equal((await send(history(35))).status, 422);
assert.equal(records.has(key), false);
assert.equal(calls.length, 0);

compressions = 0;
failAt = 33;
const long = history(1592);
const failed = await send(long);
assert.equal(failed.status, 422);
assert.equal((await failed.json()).error.type, "history_compression_failed");
assert.equal(calls.length, 0);
assert.equal(records.size, 32);
await expectSkip("no_safe_snapshot");

assert.equal((await send(long)).status, 200);
assert.equal(compressions, 64); // 63 segments and one failed attempt, no repeated work.
const snapshot = JSON.parse(records.get(key).value_json);
assert.equal(snapshot.body.messages.length, 17);
assert.equal(snapshot.summary, "summary-64");
assert.equal((await send()).status, 200);
assert.equal(calls.length, 2);
assert.equal(compressions, 64);
assert.match(JSON.stringify(calls[1]), /summary-64/);
assert.equal(calls[1].max_tokens, 1);
assert.equal(calls[1].stream, false);

await expectChanged({ANTHROPIC_CACHE_ENABLED:"false"}, "route_or_cache_changed");
await expectChanged({CHAT_MODEL:"other"}, "route_or_cache_changed");
await expectChanged({ANTHROPIC_CACHE_TTL:"5m"}, "oversized_or_changed_prefix");
async function expectChanged(overrides, reason) {
  const original = {...env};
  Object.assign(env, overrides);
  await expectSkip(reason);
  for (const k of Object.keys(overrides)) env[k] = original[k];
}

const tools = [...history(31),
  {role:"assistant", content:null, tool_calls:[{type:"function", id:"id", function:{name:"test", arguments:"{}"}}]},
  {role:"tool", tool_call_id:"id", content:"result"}];
assert.equal((await send(tools)).status, 200);
assert.equal((await send()).status, 200);
assert.match(JSON.stringify(calls.at(-1)), /tool_result/);
assert.match(JSON.stringify(calls.at(-1)), /summary-/);

// JS string length passes the old check, but UTF-8 exceeds 128 KiB.
assert.equal((await send([{role:"user", content:"长".repeat(45000)}])).status, 200);
assert.equal(records.has(key), false);
await expectSkip("no_safe_snapshot");
claudeStatus = 429;
assert.equal((await send(history(3))).status, 429);
await expectSkip("no_safe_snapshot");
console.log("PASS heartbeat and compression cost guards");

// Reproduce a failing second segment against the real handler. No timers or
// network access: intercept backoff, not the production choice of route.
const primary = "qwen/test", fallback = "deepseek/test";
const attempts = [], delays = [];
const sleep = globalThis.setTimeout;
const ok = text => Response.json({choices:[{message:{content:text}}]});
const limit = (headers = {}, metadata = {}) => Response.json(
  {error:{code:429, message:"do-not-expose", metadata}}, {status:429, headers});
let queue;
function reset(...steps) {
  records.clear();
  attempts.length = delays.length = calls.length = 0;
  queue = steps;
  env.HISTORY_COMPRESS_FALLBACK_MODEL = fallback;
}
env.compress = (body, signal) => {
  attempts.push({body, signal});
  const response = queue.shift();
  if (!response) throw new Error("unexpected compression call");
  return typeof response === "function" ? response() : response;
};
const models = () => attempts.map(a => a.body.model);
const short = history(35);
claudeStatus = 200;
try {
  globalThis.setTimeout = (fn, ms) => { delays.push(ms); queueMicrotask(fn); return 0; };
  reset(ok("first"), limit(), limit(), ok("<think>hidden</think>second"));
  const twoSegments = history(56);
  assert.equal((await send(twoSegments)).status, 200);
  assert.deepEqual(models(), [primary, primary, primary, fallback]);
  assert.equal(delays.length, 2);
  assert.ok(delays[0] >= 1000 && delays[0] < 1250 && delays[1] >= 2000 && delays[1] < 2500);
  assert.ok(attempts.every(a => a.signal instanceof AbortSignal));
  assert.deepEqual(attempts[1].body.messages, attempts[3].body.messages);
  assert.match(attempts[3].body.messages[0].content, /first/);
  assert.doesNotMatch(attempts[3].body.messages[0].content, /message-0\b|message-51\b/);
  assert.equal(attempts[3].body.enable_thinking, undefined);
  assert.equal(attempts[3].body.reasoning.enabled, false);
  assert.equal(JSON.parse(records.get(key).value_json).summary, "second");
  assert.equal((await send(twoSegments)).status, 200);
  assert.equal(attempts.length, 4); // successful fallback was cached
  assert.equal(calls.length, 2);

  reset(ok("first"), limit(), limit(), limit());
  const failure = await send(twoSegments);
  assert.equal(failure.status, 422);
  const message = (await failure.json()).error.message;
  assert.match(message, /限流.*429/);
  assert.doesNotMatch(message, /余额|do-not-expose/);
  assert.equal(calls.length, 0);
  assert.equal(records.size, 1);
  await expectSkip("no_safe_snapshot");
  queue.push(ok("recovered"));
  assert.equal((await send(twoSegments)).status, 200);
  assert.deepEqual(models(), [primary, primary, primary, fallback, primary]);
  assert.match(attempts.at(-1).body.messages[0].content, /first/);
  assert.equal(calls.length, 1);

  for (const status of [400, 401, 402, 403, 413, 422]) {
    reset(new Response(null, {status}));
    const failed = await send(short);
    assert.equal(failed.status, 422);
    if (status === 402) assert.match((await failed.json()).error.message, /额度.*402/);
    assert.deepEqual(models(), [primary]);
    assert.equal(delays.length + calls.length, 0);
  }
  for (const headers of [{"Retry-After":"60"}, {"X-Should-Retry":"false"},
    {"Retry-After":new Date(Date.now() + 90000).toUTCString()}]) {
    reset(limit(headers));
    assert.equal((await send(short)).status, 422);
    assert.equal(delays.length, 0);
    assert.deepEqual(models(), [primary]);
  }
  reset(limit({"Retry-After":"4"}), ok("retried"));
  assert.equal((await send(short)).status, 200);
  assert.deepEqual(models(), [primary, primary]);
  assert.deepEqual(delays, [4000]);

  reset(limit({}, {limit_source:"openrouter_guardrail_rate_limit"}), limit(), limit());
  assert.match((await (await send(short)).json()).error.message, /账户限流/);
  assert.deepEqual(models(), [primary, primary, primary]);
  reset(limit({"Retry-After":"6"}), limit({"Retry-After":"3"}));
  assert.equal((await send(short)).status, 422);
  assert.deepEqual(delays, [6000]); // no premature request when the remaining budget is too small
  reset(Response.json({error:{code:402, message:"private"}}));
  assert.equal((await send(short)).status, 422);
  assert.deepEqual(models(), [primary]);
  const timeout = AbortSignal.timeout;
  try {
    let index = 0;
    AbortSignal.timeout = ms => ++index === 1 ? AbortSignal.abort() : timeout(ms);
    reset(() => Promise.reject(new DOMException("aborted", "AbortError")), ok("on time"));
    assert.equal((await send(short)).status, 200);
    assert.deepEqual(models(), [primary, fallback]);
    assert.ok(attempts[0].signal.aborted && !attempts[1].signal.aborted);
  } finally {
    AbortSignal.timeout = timeout;
  }
  for (const bad of [ok(" "), ok("<think>unfinished"), new Response("bad JSON")]) {
    reset(bad, ok("backup"));
    assert.equal((await send(short)).status, 200);
    assert.deepEqual(models(), [primary, fallback]);
  }
  reset(new Response(null,{status:503}), () => Promise.reject(new Error("network")), ok("backup"), limit());
  assert.equal((await send(twoSegments)).status, 422);
  assert.deepEqual(models(), [primary, primary, fallback, fallback]); // two extra calls for the entire cascade
  assert.equal(calls.length, 0);
  reset(limit(), limit(), ok("retried"));
  env.HISTORY_COMPRESS_FALLBACK_MODEL = "";
  assert.equal((await send(short)).status, 200);
  assert.deepEqual(models(), [primary, primary, primary]);
} finally {
  globalThis.setTimeout = sleep;
}
console.log("PASS compression backoff, per-request budgets, backup, cache and fail-closed recovery");
