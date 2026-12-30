import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { input, key, model, animation, finalText, syntheticAnthropic } from "./external-model-fixture.mjs";

const project=fileURLToPath(new URL("./external-project/",import.meta.url));
const bundle=fileURLToPath(new URL("./.bundle/external-standard/",import.meta.url));
const pkg="@cintelisai/motion-agent";
const settings={key,model,animation,finalText};
async function start(dir) {
  const wasm=(await readdir(bundle)).find(name=>name.endsWith(".wasm"));
  assert(wasm);
  return new Miniflare({...convertV4MiniflareOptions({workers:[
    {name:"external-standard",modulesRoot:bundle,modules:[
      {type:"ESModule",path:join(bundle,"external-standard-worker.js")},
      {type:"CompiledWasm",path:join(bundle,wasm)}],
      compatibilityDate:"2026-11-30",compatibilityFlags:["nodejs_compat"],
      durableObjects:{STANDARD_TREES:{className:"StandardTree",useSQLite:true}},
      bindings:{STANDARD_STORAGE_KEY:"ab".repeat(32)},outboundService:"provider-fixture"},
    {name:"provider-fixture",modules:true,script:`
      const syntheticAnthropic=${syntheticAnthropic.toString()};
      const settings=${JSON.stringify(settings)}, observations=[];
      export default { async fetch(req) {
        if(req.url==="http://fixture/observed") return Response.json(observations);
        return syntheticAnthropic(req,settings,observations);
      }};
    `}
  ]}),resourcePersistencePath:dir});
}
const projection=messages=>messages.map(({role,content,name,tool_calls,tool_call_id,tool_status,status,depth})=>
  ({role,content,name,tool_calls:tool_calls&&JSON.parse(tool_calls),tool_call_id,tool_status,status,depth}));

test("the unchanged public npm motion agent executes on Node and workerd with equivalent synthetic provider and SVG bytes",async()=>{
  const lock=JSON.parse(await readFile(join(project,"package-lock.json"),"utf8"));
  assert.equal(lock.packages["node_modules/"+pkg].version,"0.2.0");
  assert.equal(lock.packages["node_modules/"+pkg].integrity,"sha512-6Yb8MunleyJreq9khcWb0eS0+SVXwKsqHDwfTfocw2Bk1+SX/OtdlcwylOU2hcWttzqUDSSl7ZUgx9Z+aT7l2w==");
  const actualSource=join(project,"node_modules",pkg);
  const sourceHashes={
    "package.json":"f395d8c80bdfcd28ad94e9041cee8f9856fb1ffd0b3a00ac37683d9867684379",
    "dist/index.js":"577cccbe37817d62a74b66b2ea064df6b21ccf6bb32746d1c10841b77b6a417d",
    "dist/agents/motion_designer.js":"3604b716b49228c219bcf6000f6474385abd1379851672e745db4f8718815a22",
    "dist/prompts/motion_designer.js":"d2505845020114c74f16cfa1bea2233c9f5e4f59de3aeced4e60e2410ccd974c",
    "dist/models/designer_model.js":"6b9c8e2b4bf8deb8d5a74b367807dbcdab53aef59068f950805568fd362d0a5e",
    "dist/tools/motion_reference.js":"5c9679ab4bce43132dfb0bbd5f0906598c4dc9521f868b010af50f4b762735cf",
    "dist/tools/create_animation.js":"febbd6bd8c174f7bfa2dd64df54cae6aa996f6dbb5b6c20dc995926b5af3dde8",
    "dist/engine/index.js":"a6760d58958d36636fb9f426f763a5be7a01893647f7c24ef23049e2f7a95a40",
    "dist/engine/motion.js":"34bd754b49d954e5ff3c87ceb953d2eb6633d12e1c841aadd8bc606846dc83d1"
  };
  for (const [file,digest] of Object.entries(sourceHashes))
    assert.equal(createHash("sha256").update(await readFile(join(actualSource,file))).digest("hex"),digest,file);
  const native=JSON.parse(execFileSync(process.execPath,["--conditions=import",fileURLToPath(new URL("./external-node.mjs",import.meta.url))],
    {cwd:project,encoding:"utf8",timeout:10000}));
  assert.equal(native.packageId,pkg);
  assert.equal(native.status.state,"idle");
  assert.equal(native.messages.at(-1).content,finalText);
  assert.equal(native.attachments.length,1);
  assert.deepEqual(native.observations.map(o=>[o.model,o.stream,o.tools]),Array.from({length:3},()=>[model,false,["motion_reference","create_animation"]]));
  const dir=await mkdtemp(join(tmpdir(),"ohagent-external-package-"));
  let mf;
  try {
    mf=await start(dir);
    async function post(path,value) {
      const r=await mf.dispatchFetch("http://runtime"+path,{method:"POST",body:JSON.stringify(value)});
      return {status:r.status,body:await r.json()};
    }
    const identity={tenant:"tenant-1",tree:"external-motion",package:pkg,agent:"motion_designer"};
    const made=await post("/threads/create",identity);
    assert.equal(made.status,201,JSON.stringify(made));
    const id={tenant:identity.tenant,tree:identity.tree,thread:made.body.thread};
    assert.equal(made.body.version,"0.2.0");
    assert.equal((await post("/threads/message",{...id,content:input})).status,202);
    let status;
    for(let i=0;i<200;i++){
      const got=await post("/threads/status",id);assert.equal(got.status,200);status=got.body;
      if(status.status.state==="idle"&&status.messages.at(-1)?.content===finalText) break;
      if(status.status.state==="failed") break;
      await sleep(20);
    }
    const observed=await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json();
    assert.equal(status.messages.at(-1)?.content,finalText,JSON.stringify({status,observed}));
    assert.equal(status.status.state,"idle");
    assert.equal(status.status.reason,native.status.reason);
    assert(!JSON.stringify(status.messages).includes(key));
    assert.deepEqual(projection(status.messages),projection(native.messages));
    assert.deepEqual(observed.map(o=>[o.model,o.stream,o.tools]),Array.from({length:3},()=>[model,true,["motion_reference","create_animation"]]));
    assert.deepEqual(observed.map(({messages,system})=>({messages,system})),native.observations.map(({messages,system})=>({messages,system})));
    const [attachment]=status.messages.flatMap(m=>m.attachments??[]);
    assert(attachment);
    const report=JSON.parse(status.messages.find(m=>m.name==="create_animation").content);
    assert.equal(report.check.errors,0);assert.equal(report.check.warnings,0);
    assert.equal(report.check.duration_ms,1000);
    assert.equal(attachment.mimeType,"image/svg+xml");
    assert(attachment.name.endsWith(report.file));
    const path="/standard/threads/"+id.thread+"/fs"+attachment.path.split("/").map(encodeURIComponent).join("/");
    const headers={"x-fixture-tree":id.tree,authorization:"Bearer fixture-owner"};
    assert.equal((await mf.dispatchFetch("http://runtime"+path,{headers:{...headers,authorization:"Bearer fixture-visitor"}})).status,403);
    async function readSvg(){
      const r=await mf.dispatchFetch("http://runtime"+path,{headers});
      assert.equal(r.status,200);
      assert.equal(r.headers.get("content-type"),"image/svg+xml");
      assert.equal(r.headers.get("content-disposition"),"attachment");
      const bytes=Buffer.from(await r.arrayBuffer());
      assert.equal(bytes.toString("base64"),native.attachments[0].bytes);
      assert.equal(bytes.length,report.check.bytes);
      assert.equal(report.file,createHash("sha256").update(bytes).digest("hex").slice(0,8)+"-dot.svg");
      assert.match(bytes.toString(),/<svg[\s>]/);
      assert.match(bytes.toString(),/<animateTransform[\s>]/);
      assert.doesNotMatch(bytes.toString(),/<script[\s>]/i);
    }
    await readSvg();
    await mf.dispose();mf=await start(dir);
    const reopened=await post("/threads/status",id);
    assert.deepEqual(reopened.body.messages,status.messages);
    await readSvg();
    assert.deepEqual(await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json(),[]);
  } finally {await mf?.dispose(); await rm(dir,{recursive:true,force:true});}
});
