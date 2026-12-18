// Run on Node 22.13+ with node scripts/test-memory-recovery.mjs.
// Local SQLite, synthetic model replies and a fake VPS. No network access.
import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const result = await build({
  stdin: {contents: `
    export { runDailyMemoryDigest } from "./src/memory/dailyDigest";
    export { recoverPendingMemories } from "./src/memory/recovery";
    export { runMemoryMaintenance } from "./src/memory/maintenance";
    export { createMemory, updateMemory } from "./src/db/memories";
    export { explicitRequest, memoryText, writeOnce } from "./src/memory/writePolicy";
    export { handleAeliosMemoryMcp } from "./src/api/aeliosMemoryMcp";
  `, resolveDir: process.cwd()},
  bundle: true, write: false, format:"esm", platform:"browser", target:"es2022"
});
const code = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
const db = new DatabaseSync(":memory:");
db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
const env = {
  DB: {prepare(sql) {
    const stmt = db.prepare(sql);
    return {bind(...args) {
      return {
        first: async () => stmt.get(...args) ?? null,
        all: async () => ({results:stmt.all(...args)}),
        run: async () => ({meta:stmt.run(...args)})
      };
    }};
  }},
  SWEEPY_AUTH:"mock:only", SWEEPY_URL:"https://mock.invalid", MEMORY_MCP_API_KEY:"mock",
  ENABLE_INCREMENTAL_MEMORY:"true", DAILY_DIGEST_TIME_ZONE:"Asia/Shanghai",
  SUMMARY_MODEL:"@cf/mock", DAILY_DIGEST_MAX_MESSAGES:"2",
  AI:{async run(_model, request) {
    calls++;
    return {response:JSON.stringify(answer(request.messages[1].content))};
  }}
};
const putMessage = db.prepare(`INSERT INTO messages(id,conversation_id,namespace,role,content,created_at)
  VALUES (?,'chat','default','user',?,?)`);
const cursor = name => db.prepare("SELECT value FROM processing_cursors WHERE name=?").get(name)?.value;
const old = "2025-02-01";
const stamp = old + "T10:00:00.000Z";
const dayKey = "daily_digest:default:" + old;
let calls = 0;
let answer = () => ({summary:"daily",memories_to_add:[
  {content:"first",source_message_ids:["a"]}, {content:"second",source_message_ids:["b"]},
  {content:"already here",source_message_ids:["a"]}
],important_excerpts:[{quote:"quoted phrase"},{quote:"not in the transcript"}],
memories_to_delete:[{target_id:"am-old"}],memories_to_update:[{target_id:"am-old",content:"replace"}]});
const row = (id, content) => ({id, namespace:"default", content, type:"note", pinned:0, status:"active", tags:[], source_message_ids:[]});
const saved=[row("am-old","Already here")];
let failGet=false, searchResult=[], failOn = "second", listFail=false, invalid=false, denyUpdate=false, updates=0;
const realFetch=globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  assert.equal(u.origin,"https://mock.invalid");
  assert.equal(init.redirect,"manual");
  assert.equal(init.headers.authorization,"Basic " + btoa("mock:only"));
  if (u.pathname === "/api/memories/search") return Response.json(searchResult);
  if (init.method==="POST") {
    const body=JSON.parse(init.body);
    if (body.content===failOn) return new Response(null,{status:503});
    if (invalid) return Response.json({ok:false,memory:row("am-invalid","bogus")});
    const record={...row("am-"+saved.length,body.content),...body};
    saved.push(record);
    return Response.json({ok:true,memory:record});
  }
  if (u.pathname==="/api/memories") {
    if(listFail) return new Response(null,{status:401});
    // Delayed visibility: a failed retry must consult the D1 receipt too.
    return Response.json(saved.slice(0,1));
  }
  if (init.method==="PUT") {
    updates++;
    if(denyUpdate) return new Response(null,{status:500});
    return Response.json({...saved[0],...JSON.parse(init.body)});
  }
  if (failGet) return new Response(null,{status:503});
  return Response.json(saved[0]);
};

const recover=()=>code.recoverPendingMemories(env,"default");
try {
  putMessage.run("a","quoted phrase",stamp);
  putMessage.run("b","other",stamp);
  putMessage.run("c","tie across pages",stamp);
  assert.equal(await code.recoverPendingMemories(env,"other"),false);
  await assert.rejects(recover(),/503/);
  assert.equal(cursor(dayKey),undefined);
  assert.equal(saved.length,2);
  assert.equal(await recover(),true);
  assert.equal(saved.length,2);
  db.exec("DELETE FROM processing_cursors WHERE name LIKE '%:retry'");
  failOn=null;
  assert.equal(await recover(),true);
  assert.equal(cursor(dayKey),stamp+"|b");
  assert.deepEqual(saved.map(m=>m.content),["Already here","first","second","【2025-02-01 重要原文】\nquoted phrase"]);
  assert.equal(updates,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM summaries").get().n,0);
  console.log("PASS partial failure, receipts, evidence, read-only recovery");
  answer=prompt=>{
    assert.match(prompt,/tie across pages/);
    return {summary:"daily", memories_to_add:[{content:"third",source_message_ids:["c"]}]};
  };
  await recover();
  assert.ok(cursor(dayKey).startsWith("done:"));
  assert.equal(saved.at(-1).content,"third");
  const previous=calls;
  assert.equal(await recover(),false);
  assert.equal(await recover(),false);
  assert.equal(calls,previous);
  console.log("PASS stable page boundaries and no duplicate replay");
  const dateLabel="2025-02-02";
  putMessage.run("d","after recovery",dateLabel+"T04:00:00.000Z");
  const daily = () => code.runDailyMemoryDigest(env,"default",{dateLabel});
  listFail=true;
  await assert.rejects(daily(),/401/);
  listFail=false;
  answer=()=>({});
  await assert.rejects(daily(),/no usable/);
  answer=()=>({summary:"daily",memories_to_add:[{content:"new fact",source_message_ids:["d"]}]});
  const valid = answer;
  answer=()=>({memories_to_add:[{content:"fake",source_message_ids:["invented"]}]});
  await assert.rejects(daily(),/Unverified/);
  answer=valid;
  invalid=true;
  await assert.rejects(daily(),/not confirmed/);
  assert.equal(cursor("daily_digest:default:"+dateLabel),undefined);
  invalid=false;
  assert.equal((await daily()).stats.addedMemories,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM summaries").get().n,1);
  assert.equal((await daily()).ran,false);
  denyUpdate=true;
  await assert.rejects(code.updateMemory(env,{namespace:"default",id:"am-old",patch:{content:"edited"}}),/500/);
  console.log("PASS invalid model, read/write failures, confirmed daily write");
  for(let i=0;i<26;i++) putMessage.run("more-"+i,"sample","2025-02-03T10:00:00.000Z");
  const msg={namespace:"default",fromMessageId:"a",toMessageId:"b",idempotencyKey:"batch",type:"memory_maintenance",source:"chatbox"};
  const savedBeforeBatch=saved.length;
  answer=()=>({});
  await assert.rejects(code.runMemoryMaintenance(env,msg),/summary missing/);
  assert.equal(cursor("memory_extract_cursor:default"),undefined);
  assert.equal(saved.length,savedBeforeBatch);
  console.log("PASS no raw transcript fallback on malformed batch output");
  answer=()=>({summary_patch:"batch summary",memories:[]});
  failOn="batch summary";
  await assert.rejects(code.runMemoryMaintenance(env,msg),/503/);
  assert.equal(cursor("memory_extract_cursor:default"),undefined);
  failOn=null;
  assert.equal((await code.runMemoryMaintenance(env,msg)).processed,true);
  assert.ok(cursor("memory_extract_cursor:default"));
  assert.equal((await code.runMemoryMaintenance(env,msg)).processed,false);
  console.log("PASS failed batch leaves cursor unchanged, then finishes once");
  const req=new Request("https://mock.invalid/aelios-memory/mcp",{
    method:"POST",headers:{authorization:"Bearer mock",accept:"application/json, text/event-stream","content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"memory_search",arguments:{query:"sample"}}})
  });
  const res=await code.handleAeliosMemoryMcp(req,env);
  assert.deepEqual(JSON.parse((await res.json()).result.content[0].text),{data:[]});
  console.log("PASS authenticated MCP search against stub");

  db.exec("DELETE FROM messages;DELETE FROM processing_cursors;");
  putMessage.run("one","请记住我偏爱空白纸张",stamp);
  putMessage.run("two","请不要记住这一段",stamp);
  putMessage.run("three","请记住密码是演示内容",stamp);
  putMessage.run("four","记住我对样例纸张的偏好",stamp);
  db.exec("UPDATE messages SET role='assistant' WHERE id='four'");
  const before=saved.length;
  answer=()=>({});
  await assert.rejects(recover(),/no usable/);
  assert.equal(saved.length,before+1);
  assert.equal(saved.at(-1).content,"请记住我偏爱空白纸张");
  assert.equal(cursor(dayKey),undefined);
  assert.ok(cursor("memory_recovery_v1:default:retry"));
  assert.equal(await recover(),true);
  assert.equal(saved.length,before+1);
  console.log("PASS model outage, explicit requests only, no secrets, no daily cursor advance");

  db.exec("DELETE FROM messages;DELETE FROM processing_cursors;");
  const today=new Date().toISOString().slice(0,10);
  env.DAILY_DIGEST_TIME_ZONE="UTC";
  putMessage.run("p","earlier today",today+"T00:00:00.000Z");
  answer=()=>({summary:"conservative"});
  assert.equal(await recover(),false);
  assert.ok(!cursor("daily_digest:default:"+today).startsWith("done:"));
  putMessage.run("q","late text",today+"T23:59:59.000Z");
  answer=prompt=>{
    assert.match(prompt,/late text/);
    assert.doesNotMatch(prompt,/earlier today/);
    return {summary:"new"};
  };
  const later=await code.runDailyMemoryDigest(env,"default",{dateLabel:today});
  assert.equal(later.stats.processedMessages,1);
  console.log("PASS partial day remains open to later messages");

  assert.ok(!cursor("daily_digest:default:"+today).startsWith("done:"));
  assert.equal(await code.recoverPendingMemories({...env,ENABLE_AUTO_MEMORY:"false"},"default",true),false);
  for(const text of ["我的手帐今天到了","请记住这个 token=mock","不要记住这句话","记住这个 https://example.invalid","你记住了吗？"]) {
    assert.equal(code.explicitRequest(text),false);
  }
  assert.equal(code.explicitRequest("请帮我记住我喜欢素色纸张"),true);
  const multipart=JSON.stringify([{type:"text",text:"请记住我偏爱素色纸张"},
    {type:"image_url",image_url:{url:"data:image/png;base64,fixture"}},
    {type:"tool_result",content:"test tool"}]);
  assert.equal(code.memoryText(multipart),"请记住我偏爱素色纸张");
  assert.equal(code.explicitRequest(code.memoryText(multipart)),true);
  console.log("PASS multipart messages only retain text");
  console.log("PASS explicit request detection and opt-outs");

  db.exec("DELETE FROM messages;DELETE FROM processing_cursors;");
  assert.equal(await recover(),false);
  putMessage.run("late","a missed daily job",stamp);
  searchResult=[row("am-outside-context","late fact")];
  answer=()=>({summary:"late",memories_to_add:[{content:"late fact",source_message_ids:["late"]}]});
  const n=saved.length;
  assert.equal(await recover(),false);
  assert.equal(cursor(dayKey),undefined);
  await code.recoverPendingMemories(env,"default",true);
  assert.ok(cursor(dayKey).startsWith("done:"));
  assert.equal(saved.length,n);
  console.log("PASS hourly retry after migration and duplicate outside digest context");

  db.exec("DELETE FROM processing_cursors;");
  searchResult=[];
  answer=()=>({summary:"edit", memories_to_update:[{target_id:"am-old",content:"edited"}]});
  const edit=()=>code.runDailyMemoryDigest(env,"default",{dateLabel:old});
  failGet=true;
  await assert.rejects(edit(),/lookup failed/);
  assert.equal(cursor(dayKey),undefined);
  failGet=false;
  await assert.rejects(edit(),/update failed/);
  assert.equal(cursor(dayKey),undefined);
  denyUpdate=false;
  assert.equal((await edit()).stats.updatedMemories,1);
  console.log("PASS failed read-before-edit or update preserves the cursor");

  let writes=0;
  const save=async()=>{writes++;return true;};
  const race=await Promise.allSettled([code.writeOnce(env,"default","race",save),code.writeOnce(env,"default","race",save)]);
  assert.equal(writes,1);
  assert.equal(race.filter(r=>r.status==="fulfilled" && r.value).length,1);
  assert.equal(await code.writeOnce(env,"default","race",save),false);
  assert.equal(writes,1);
  console.log("PASS single writer under concurrent delivery");

  db.exec("DELETE FROM messages;DELETE FROM processing_cursors;");
  putMessage.run("personal","请不要记住下面的内容",stamp);
  putMessage.run("sensitive","请记住测试密码",stamp);
  const callsBefore=calls;
  const count=saved.length;
  assert.equal((await edit()).stats.addedMemories,0);
  assert.equal(calls,callsBefore);
  assert.equal(saved.length,count);
  console.log("PASS excluded messages stay out of model prompts and storage");
} finally {
  globalThis.fetch=realFetch;
  db.close();
}
