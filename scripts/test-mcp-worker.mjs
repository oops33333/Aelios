// Run with Node >=22 after npm ci. All requests stay inside Miniflare.
import { strict as assert } from "node:assert";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

const result = await build({
  stdin: {contents: `
    import { handleAeliosMemoryMcp } from "./src/api/aeliosMemoryMcp";
    export default { fetch(req, env) { return handleAeliosMemoryMcp(req, env); } };
  `, resolveDir:process.cwd()},
  bundle:true, write:false, format:"esm", platform:"browser", target:"es2022"
});
const storage = new Map();
let requests = 0;
const worker = new Miniflare({
  modules:true,
  script:result.outputFiles[0].text,
  compatibilityDate:"2026-04-01",
  bindings:{MEMORY_MCP_API_KEY:"local-client", SWEEPY_URL:"https://memory.invalid", SWEEPY_AUTH:"fake:backend"},
  outboundService:async req=>{
    requests++;
    const url=new URL(req.url);
    assert.equal(url.origin,"https://memory.invalid");
    assert.equal(req.headers.get("authorization"),"Basic "+btoa("fake:backend"));
    if (url.searchParams.get("q")==="redirect") {
      return Response.redirect("https://redirect.invalid/",302);
    }
    if (url.pathname==="/api/memories/search") return Response.json([...storage.values()]);
    if (url.pathname==="/api/memories" && req.method==="POST") {
      const memory = {id:"am-1",type:"note",pinned:0,...await req.json()};
      storage.set(memory.id,memory);
      return Response.json({ok:true,memory});
    }
    const record=storage.get(url.pathname.split("/").pop());
    if (!record) return new Response(null,{status:404});
    if (req.method==="PUT") Object.assign(record,await req.json());
    return Response.json(record);
  }
});
async function rpc(method,params={},auth=true) {
  const res=await worker.dispatchFetch("https://worker.invalid/aelios-memory/mcp",{
    method:"POST",headers:{
      "content-type":"application/json",accept:"application/json, text/event-stream",
      ...(auth?{authorization:"Bearer local-client"}:{})
    },
    body:JSON.stringify({id:1,jsonrpc:"2.0",method,params})
  });
  if (!auth) return res.status;
  assert.equal(res.status,200);
  return (await res.json()).result;
}
const call=async(name,args)=>JSON.parse((await rpc("tools/call",{name,arguments:args})).content[0].text);
try {
  assert.equal(await rpc("tools/list",{},false),401);
  assert.ok((await rpc("initialize",{protocolVersion:"2025-06-18"})).capabilities.tools);
  assert.equal((await rpc("tools/list")).tools.length,3);
  const found=await call("memory_search",{query:"example"});
  if (process.env.EXPECT_OLD_FAILURE) {
    assert.equal(found.error,"BACKEND_UNAVAILABLE");
    assert.equal(requests,0);
    console.log("PASS reproduced pre-fix BACKEND_UNAVAILABLE with zero outbound calls");
  } else {
    assert.deepEqual(found,{data:[]});
    assert.equal((await call("memory_create",{content:"test entry"})).data.id,"am-1");
    assert.equal((await call("memory_update",{id:"am-1",patch:{content:"edited"}})).data.content,"edited");
    assert.equal((await call("memory_search",{query:"edited"})).data[0].content,"edited");
    storage.set("sweepy-1",{...storage.get("am-1"),id:"sweepy-1",namespace:"sweepy-mirror"});
    assert.equal((await call("memory_update",{id:"sweepy-1",patch:{pinned:true}})).error,"READ_ONLY");
    const n=requests;
    assert.equal((await call("memory_search",{query:"redirect"})).error,"BACKEND_HTTP");
    assert.equal(requests,n+1);
    console.log("PASS Worker MCP auth, handshake, list, search, create, edit, mirror and redirect refusal");
  }
} finally {
  await worker.dispose();
}
