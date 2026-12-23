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
  "../proxy/openaiAdapter": "export const callOpenAICompat = (env, body) => env.compress(body);",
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
