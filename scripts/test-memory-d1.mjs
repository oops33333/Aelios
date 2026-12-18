import { Miniflare, Response } from "miniflare";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
const result=await build({
  stdin:{contents:`
    import { recoverPendingMemories } from "./src/memory/recovery";
    export default {
      async fetch(request,env) {
        const state=await recoverPendingMemories(env,"default",true);
        return Response.json({state});
      }
    };`,resolveDir:process.cwd()},
  bundle:true,write:false,format:"esm",platform:"browser",target:"es2022"
});
const config = readFileSync("wrangler.toml", "utf8");
const summaryModel = config.match(/^SUMMARY_MODEL\s*=\s*"([^"]+)"/m)?.[1];
assert.equal(summaryModel, "qwen/qwen3.7-flash");
const writes=[];
let model=0;
const mf=new Miniflare({
  modules:true,script:result.outputFiles[0].text,compatibilityDate:"2026-04-01",
  d1Databases:["DB"],
  bindings:{SWEEPY_URL:"https://memory.invalid",SWEEPY_AUTH:"fixture:mock",SUMMARY_MODEL:summaryModel,
    OPENROUTER_BASE_URL:"https://model.invalid/api",OPENROUTER_API_KEY:"local-fixture",DAILY_DIGEST_TIME_ZONE:"Asia/Shanghai"},
  outboundService:async req=>{
    const url=new URL(req.url);
    if (url.origin==="https://model.invalid") {
      model++;
      assert.equal(url.pathname, "/api/v1/chat/completions");
      const body = await req.json();
      assert.equal(body.model, summaryModel);
      assert.equal(body.enable_thinking, false);
      assert.equal(body.reasoning.enabled, false);
      assert.equal(body.response_format.type, "json_object");
      const prompt=body.messages[1].content;
      assert.match(prompt,/2025-06-02/);
      assert.match(prompt,/daily fixture/);
      return Response.json({choices:[{message:{content:JSON.stringify({summary:"ok",memories_to_add:[{content:"sample entry",source_message_ids:["a"]}]})}}]});
    }
    assert.equal(url.origin,"https://memory.invalid");
    if(req.method==="POST") {
      const entry={...await req.json(),id:"am-1"};
      writes.push(entry);
      return Response.json({ok:true,memory:entry});
    }
    return Response.json([]);
  }
});
try {
  const db=await mf.getD1Database("DB");
  for(const sql of readFileSync("migrations/0001_init.sql","utf8").replace(/--.*$/gm,"").split(";")) {
    if(sql.trim()) await db.prepare(sql).run();
  }
  await db.prepare("INSERT INTO messages(id,conversation_id,namespace,role,content,created_at) VALUES ('a','test','default','user','daily fixture','2025-06-01T20:00:00.000Z')").run();
  for(let n=0;n<3;n++) {
    const res=await mf.dispatchFetch("https://worker.invalid/run");
    assert.equal(res.status,200,(await res.text()).slice(0,300));
  }
  assert.equal(model,1);
  assert.equal(writes.length,1);
  assert.equal(writes[0].content,"sample entry");
  const cursor=await db.prepare("SELECT value FROM processing_cursors WHERE name='daily_digest:default:2025-06-02'").first();
  assert.equal(cursor.value,"done:2025-06-01T20:00:00.000Z|a");
  console.log("PASS Qwen request and Worker D1 recovery: timezone rollover, one confirmed write, two replays");
} finally { await mf.dispose(); }
