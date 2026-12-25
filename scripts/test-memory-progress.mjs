// node scripts/test-memory-progress.mjs (Node 22.13+). No real model or service.
import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const bundle = await build({
  stdin:{contents:`
    export { runMemoryMaintenance } from "./src/memory/maintenance";
    export { runDailyMemoryDigest } from "./src/memory/dailyDigest";
    export { searchMemories } from "./src/memory/search";
    export { searchMcpMemories } from "./src/memory/mcpStore";
    export { formatMemoryPromptLine } from "./src/utils/memoryPrompt";
  `, resolveDir:process.cwd()},
  bundle:true, format:"esm", platform:"browser", target:"es2022", write:false
});
const code = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const db = new DatabaseSync(":memory:");
db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
const rows = [];
let answer, rejectEdit=false, calls=0, creates=0, edits=0, searches=0, lists=0, prompt, beforeGet;
const env = {
  DB:{prepare(sql) {
    const stmt = db.prepare(sql);
    return {bind:(...args) => ({
      first:async () => stmt.get(...args) ?? null,
      all:async () => ({results:stmt.all(...args)}),
      run:async () => ({meta:stmt.run(...args)})
    })};
  }},
  SWEEPY_URL:"https://memory.invalid", SWEEPY_AUTH:"mock:only",
  SUMMARY_MODEL:"@cf/mock", DAILY_DIGEST_TIME_ZONE:"Asia/Shanghai",
  DAILY_DIGEST_MEMORY_CONTEXT_LIMIT:"2",
  AI:{async run(_,request) {
    calls++;
    prompt=request.messages[1].content;
    return {response:JSON.stringify(answer)};
  }}
};
const row = (id,content,patch={}) => ({
  id,content,type:"note",namespace:"default",status:"active",pinned:0,tags:[],source_message_ids:[],...patch
});
const realFetch=globalThis.fetch;
globalThis.fetch=async (url,init)=>{
  const u=new URL(url);
  assert.equal(u.origin,"https://memory.invalid");
  if (u.pathname==="/api/memories/search") {
    searches++;
    return Response.json(rows.filter(r=>r.search!==false).slice(0,Number(u.searchParams.get("limit"))));
  }
  if (init.method==="POST") {
    const record=row("am-"+(++creates),"",JSON.parse(init.body));
    rows.push(record);
    return Response.json({ok:true,memory:record});
  }
  if (u.pathname==="/api/memories") {
    lists++;
    return Response.json(rows.filter(r=>r.visible!==false).slice(0,Number(u.searchParams.get("limit"))));
  }
  const record=rows.find(r=>r.id===u.pathname.split("/").pop());
  if (!record) return new Response(null,{status:404});
  if (init.method==="PUT") {
    if (rejectEdit) return new Response(null,{status:503});
    edits++;
    Object.assign(record,JSON.parse(init.body),{updated_at:String(edits)});
  } else beforeGet?.(record);
  return Response.json(record);
};
const date=d=>"2025-03-"+String(d).padStart(2,"0");
const insert=db.prepare("INSERT INTO messages(id,conversation_id,namespace,role,content,created_at) VALUES (?,'chat','default',?,?,?)");
const say=(d,id,text,role="user",hr="04")=>insert.run(id,role,text,date(d)+"T"+hr+":00:00.000Z");
const run=async(d,result,options={})=>{
  answer={summary:"小结",...result};
  const start=calls, reads=lists;
  const response=await code.runDailyMemoryDigest(env,"default",{dateLabel:date(d),...options});
  assert.equal(calls,start+1);
  assert.equal(lists,reads+1);
  return response.stats;
};
const goal="本人/学陶艺";
const stage=(id,content,key=goal,extra={})=>({progress_key:key,content,source_message_ids:[id],...extra});
const add=(...records)=>({memories_to_add:records});
const update=(target,...records)=>({memories_to_update:records.map(item=>({...item,target_id:target}))});
const context=()=>JSON.parse(prompt.split("旧长期记忆候选：\n")[1].split("\n\n今日原始聊天：")[0]);
const search=()=>code.searchMemories(env,{namespace:"default",query:"学陶艺"});
const mcp=()=>code.searchMcpMemories(env,{query:"学陶艺"});
try {
  say(1,"m1","我想学陶艺。");
  const first=stage("m1","你想学陶艺。",goal,{tags:["兴趣"]});
  await run(1,add(first));
  assert.equal(creates,1);
  const original=rows[0];
  say(3,"m2","陶艺我打算先读资料，再决定报不报名。");
  const second=stage("m2","你决定先读资料，再考虑是否报名。");
  const result=await run(3,{...add(second),...update(original.id,second),
    important_excerpts:[{quote:"陶艺我打算先读资料，再决定报不报名。"}]});
  assert.equal(result.updatedMemories,1);
  assert.equal(result.addedMemories,0);
  assert.equal(result.savedExcerpts,0);
  assert.equal(context()[0].progress_key,goal);
  assert.equal(searches,1);
  const found=await search();
  assert.equal(found.length,1);
  assert.equal(found[0].id,original.id);
  assert.equal(found[0].content,"起初，你想学陶艺。后来，你决定先读资料，再考虑是否报名。");
  assert.match(code.formatMemoryPromptLine(found[0]),/最近提及于2025年3月3日/);
  assert.deepEqual(found[0].source_message_ids,["m1","m2"]);
  assert.ok(found[0].tags.includes("兴趣"));
  const snapshot=structuredClone(original);
  await run(3,add(second),{force:true});
  assert.equal(edits,1);
  say(4,"m3","我暂时不学陶艺了。");
  await run(4,add(stage("m3","你暂缓了学陶艺的计划。")));
  assert.equal(original.content,"起初，你想学陶艺。后来，你暂缓了学陶艺的计划。");
  assert.deepEqual(original.source_message_ids,["m1","m2","m3"]);
  assert.equal(creates,1);
  rows.unshift({...snapshot,id:"am-stale"});
  for (const list of [await search(),await mcp()]) {
    assert.equal(list.length,1);
    assert.equal(list[0].content,original.content);
  }
  rows.shift();
  await run(3,update(original.id,second),{force:true});
  assert.equal(edits,2);
  console.log("PASS cross-day stages, single write, exact recall, replay, dated evidence, one model call per page");

  say(5,"m4","朋友也想学陶艺。");
  say(5,"m5","我打算去看陶艺展。","user","06");
  await run(5,add(stage("m4","朋友想学陶艺。","朋友/学陶艺"),stage("m5","你打算看陶艺展。","本人/看陶艺展")));
  assert.equal((await search()).length,3);
  assert.equal(edits,2);
  say(6,"m6","你可以直接报名。","assistant");
  say(6,"m7","我还没决定。");
  await run(6,update(original.id,stage("m6","你已经报名了。"),stage("m7","你想学摄影。","本人/学摄影")));
  assert.equal(edits,2);
  assert.equal(creates,3);
  console.log("PASS separate people and goals, assistant-only evidence and inconsistent target rejected");

  rows.unshift(row("am-pin","固定偏好",{pinned:1}),row("am-noise","无关内容"));
  const legacy=row("am-plan","你想学编织。",{tags:["手工"],source_message_ids:["old"]});
  rows.push(legacy);
  say(7,"m8","我买了编织教程。");
  const knitting=stage("m8","你已经买了编织教程。","本人/学编织");
  await run(7,update(legacy.id,knitting));
  assert.deepEqual(context().map(r=>r.id),["am-pin","am-plan"]);
  assert.deepEqual(legacy.source_message_ids,["old","m8"]);
  assert.equal(legacy.content,"起初，你想学编织。后来，你已经买了编织教程。");
  assert.equal(edits,3);
  original.visible=false;
  say(8,"m9","我开始学陶艺了。");
  const resumed=stage("m9","你已经开始学陶艺。");
  await run(8,add(resumed));
  assert.equal(edits,4);
  assert.equal(creates,3);
  assert.equal(original.content,"起初，你想学陶艺。后来，你已经开始学陶艺。");
  original.visible=true;
  console.log("PASS pinned context budget, adopting legacy plan, exact-key fallback outside candidate list");

  say(9,"m10","我想练习篆刻。");
  say(9,"m11","篆刻我决定先借工具。","user","05");
  await run(9,add(stage("m11","你决定先借工具。","本人/练习篆刻"),stage("m10","你想练习篆刻。","本人/练习篆刻")));
  assert.equal(rows.at(-1).content,"起初，你想练习篆刻。后来，你决定先借工具。");
  assert.equal(creates,4);
  console.log("PASS same-page stages ordered by the original user messages");

  say(10,"m12","我决定继续学陶艺。");
  const next=stage("m12","你决定继续学陶艺。");
  beforeGet=r=>{r.content="手动改过的计划";};
  await run(10,add(next));
  beforeGet=undefined;
  assert.equal(original.content,"手动改过的计划");
  original.pinned=1;
  await run(10,add(next),{force:true});
  await run(10,update(original.id,next),{force:true,recoverUntil:date(11)+"T00:00:00.000Z"});
  assert.equal(edits,4);
  assert.equal(creates,4);
  console.log("PASS concurrent changes, pinned rows and historical recovery stay untouched");

  rows.length=0;
  rows.push(row("am-only","你计划学陶艺。",{tags:["progress:"+goal],source_message_ids:["old"]}));
  say(11,"m13","我已经报了陶艺课。");
  const confirmed={memories_to_update:[{
    target_id:"am-only",content:"你已经报了陶艺课。",source_message_ids:["m13"]
  }]};
  rejectEdit=true;
  await assert.rejects(run(11,confirmed),/503/);
  assert.equal(db.prepare("SELECT value FROM processing_cursors WHERE name=?").get("daily_digest:default:"+date(11)),undefined);
  rejectEdit=false;
  await run(11,confirmed);
  assert.equal(rows[0].content,"起初，你计划学陶艺。后来，你已经报了陶艺课。");
  assert.deepEqual(rows[0].source_message_ids,["old","m13"]);
  say(12,"m14","临时有事，先暂停陶艺课。");
  const pause=stage("m14","你暂停了陶艺课。");
  await run(12,add(pause),{recoverUntil:date(13)+"T00:00:00.000Z"});
  assert.equal(edits,5);
  assert.equal(creates,4);
  assert.equal(rows.length,1);
  console.log("PASS failed PUT retries on same row, inherited key, no historical duplicate");
  rows.push(row("am-mirror","镜像",{namespace:"sweepy-mirror",tags:["progress:"+goal]}));
  assert.equal((await mcp()).length,2);
  await run(12,update("am-mirror",pause),{force:true});
  assert.equal(rows[1].content,"镜像");
  assert.equal(edits,5);
  console.log("PASS mirrored goals stay isolated");

  rows.pop();
  rows[0].raw_similarity=0.9;
  say(13,"m15","请记住我决定暂停陶艺课。");
  say(13,"reply","好的。","assistant","06");
  answer={action:"merge",target_id:"am-only",content:"你决定暂停陶艺课。"};
  const start=calls;
  await code.runMemoryMaintenance({...env,ENABLE_INCREMENTAL_MEMORY:"true"},{
    type:"memory_maintenance",source:"chatbox",idempotencyKey:"progress-13",namespace:"default",
    fromMessageId:"m15",toMessageId:"reply"
  });
  assert.equal(calls,start+1);
  assert.equal(edits,6);
  assert.equal(rows[0].content,"起初，你计划学陶艺。后来，你决定暂停陶艺课。");
  await run(13,add(stage("m15","你决定暂停陶艺课。")));
  assert.equal(edits,6);
  assert.equal(creates,4);
  assert.deepEqual(rows[0].source_message_ids,["old","m13","m15"]);
  console.log("PASS explicit-request merge and daily digest share progress without duplicate writes");
} finally {
  globalThis.fetch=realFetch;
  db.close();
}
