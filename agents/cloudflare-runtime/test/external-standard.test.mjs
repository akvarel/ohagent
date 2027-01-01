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
import { syntheticRouter } from "./external-router-fixture.mjs";
import { responsesSettings, syntheticResponses } from "./external-responses-fixture.mjs";
import { scenarios, syntheticAnthropic } from "./external-model-fixture.mjs";

const project=fileURLToPath(new URL("./external-project/",import.meta.url));
const bundle=fileURLToPath(new URL("./.bundle/external-standard/",import.meta.url));
async function start(dir, settings) {
  const wasm=(await readdir(bundle)).filter(name=>name.endsWith(".wasm"));
  assert.equal(wasm.length,2,"QuickJS and the published diagram module are statically bundled");
  const diagramWasm=wasm.find(name=>name.endsWith("drawgen_core.wasm"));
  assert(diagramWasm);
  const wasmBytes=await readFile(join(bundle,diagramWasm));
  assert.equal(createHash("sha256").update(wasmBytes).digest("hex"),
    "2fe4e5ef091492b71c6f284cc1192fa5d259da052e85af0757be754fb97cdda3");
  const workerSource=await readFile(join(bundle,"external-standard-worker.js"),"utf8");
  assert(!workerSource.includes(wasmBytes.subarray(0,60).toString("base64")),"Node base64 Wasm loader must stay out of the Worker");
  return new Miniflare({...convertV4MiniflareOptions({workers:[
    {name:"external-standard",modulesRoot:bundle,modules:[
      {type:"ESModule",path:join(bundle,"external-standard-worker.js")},
      ...wasm.map(name=>({type:"CompiledWasm",path:join(bundle,name)}))],
      compatibilityDate:"2026-11-30",compatibilityFlags:["nodejs_compat"],
      durableObjects:{STANDARD_TREES:{className:"StandardTree",useSQLite:true}},
      bindings:{STANDARD_STORAGE_KEY:"ab".repeat(32),...(settings.shortAlarm?{FIXTURE_FAST_ALARM:"yes"}:{})},outboundService:"provider-fixture"},
    {name:"provider-fixture",modules:true,compatibilityDate:"2026-11-30",script:`
      const provider=${(settings.router ? syntheticRouter : settings.tree==="external-responses" ? syntheticResponses : syntheticAnthropic).toString()};
      const settings=${JSON.stringify(settings)}, observations=[];
      export default { async fetch(req) {
        if(req.url==="http://fixture/observed") return Response.json(observations);
        return provider(req,settings,observations);
      }};
    `}
  ]}),unsafeInspectDurableObjects:true,resourcePersistencePath:dir});
}
const projection=messages=>messages.map(({role,content,name,tool_calls,tool_call_id,tool_status,status,depth})=>
  ({role,content,name,tool_calls:tool_calls&&JSON.parse(tool_calls),tool_call_id,tool_status,status,depth}));

for (const [scenario, settings] of Object.entries(scenarios)) test(
  `the unchanged public npm ${scenario} agent executes on Node and workerd with equivalent synthetic provider and SVG bytes`,async()=>{
  const {packageId:pkg,agent,tree,input,key,model,finalText,tools}=settings;
  const lock=JSON.parse(await readFile(join(project,"package-lock.json"),"utf8"));
  assert.equal(lock.packages["node_modules/"+pkg].version,"0.2.0");
  assert.equal(lock.packages["node_modules/"+pkg].integrity, scenario==="motion" ?
    "sha512-6Yb8MunleyJreq9khcWb0eS0+SVXwKsqHDwfTfocw2Bk1+SX/OtdlcwylOU2hcWttzqUDSSl7ZUgx9Z+aT7l2w==" :
    "sha512-1fOjxFm4hXqz2LRVttgVaUf/3PIl9aJs4NYzqeWW+dbrC0x4b1nrxUriXoAmm4Dcxal1y+2MEKDAVbjGHt9S3A==");
  const actualSource=join(project,"node_modules",pkg);
  const sourceHashes=scenario==="motion" ? {
    "package.json":"f395d8c80bdfcd28ad94e9041cee8f9856fb1ffd0b3a00ac37683d9867684379",
    "dist/index.js":"577cccbe37817d62a74b66b2ea064df6b21ccf6bb32746d1c10841b77b6a417d",
    "dist/agents/motion_designer.js":"3604b716b49228c219bcf6000f6474385abd1379851672e745db4f8718815a22",
    "dist/prompts/motion_designer.js":"d2505845020114c74f16cfa1bea2233c9f5e4f59de3aeced4e60e2410ccd974c",
    "dist/models/designer_model.js":"6b9c8e2b4bf8deb8d5a74b367807dbcdab53aef59068f950805568fd362d0a5e",
    "dist/tools/motion_reference.js":"5c9679ab4bce43132dfb0bbd5f0906598c4dc9521f868b010af50f4b762735cf",
    "dist/tools/create_animation.js":"febbd6bd8c174f7bfa2dd64df54cae6aa996f6dbb5b6c20dc995926b5af3dde8",
    "dist/engine/index.js":"a6760d58958d36636fb9f426f763a5be7a01893647f7c24ef23049e2f7a95a40",
    "dist/engine/motion.js":"34bd754b49d954e5ff3c87ceb953d2eb6633d12e1c841aadd8bc606846dc83d1"
  } : {
    "package.json": "0e58ea02dadd7575dd8e76cf27994c2306753572a0f81a46acfed435dcbdc9be",
    "dist/index.js": "56c9e65105f23e2f28fac339d35df24a11b142adaf3f7f6e6dfeecdfac8aebe9",
    "dist/agents/diagram_designer.js": "dbb34bccfbeb895df0a4ab60c06cf8c1cc710611ba46b37609c081b31a749115",
    "dist/prompts/diagram_designer.js": "5427655c6a78fd16185f6d6800e71ac056474137de4fe28570e5875f3e327485",
    "dist/models/designer_model.js": "6b9c8e2b4bf8deb8d5a74b367807dbcdab53aef59068f950805568fd362d0a5e",
    "dist/tools/create_diagram.js": "676785f8cb22fc1fe924924de7880c9d057485d563e5e7b9b3684eb965ac0b2d",
    "dist/tools/spec_reference.js": "0ea7b6f6b95b86693e556f9dae5c25ee0806661c25d7b93707503e418e44c020",
    "dist/wasm.js": "5f3afb7eef3f7444f39ed71c32b0b84dd02f74449d5cb4ba0b2a8526b40230cd",
    "dist/wasm-module.js": "551c40c1697f13add440b511292d016bb6306914c20a128b082df79d5fb0385b",
    "dist/wasm-module.workerd.js": "3163e64d622a89bc2478d5543f3c54425aacb77a771575ad7842eb6a4ec93ffb",
    "dist/drawgen_core.wasm": "2fe4e5ef091492b71c6f284cc1192fa5d259da052e85af0757be754fb97cdda3",
    "dist/generated/wasm-bytes.js": "325459ed0c45c69b0a617e6ed41fbcc02955ee17e8366f98c0e8ddde950355f3"
  };
  for (const [file,digest] of Object.entries(sourceHashes))
    assert.equal(createHash("sha256").update(await readFile(join(actualSource,file))).digest("hex"),digest,file);
  const native=JSON.parse(execFileSync(process.execPath,["--conditions=import",fileURLToPath(new URL("./external-node.mjs",import.meta.url)),scenario],
    {cwd:project,encoding:"utf8",timeout:10000}));
  assert.equal(native.packageId,pkg);
  assert.equal(native.status.state,"idle");
  assert.equal(native.messages.at(-1).content,finalText);
  assert.equal(native.attachments.length,1);
  assert.deepEqual(native.observations.map(o=>[o.model,o.stream,o.tools]),Array.from({length:3},()=>[model,false,tools]));
  const dir=await mkdtemp(join(tmpdir(),"ohagent-external-package-"));
  let mf;
  try {
    mf=await start(dir,settings);
    async function post(path,value) {
      const r=await mf.dispatchFetch("http://runtime"+path,{method:"POST",body:JSON.stringify(value)});
      return {status:r.status,body:await r.json()};
    }
    const identity={tenant:"tenant-1",tree,package:pkg,agent};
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
    assert.deepEqual(observed.map(o=>[o.model,o.stream,o.tools]),Array.from({length:3},()=>[model,true,tools]));
    assert.deepEqual(observed.map(({messages,system})=>({messages,system})),native.observations.map(({messages,system})=>({messages,system})));
    const [attachment]=status.messages.flatMap(m=>m.attachments??[]);
    assert(attachment);
    const report=JSON.parse(status.messages.find(m=>m.name===tools[1]).content);
    assert.equal(report.check.errors,0);assert.equal(report.check.warnings,0);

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
      assert.match(bytes.toString(),/<svg[\s>]/);
      if (scenario==="motion") {
        assert.equal(report.check.duration_ms,1000);
        assert.equal(bytes.length,report.check.bytes);
        assert.equal(report.file,createHash("sha256").update(bytes).digest("hex").slice(0,8)+"-dot.svg");
        assert.match(bytes.toString(),/<animateTransform[\s>]/);
      } else {
        assert.equal(report.check.pages,1);
        assert.equal(report.check.cells,6);
        // The SVG embeds the editable draw.io XML in a quoted attribute.
        // Decode one XML-escaping layer, then hash the original diagram.
        const encoded=bytes.toString().match(/<svg\b[^>]*\bcontent="([^"]+)"/)?.[1];
        assert(encoded);
        const xml=encoded.replace(/&(?:lt|gt|quot|apos|amp);/g,entity=>({"&lt;":"<","&gt;":">","&quot;":'"',"&apos;":"'","&amp;":"&"})[entity]);
        assert.match(xml,/<mxfile\b/);
        assert.match(xml,/<mxGraphModel\b/);
        assert.match(xml,/<mxCell id="source" value="&lt;b&gt;Source&lt;\/b&gt;"/);
        assert.match(xml,/<mxCell id="sink" value="&lt;b&gt;Sink&lt;\/b&gt;"/);
        assert.match(xml,/<mxCell\b[^>]*source="source"[^>]*target="sink"/);
        assert.equal(report.file,createHash("sha256").update(xml).digest("hex").slice(0,8)+"-flow.drawio.svg");
      }
      assert.doesNotMatch(bytes.toString(),/<script[\s>]/i);
    }
    await readSvg();
    await mf.dispose();mf=await start(dir,settings);
    const reopened=await post("/threads/status",id);
    assert.deepEqual(reopened.body.messages,status.messages);
    await readSvg();
    assert.deepEqual(await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json(),[]);
  } finally {await mf?.dispose(); await rm(dir,{recursive:true,force:true});}
});

test("published OpenAI Responses adapter streams multimodal tool calls and preserves compatible provider history", async () => {
  const settings=responsesSettings;
  const lock=JSON.parse(await readFile(join(project,"package-lock.json"),"utf8"));
  const installed=lock.packages["node_modules/@standardagents/openai"];
  assert.equal(installed.version,"0.45.10");
  assert.equal(installed.integrity,"sha512-bzUmBTKAnDYkROgvAviU10roeC6YUW5XjVAB5sScCdxvXUZIxLiXcVnfL0ZI7xYGSJrvULI3G40ACDD/X4ET6w==");
  for (const [file,digest] of Object.entries({
    "index.js":"63837ebd14b60c9f1fa555463c681941a7aca389cf753b323021e699625aeef2",
    "chunk-ESFAYEBL.js":"ba33a85f7e3fa2b6054ec3d67c9accbc4d34cbb303e04094d746e5feeae7be9f",
  })) assert.equal(createHash("sha256").update(await readFile(join(project,"node_modules/@standardagents/openai/dist",file))).digest("hex"),digest);
  const dir=await mkdtemp(join(tmpdir(),"ohagent-responses-"));
  let mf;
  try {
    mf=await start(dir,settings);
    async function legacy(path,value) {
      const r=await mf.dispatchFetch("http://runtime"+path,{method:"POST",body:JSON.stringify(value)});
      return {status:r.status,body:await r.json()};
    }
    const identity={tenant:"tenant-1",tree:settings.tree,package:settings.packageId,agent:settings.agent};
    const made=await legacy("/threads/create",identity);
    assert.equal(made.status,201,JSON.stringify(made));
    const id={tenant:identity.tenant,tree:identity.tree,thread:made.body.thread};
    const headers={"x-fixture-tree":id.tree,authorization:"Bearer fixture-owner"};
    const path="/standard/threads/"+id.thread;
    async function send(content,attachments) {
      return mf.dispatchFetch("http://runtime"+path+"/messages",{method:"POST",headers,body:JSON.stringify({role:"user",content,attachments})});
    }
    async function settle(final, minimum=4) {
      let status;
      for(let i=0;i<200;i++){
        const got=await legacy("/threads/status",id);assert.equal(got.status,200);status=got.body;
        if(status.status.state==="idle"&&status.messages.length>=minimum&&status.messages.at(-1)?.content===final) return status;
        if(status.status.state==="failed") break;
        await sleep(20);
      }
      assert.fail(JSON.stringify({status,wire:await observe()}));
    }
    async function observe() {
      return (await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json());
    }
    const connections=[];
    for (const query of ["","?reasoning=true"]) {
      const upgrade=await mf.dispatchFetch("http://runtime"+path+"/stream"+query,{headers:{...headers,upgrade:"websocket"}});
      assert.equal(upgrade.status,101);
      const ws=upgrade.webSocket, frames=[];
      ws.addEventListener("message",event=>frames.push(JSON.parse(event.data)));
      ws.accept();
      connections.push({ws,frames});
    }
    const sent=await send(settings.input,[{name:"synthetic.png",mimeType:"image/png",data:settings.image,width:1,height:1}]);
    assert.equal(sent.status,202,await sent.text());
    const status=await settle(settings.finalText);
    async function count() {
      const r=await mf.dispatchFetch("http://runtime"+path+"/test/calculation-count",{headers});
      assert.equal(r.status,200,await r.clone().text());
      return (await r.json()).count;
    }
    assert.equal(await count(),1);
    const wire=await observe();
    assert.equal(wire.length,2);
    assert(wire.every(b=>b.stream===true&&b.store===false&&b.service_tier==="default"));
    const user=wire[0].input.find(item=>item.role==="user");
    assert.deepEqual(user.content,[{type:"input_text",text:settings.input},
      {type:"input_image",image_url:"data:image/png;base64,"+settings.image,detail:"auto"}]);
    assert.equal(wire[0].reasoning.effort,"low");
    assert(wire[0].include.includes("reasoning.encrypted_content"));
    const checkHistory=b=>{
      assert.deepEqual(b.input.find(item=>item.type==="function_call"),
        {type:"function_call",call_id:"call_synthetic",name:"calculate_minor",arguments:'{"unit":21,"count":4}'});
      assert.deepEqual(b.input.find(item=>item.type==="function_call_output"),
        {type:"function_call_output",call_id:"call_synthetic",output:'{"total":84}'});
      assert.deepEqual(b.input.find(item=>item.type==="reasoning"),
        {type:"reasoning",id:"rs_synthetic",summary:[{type:"summary_text",text:"Synthetic arithmetic."}],encrypted_content:settings.opaque});
    };
    checkHistory(wire[1]);
    assert.deepEqual(status.messages.map(m=>m.role),["user","assistant","tool","assistant"]);
    assert.equal(status.messages[2].content,'{"total":84}');
    assert.deepEqual(JSON.parse(status.messages[1].reasoning_details),[
      {type:"summary",id:"rs_synthetic",text:"Synthetic arithmetic."},
      {type:"encrypted",id:"rs_synthetic",data:settings.opaque}
    ]);
    assert.equal(status.messages[1].reasoning_content,"Synthetic arithmetic.");
    const final=status.messages.at(-1), first=status.messages[1];
    for (const [i,connection] of connections.entries()) {
      for(let until=Date.now()+1500;Date.now()<until;await sleep(12))
        if(connection.frames.some(f=>f.type==="message_data"&&f.data.id===final.id&&f.data.status==="completed")) break;
      assert.equal(connection.frames[0].type,"thread_status");
      assert.deepEqual(connection.frames.filter(f=>f.type==="message_chunk"&&f.message_id===final.id).map(f=>f.chunk),
        [settings.finalText.slice(0,10),settings.finalText.slice(10)]);
      assert.deepEqual(connection.frames.filter(f=>f.type==="reasoning_chunk"&&f.message_id===first.id).map(f=>f.chunk),
        i===1?["Synthetic arithmetic."]:[]);
      const frame=connection.frames.find(f=>f.type==="message_data"&&f.data.id===first.id&&f.data.status==="completed");
      assert.deepEqual(frame.data.reasoning_details,first.reasoning_details);
      connection.ws.close(1000);
    }
    assert(!JSON.stringify(status.messages).includes(settings.key));
    const attachment=status.messages[0].attachments[0];
    const file=await mf.dispatchFetch("http://runtime"+path+"/fs"+attachment.path,{headers});
    assert.equal(file.status,200);
    assert.equal(Buffer.from(await file.arrayBuffer()).toString("base64"),settings.image);
    await mf.dispose();mf=await start(dir,settings);
    const reopened=await legacy("/threads/status",id);
    assert.deepEqual(reopened.body.messages,status.messages);
    assert.equal(await count(),1);
    const reopenedFile=await mf.dispatchFetch("http://runtime"+path+"/fs"+attachment.path,{headers});
    assert.equal(reopenedFile.status,200);
    assert.equal(Buffer.from(await reopenedFile.arrayBuffer()).toString("base64"),settings.image);
    assert.equal((await mf.dispatchFetch("http://runtime"+path+"/fs"+attachment.path,
      {headers:{...headers,authorization:"Bearer fixture-visitor"}})).status,403);
    assert.deepEqual(await observe(),[]);
    const next=await send("Check again.");
    assert.equal(next.status,202,await next.text());
    const settled=await settle(settings.nextText);
    const replay=await observe();
    assert.equal(replay.length,1,JSON.stringify(replay));
    assert.deepEqual(replay[0].input.filter(item=>item.type==="reasoning"),[
      {type:"reasoning",id:"rs_final",summary:[{type:"summary_text",text:"Synthetic final reasoning."}],
        encrypted_content:settings.opaque+"-final"}
    ]);
    assert(!replay[0].input.some(item=>item.type==="function_call_output"||item.type==="function_call"),"past tool-only turns are excluded");
    assert.deepEqual(settled.messages[1],status.messages[1]);
    assert.equal(settled.messages.filter(m=>m.role==="tool").length,1);
    // Rotate within the same isolate, not just by restarting the provider.
    const rotate=async value=>mf.dispatchFetch("http://runtime"+path+"/test/credential",{method:"POST",headers,body:JSON.stringify({value})});
    assert.equal((await rotate(settings.rotatedKey)).status,200);
    assert.equal((await send("Check again.")).status,202);
    await settle(settings.nextText,8);
    const changed=await observe();
    assert.equal(changed.length,2);
    assert.equal(changed[1].authVariant,"rotated");
    assert(!changed[1].input.some(item=>item.type==="reasoning"),"opaque continuation cannot cross changed credential/config");
    assert(!changed[1].input.some(item=>item.type==="function_call_output"));
    assert.equal((await rotate("")).status,200);
    assert.equal((await send("Check again.")).status,202);
    let failed;
    for(let i=0;i<200;i++){
      failed=(await legacy("/threads/status",id)).body;
      if(failed.status.state==="failed") break;
      await sleep(20);
    }
    assert.equal(failed.status.state,"failed");
    assert.equal((await observe()).length,2,"empty extension credential must not fall back to base key");
  } finally {await mf?.dispose(); await rm(dir,{recursive:true,force:true});}
});

for (const [terminal,generate] of [["eof",false],["incomplete",false],["filtered",false],["failed",false],["incomplete",true],["filtered",true]]) test(`published OpenAI Responses adapter refuses uncommitted tool calls (${terminal}, ${generate?"generate":"stream"})`, async () => {
  const settings={...responsesSettings,terminal};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-response-interruption-"));
  let mf;
  try {
    mf=await start(dir,settings);
    async function legacy(path,value) {
      const r=await mf.dispatchFetch("http://runtime"+path,{method:"POST",body:JSON.stringify(value)});
      assert(r.ok,await r.clone().text());
      return r.json();
    }
    const made=await legacy("/threads/create",{tenant:"tenant-1",tree:settings.tree,package:settings.packageId,agent:settings.agent});
    const id={tenant:"tenant-1",tree:settings.tree,thread:made.thread};
    const headers={"x-fixture-tree":id.tree,authorization:"Bearer fixture-owner"};
    const path="/standard/threads/"+id.thread;
    if (generate) assert.equal((await mf.dispatchFetch("http://runtime"+path+"/test/credential",{method:"POST",headers,body:JSON.stringify({value:settings.rotatedKey})})).status,200);
    async function count() {
      const r=await mf.dispatchFetch("http://runtime"+path+"/test/calculation-count",{headers});
      assert.equal(r.status,200,await r.clone().text());
      return (await r.json()).count;
    }
    const upgrade=await mf.dispatchFetch("http://runtime"+path+"/stream?reasoning=true",{headers:{...headers,upgrade:"websocket"}});
    assert.equal(upgrade.status,101);
    const ws=upgrade.webSocket, frames=[];
    ws.addEventListener("message",event=>frames.push(JSON.parse(event.data)));
    ws.accept();
    const sent=await mf.dispatchFetch("http://runtime"+path+"/messages",{method:"POST",headers,body:JSON.stringify({role:"user",content:settings.input})});
    assert.equal(sent.status,202,await sent.text());
    let status;
    for(let i=0;i<200;i++){
      status=await legacy("/threads/status",id);
      if(status.status.state==="failed"||status.status.state==="idle"&&status.messages.length>1) break;
      await sleep(20);
    }
    const observed=await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json();
    assert.equal(observed.length,1,JSON.stringify({status,observed}));
    assert.equal(!!observed[0].stream,!generate);
    assert.equal(status.status.state,"failed",JSON.stringify(status));
    assert.equal(await count(),0);
    assert(!status.messages.some(m=>m.role==="tool"||m.status==="completed"&&m.role==="assistant"&&m.tool_calls),JSON.stringify(status));
    assert(!status.messages.some(m=>m.content===settings.finalText));
    if (!generate) {
      const failed=status.messages.find(m=>m.role==="assistant"&&m.status==="failed");
      assert(failed,JSON.stringify(status));
      for(let until=Date.now()+1500;Date.now()<until;await sleep(12))
        if(frames.some(f=>f.type==="message_data"&&f.data.id===failed.id&&f.data.status==="failed")) break;
      assert(frames.some(f=>f.type==="message_data"&&f.data.id===failed.id&&f.data.status==="failed"),JSON.stringify(frames));
      assert(frames.some(f=>f.type==="reasoning_chunk"&&f.message_id===failed.id));
    }
    assert(!frames.some(f=>f.type==="message_data"&&f.data.status==="completed"&&["assistant","tool"].includes(f.data.role)));
    ws.close(1000);
    await mf.dispose();mf=await start(dir,settings);
    assert.deepEqual((await legacy("/threads/status",id)).messages,status.messages);
    assert.equal(await count(),0);
    assert.deepEqual(await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json(),[]);
  } finally {await mf?.dispose(); await rm(dir,{recursive:true,force:true});}
});

for(const terminal of ["auth-echo","stream-echo","nested-echo"]) test(`published provider error masks exact connection secrets (${terminal})`,async()=>{
  const settings={...responsesSettings,terminal};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-provider-error-"));let mf;
  try {
    mf=await start(dir,settings);
    async function legacy(path,value){
      const r=await mf.dispatchFetch("http://runtime"+path,{method:"POST",body:JSON.stringify(value)});
      assert(r.ok,await r.clone().text());return r.json();
    }
    const made=await legacy("/threads/create",{tenant:"tenant-1",tree:settings.tree,package:settings.packageId,agent:settings.agent});
    const id={tenant:"tenant-1",tree:settings.tree,thread:made.thread};
    const headers={"x-fixture-tree":id.tree,authorization:"Bearer fixture-owner"};
    const path="/standard/threads/"+id.thread;
    const upgrade=await mf.dispatchFetch("http://runtime"+path+"/stream?reasoning=true&depth=2",{headers:{...headers,upgrade:"websocket"}});
    assert.equal(upgrade.status,101);const ws=upgrade.webSocket,frames=[];
    ws.addEventListener("message",e=>frames.push(JSON.parse(e.data)));ws.accept();
    async function send(content){const r=await mf.dispatchFetch("http://runtime"+path+"/messages",{method:"POST",headers,body:JSON.stringify({role:"user",content})});assert.equal(r.status,202,await r.text());}
    async function status(){for(let i=0;i<200;i++){const s=await legacy("/threads/status",id);if(s.status.state==="failed"||s.status.state==="idle"&&s.messages.length>1)return s;await sleep(20);}assert.fail("did not settle");}
    async function observations(){return (await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json());}
    async function errors(){const r=await mf.dispatchFetch("http://runtime"+path+"/test/runtime-errors",{headers});assert.equal(r.status,200);return r.json();}
    function clean(value){const s=JSON.stringify(value);for(const token of [settings.key,settings.rotatedKey,settings.accountSecret])assert(!s.includes(token),"connection credential escaped: "+token);return s;}
    await send(settings.input);const settled=await status();
    const wire=await observations();assert(wire[0].stream===true);
    if(terminal==="nested-echo"){
      assert.equal(settled.status.state,"idle",JSON.stringify(settled));assert.equal(wire.length,3,JSON.stringify(wire));
      const failedTool=settled.messages.find(m=>m.role==="tool"&&m.tool_status==="error");assert(failedTool,JSON.stringify(settled));
      assert(clean(failedTool).includes("public-marker"));
      assert(clean(wire[2]).includes("public-marker"),JSON.stringify(wire[2]));
      for(let until=Date.now()+1500;Date.now()<until;await sleep(12))
        if(frames.some(f=>f.type==="message_data"&&f.data.id===failedTool.id)) break;
      assert(frames.some(f=>f.type==="message_data"&&f.data.id===failedTool.id&&clean(f.data).includes("public-marker")));
    }else{
      assert.equal(settled.status.state,"failed",JSON.stringify(settled));assert.equal(wire.length,1);
      const logs=await errors();assert(logs.some(e=>e.type==="log"&&e.message.includes("public-marker")),JSON.stringify(logs));
      assert(logs.some(e=>e.type==="error"&&e.message.includes("public-marker")),JSON.stringify(logs));
      clean(logs);
    }
    const failures=(await errors()).filter(e=>e.type==="provider_failure");
    assert.deepEqual(failures,[{type:"provider_failure",threadId:id.thread,nested:terminal==="nested-echo",
      method:"stream",origin:"provider:fixture_responses",...(terminal==="auth-echo"
        ? {code:"auth_error",statusCode:401,retryable:false}
        : {code:"server_error",retryable:true})}]);
    assert(!JSON.stringify(frames).includes("provider_failure"));
    clean(settled);clean(frames);ws.close(1000);
    if(terminal==="auth-echo"||terminal==="nested-echo"){
      // Even if a thread input was explicitly classified for display, a
      // value that is actually the provider API key must be masked in errors.
      assert.equal((await mf.dispatchFetch("http://runtime"+path+"/test/credential",{method:"POST",headers,body:JSON.stringify({value:settings.rotatedKey,displayType:"text"})})).status,200);
      const r=await mf.dispatchFetch("http://runtime"+path+"/test/nested-error",{method:"POST",headers,body:"{}"});
      assert.equal(r.status,200,await r.clone().text());const direct=await r.json();
      assert.equal(direct.status,"error");assert(clean(direct).includes("public-marker"),JSON.stringify(direct));
      assert.equal(direct.cause,null);
      assert.deepEqual((await errors()).filter(e=>e.type==="provider_failure").at(-1),
        {type:"provider_failure",threadId:id.thread,nested:true,method:"generate",origin:"provider:fixture_responses",
          code:"auth_error",statusCode:401,retryable:false});
      const after=await observations();assert.equal(after.at(-1).stream,false);assert.equal(after.at(-1).authVariant,"rotated");
    }
    clean((await legacy("/threads/status",id)).messages);
    await mf.dispose();mf=await start(dir,settings);
    clean((await legacy("/threads/status",id)).messages);
    assert.deepEqual(await observations(),[]);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});

test("published OpenAI adapter uses a fresh extension transport for each request even without extension config", async () => {
  const settings={...responsesSettings,transport:true,agent:"transport_probe"};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-transport-"));
  let mf;
  try {
    mf=await start(dir,settings);
    const headers={authorization:"Bearer fixture-owner"};
    async function client(path,method="GET",body) {
      const r=await mf.dispatchFetch("http://runtime"+path,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
      assert(r.ok,await r.clone().text());return r.json();
    }
    const create=()=>client("/standard/threads","POST",{agent_id:settings.packageId+"/"+settings.agent});
    const made=await create();
    const id={thread:made.threadId};
    const path="/standard/threads/"+id.thread;
    async function read(thread) {
      const base="/standard/threads/"+thread;
      const {status}=await client(base);
      const {messages}=await client(base+"/messages?order=asc&depth=4&includeSilent=true");
      return {status,messages};
    }
    const observe=async()=>await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json();
    async function send(content) {
      const r=await mf.dispatchFetch("http://runtime"+path+"/messages",{method:"POST",headers,body:JSON.stringify({role:"user",content})});
      assert.equal(r.status,202,await r.clone().text());
    }
    async function settle(final) {
      for(let i=0;i<200;i++){
        const s=await read(id.thread);
        if(s.status.state==="idle"&&s.messages.at(-1)?.content===final)return s;
        if(s.status.state==="failed")assert.fail(JSON.stringify({s,wire:await observe()}));
        await sleep(20);
      }
      assert.fail("did not settle");
    }
    await send(settings.input);
    const first=await settle(settings.finalText);
    const wire=await observe();
    assert.equal(wire.length,2,JSON.stringify(wire));
    assert(wire.every(b=>b.transport.startsWith(id.thread+":")&&b.route==="initial"));
    assert.notEqual(wire[0].transport,wire[1].transport);
    assert.equal(first.messages.find(m=>m.role==="tool").content,'{"total":84}');
    assert(!wire[1].input.some(item=>item.type==="reasoning"),"dynamic transport has no stable provenance");
    const setRoute=await mf.dispatchFetch("http://runtime"+path+"/test/transport",{method:"POST",headers,body:JSON.stringify({route:"changed"})});
    assert.equal(setRoute.status,200,await setRoute.clone().text());
    assert.equal((await mf.dispatchFetch("http://runtime"+path+"/test/credential",{method:"POST",headers,body:JSON.stringify({value:settings.rotatedKey})})).status,200);
    await send("Check again.");
    const second=await settle(settings.nextText);
    const followup=await observe();
    assert.equal(followup.length,3);assert.equal(followup[2].route,"changed");assert.equal(followup[2].authVariant,"rotated");
    assert.equal(new Set(followup.map(b=>b.transport)).size,3);
    for(const invalid of ["broken_transport_prompt","invalid_transport_prompt"]){
      const r=await mf.dispatchFetch("http://runtime"+path+"/test/transport",{method:"POST",headers,body:JSON.stringify({invalid})});
      assert.equal(r.status,200,await r.clone().text());
      const result=await r.json();assert.equal(result.status,"error",JSON.stringify(result));
      assert(!JSON.stringify(result).includes(settings.key));assert(!JSON.stringify(result).includes(settings.rotatedKey));
      assert.match(JSON.stringify(result),invalid.startsWith("broken")?/public-marker/:/transport/i);
    }
    assert.equal((await observe()).length,3,"construction failure must not use the default network transport");
    const direct=await mf.dispatchFetch("http://runtime"+path+"/test/transport",{method:"POST",headers,body:JSON.stringify({invalid:"direct_transport_prompt"})});
    assert.equal(direct.status,200,await direct.clone().text());
    const directResult=await direct.json();
    assert.equal(directResult.status,"success",JSON.stringify(directResult));
    assert.match(JSON.stringify(directResult),/Synthetic receipt checked again/);
    const all=await observe();
    assert.equal(all.length,4);assert.equal(all[3].stream,false);
    assert.equal(all[3].route,"changed");assert.equal(all[3].authVariant,"rotated");
    assert.equal(new Set(all.map(b=>b.transport)).size,4);
    // Another thread on the same live tree cannot inherit route or credential.
    const peerMade=await create();const peer={thread:peerMade.threadId};
    assert.notEqual(peer.thread,id.thread);
    const peerPath="/standard/threads/"+peer.thread;
    const peerSend=await mf.dispatchFetch("http://runtime"+peerPath+"/messages",{method:"POST",headers,body:JSON.stringify({role:"user",content:"Check again."})});
    assert.equal(peerSend.status,202,await peerSend.clone().text());
    for(let i=0;i<200;i++){
      const s=await read(peer.thread);
      if(s.status.state==="idle"&&s.messages.at(-1)?.content===settings.nextText)break;
      assert.notEqual(s.status.state,"failed",JSON.stringify(s));await sleep(20);
    }
    const peerWire=await observe();assert.equal(peerWire.length,5);
    assert(peerWire[4].transport.startsWith(peer.thread+":"));assert.equal(peerWire[4].route,"initial");assert.equal(peerWire[4].authVariant,"original");
    const durable=await read(id.thread);
    await mf.dispose();mf=await start(dir,settings);
    assert.deepEqual((await read(id.thread)).messages,durable.messages);
    assert.deepEqual(await observe(),[]);
    await send("Check again.");await settle(settings.nextText);
    const restarted=await observe();assert.equal(restarted.length,1);
    assert(restarted[0].transport.startsWith(id.thread+":"));assert.equal(restarted[0].route,"changed");assert.equal(restarted[0].authVariant,"rotated");
    assert(!restarted[0].input.some(item=>item.type==="reasoning"));
    assert(second.messages.length>first.messages.length);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});

test("required-tool retry reconstructs the published OpenAI adapter transport before another model request", async () => {
  const settings={...responsesSettings,transport:true,requireRetry:true,agent:"required_transport_probe"};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-transport-retry-"));
  let mf;
  try {
    mf=await start(dir,settings);
    async function legacy(path,value) {
      const r=await mf.dispatchFetch("http://runtime"+path,{method:"POST",body:JSON.stringify(value)});
      assert(r.ok,await r.clone().text());return r.json();
    }
    const identity={tenant:"tenant-1",tree:settings.tree,package:settings.packageId,agent:settings.agent};
    const made=await legacy("/threads/create",identity);
    const id={tenant:identity.tenant,tree:identity.tree,thread:made.thread};
    const headers={"x-fixture-tree":id.tree,authorization:"Bearer fixture-owner"};
    const path="/standard/threads/"+id.thread;
    const r=await mf.dispatchFetch("http://runtime"+path+"/messages",{method:"POST",headers,body:JSON.stringify({role:"user",content:settings.input})});
    assert.equal(r.status,202,await r.clone().text());
    const observe=async()=>await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json();
    let settled;
    for(let i=0;i<200;i++){
      settled=await legacy("/threads/status",id);
      if(settled.status.state==="failed"||settled.status.state==="idle"&&settled.messages.length>=3)break;
      await sleep(20);
    }
    const wire=await observe();
    assert.equal(settled.status.state,"idle",JSON.stringify({settled,wire}));
    assert.equal(wire.length,2,JSON.stringify(wire));
    assert(wire.every(b=>b.transport.startsWith(id.thread+":")&&b.tool_choice==="required"));
    assert.notEqual(wire[0].transport,wire[1].transport);
    assert.deepEqual(wire[0].input,wire[1].input);
    assert.deepEqual(settled.messages.map(m=>m.role),["user","assistant","tool"]);
    assert.equal(settled.messages[2].content,'{"total":84}');
    const count=await mf.dispatchFetch("http://runtime"+path+"/test/calculation-count",{headers});
    assert.deepEqual(await count.json(),{count:1});
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});

for (const mode of ["release","stop","failure","null","delete","timeout","direct","restart","terminate","terminate-fault"]) test("metadata hook runs outside model steps and joins settlement: "+mode, async () => {
  const settings={...responsesSettings,agent:"metadata_probe",shortAlarm:mode==="restart"};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-metadata-"));
  let mf;
  try {
    mf=await start(dir,settings);
    const headers={authorization:"Bearer fixture-owner"};
    async function client(path,body) {
      const r=await mf.dispatchFetch("http://runtime/standard/threads"+path,{headers,
        ...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)})});
      assert(r.ok,await r.clone().text());return r.json();
    }
    const {threadId}=await client("",{agent_id:settings.packageId+"/"+settings.agent});
    const path="/"+threadId;
    const inspect=(body={})=>client(path+"/test/metadata",body);
    async function logs(){
      const name=JSON.stringify(["managed","tenant-1",settings.packageId]);
      const db=await mf.unsafeGetDurableObjectStorage("external-standard","StandardTree",{name});
      const rows=await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='provider_log_v1'",threadId);
      return rows.length?JSON.parse(rows[0].payload):[];
    }
    async function until(fn){
      for(let i=0;i<150;i++){const value=await fn();if(value)return value;await sleep(15);}
      assert.fail(JSON.stringify({probe:await inspect(),logs:await logs(),thread:await client(path)}));
    }
    if(mode==="direct"){
      const result=await inspect({mode});
      assert.equal(result.status,"success",JSON.stringify(result));
      assert.match(result.result,/Synthetic receipt checked again/);
      const rows=await logs();
      assert.equal(rows.length,1);assert.equal(rows[0].status,"complete");
      assert.deepEqual(rows[0].metadata,{generation_cost:0.02});
      assert.equal(rows[0].summary.responseId,"generate-fixture");
      assert(!JSON.stringify(rows).includes(settings.key));
      assert.deepEqual((await client(path+"/messages")).messages,[]);
      return;
    }
    await inspect({mode});
    const plain=mode==="failure"||mode==="null";
    if(plain)await client(path+"/test/credential",{value:settings.rotatedKey});
    await client(path+"/messages",{role:"user",content:plain?"Check again.":settings.input});
    const history=await until(async()=>{
      const {messages}=await client(path+"/messages");
      return messages.at(-1)?.content===(plain?settings.nextText:settings.finalText)&&messages;
    });
    const usage={promptTokens:100,completionTokens:10,totalTokens:110};
    const expected=plain?[{model:settings.model,finishReason:"stop",responseId:"generate-fixture",usage}]:
      ["tool_calls","stop"].map(finishReason=>({model:settings.model,finishReason,responseId:"stream-"+finishReason,usage}));
    assert.deepEqual((await inspect()).summaries,expected);
    if(!plain){
      assert.equal((await client(path)).status.state,"running","first metadata result still pending");
      assert.deepEqual((await logs()).map(row=>row.status),["pending","complete"]);
      assert.equal((await client(path+"/test/calculation-count")).count,1);
      if(mode==="terminate"||mode==="terminate-fault"){
        const before=await logs();
        const expected=[{...before[0],status:"terminated"},before[1]];
        const name=JSON.stringify(["managed","tenant-1",settings.packageId]);
        const db=await mf.unsafeGetDurableObjectStorage("external-standard","StandardTree",{name});
        const fault=mode==="terminate-fault";
        if(fault)await db.exec(`CREATE TRIGGER reject_terminal_log AFTER INSERT ON sa_documents
          WHEN NEW.kind='provider_log_v1'
          BEGIN SELECT RAISE(ABORT,'metadata termination fault'); END`);
        const result=await inspect({mode:"terminate-now",release:true});
        assert.equal(result.aborted,true);
        assert.equal((await client(path)).status.reason,"terminated");
        assert.deepEqual(await logs(),fault?before:expected);
        if(fault)await db.exec("DROP TRIGGER reject_terminal_log");
        await sleep(30);
        assert.deepEqual(await logs(),fault?before:expected,"late metadata cannot complete after termination");
        assert.deepEqual((await client(path+"/messages")).messages,history);
        await mf.dispose();mf=await start(dir,settings);
        assert.equal((await client(path)).status.reason,"terminated");
        assert.deepEqual(await logs(),expected);
        assert.deepEqual((await client(path+"/messages")).messages,history);
        assert.deepEqual(await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json(),[]);
        return;
      }
      if(mode==="restart"){
        const before=await logs();
        const restarted=[{...before[0],status:"interrupted"},before[1]];
        assert.equal(before[1].metadata.generation_cost,0);
        const wire=async()=>await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json();
        assert.equal((await wire()).length,2);
        // Reopening, not elapsed time or a second API call, loses this owner.
        assert.equal((await client(path)).status.state,"running");
        assert.deepEqual(await logs(),before);
        await mf.dispose();mf=await start(dir,settings);
        assert.deepEqual((await client(path+"/messages")).messages,history);
        assert.deepEqual(await logs(),restarted);
        assert.equal((await client(path+"/test/calculation-count")).count,1);
        await until(async()=> (await client(path)).status.reason==="execution_lost");
        assert.deepEqual((await inspect()).summaries,[]);
        assert.deepEqual(await wire(),[]);
        await mf.dispose();mf=await start(dir,settings);
        assert.deepEqual((await client(path+"/messages")).messages,history);
        assert.deepEqual(await logs(),restarted);
        assert.deepEqual(await wire(),[]);
        // Ordinary subsequent work must not fill a lost lookup by inference.
        await client(path+"/messages",{role:"user",content:"Check again."});
        await until(async()=> (await client(path)).status.state==="idle"&&(await logs()).length===3);
        const after=await logs();
        assert.deepEqual(after.slice(0,2),restarted);
        assert.equal(after[2].status,"complete");
        assert.equal((await wire()).length,1);
        assert.equal((await inspect()).summaries.length,1);
        assert.equal((await client(path+"/test/calculation-count")).count,1);
        return;
      }
      if(mode==="delete"){
        const deleted=await mf.dispatchFetch("http://runtime/standard/threads"+path,{method:"DELETE",headers});
        assert.equal(deleted.status,200,await deleted.clone().text());
        assert.deepEqual(await logs(),[]);
        await mf.dispose();mf=await start(dir,settings);
        assert.deepEqual(await logs(),[]);
        assert.equal((await mf.dispatchFetch("http://runtime/standard/threads"+path,{headers})).status,404);
        return;
      }
      if(mode==="stop"){
        const stop=await mf.dispatchFetch("http://runtime/standard/threads"+path+"/stop",{method:"POST",headers});
        assert.equal(stop.status,200,await stop.clone().text());
        assert.deepEqual(await stop.json(),{status:"stopped"});
      }else if(mode==="release")await inspect({release:true});
      else await sleep(5100);
    }
    await until(async()=> (await client(path)).status.state==="idle");
    const rows=await logs();
    assert.deepEqual(rows.map(row=>row.status),plain?[mode==="failure"?"failed":"unavailable"]:[mode==="stop"?"cancelled":mode==="timeout"?"timeout":"complete","complete"]);
    assert.equal(new Set(rows.map(row=>row.id)).size,rows.length);
    assert.deepEqual(rows.map(row=>row.summary),expected);
    if(!plain){
      assert.equal(rows[1].metadata.generation_cost,0);
      if(mode==="release")assert.deepEqual(rows[0].metadata,{generation_cost:0.005,actual_provider:"fixture-lab",
        native_tokens_prompt:103,native_tokens_completion:11,generation_latency:27});
      else {assert.equal((await inspect({release:true})).aborted,true);await sleep(35);assert.deepEqual(await logs(),rows);}
    }
    const bytes=JSON.stringify([history,rows,await client(path+"/test/runtime-errors")]);
    for(const secret of [settings.key,settings.rotatedKey,"synthetic metadata failure"])assert(!bytes.includes(secret));
    assert(!JSON.stringify(history).includes("generation_cost"));
    await mf.dispose();mf=await start(dir,settings);
    assert.deepEqual(await logs(),rows);
    assert.deepEqual((await client(path+"/messages")).messages,history);
    assert.deepEqual((await inspect()).summaries,[]);
    const outbound=await mf.getWorker("provider-fixture");
    assert.deepEqual(await (await outbound.fetch("http://fixture/observed")).json(),[]);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});

for(const router of ["chat","responses"]) test("published OpenRouter "+router+" correlates streamed and generated usage with private lookup records",async()=>{
  const lock=JSON.parse(await readFile(join(project,"package-lock.json"),"utf8"));
  const installed=lock.packages["node_modules/@standardagents/openrouter"];
  assert.equal(installed.version,"0.45.10");
  assert.equal(installed.integrity,"sha512-Om9v2PPFV3LCpYwia9FzRm4+M9AO9rdKe0aJmQjugjSukOcqQHrcIojBWRQahD7LFkM3uM5x1F2w5jMZUFRgnw==");
  const source=await readFile(join(project,"node_modules/@standardagents/openrouter/dist/index.js"));
  assert.equal(createHash("sha256").update(source).digest("hex"),"db8621ae3a9852020146a76a61137f569a8cd6c0dd26bde77a3793fa3c3315ab");
  const settings={...responsesSettings,router,agent:"router_"+router,model:"fixture/portable"};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-router-"));
  let mf;
  try {
    mf=await start(dir,settings);
    const headers={authorization:"Bearer fixture-owner"};
    async function client(path,body) {
      const r=await mf.dispatchFetch("http://runtime/standard/threads"+path,{headers,
        ...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)})});
      assert(r.ok,await r.clone().text());return r.json();
    }
    const {threadId}=await client("",{agent_id:settings.packageId+"/"+settings.agent});
    const path="/"+threadId;
    async function logs(){
      const name=JSON.stringify(["managed","tenant-1",settings.packageId]);
      const db=await mf.unsafeGetDurableObjectStorage("external-standard","StandardTree",{name});
      const rows=await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='provider_log_v1'",threadId);
      return rows.length?JSON.parse(rows[0].payload):[];
    }
    const wire=async()=>await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json();
    const expected=[],generation=i=>"gen/"+router+"+"+i+"?test&case=1";
    for(let i=1;i<=4;i++){
      if(i===2)await client(path+"/test/credential",{value:settings.rotatedKey});
      await client(path+"/messages",{role:"user",content:"Synthetic turn "+i});
      for(let j=0;j<250;j++){
        const {status}=await client(path);
        if(status.state==="idle"&&(await client(path+"/messages")).messages.length===i*2)break;
        if(status.state==="failed"||j===249)assert.fail(JSON.stringify({status,wire:await wire(),errors:await client(path+"/test/runtime-errors")}));
        await sleep(20);
      }
      const history=(await client(path+"/messages")).messages;
      const answer=history.at(-1);
      assert.equal(answer.content,"Synthetic answer "+i);
      assert.deepEqual(answer.metadata.usage.pricing,{inputPerMillion:2,outputPerMillion:8,cachedInputPerMillion:0.5});
      // The Responses SDK strips the non-schema provider field on generate.
      // Its model prefix fallback is NOT evidence of the serving lab.
      assert.equal(answer.metadata.usage.provider,router==="responses"&&i>1?"fixture":"wire-lab");
      assert(!JSON.stringify(history).includes("serving-lab-"));
      const entries=await logs();
      assert.equal(entries.length,i);
      const id=generation(i);
      expected.push({kind:"inference",id,index:i,stream:i===1});
      if(i===1)expected.push({kind:"lookup",id,retry:true});
      expected.push({kind:"lookup",id,retry:false});
      const traffic=await wire();
      assert.deepEqual(traffic.filter(o=>o.kind!=="catalog"),expected);
      assert.equal(traffic.filter(o=>o.kind==="catalog").length,1);
      const row=entries.at(-1);
      assert.equal(row.status,i===4?"unavailable":"complete");
      assert.deepEqual(row.summary,{model:settings.model,finishReason:"stop",responseId:id,
        usage:{promptTokens:40,completionTokens:10+i,totalTokens:50+i}});
      if(i===4)assert.equal(row.metadata,undefined);
      else assert.deepEqual(row.metadata,{actual_provider:"serving-lab-"+i,native_tokens_prompt:100+i,
        native_tokens_completion:10+i,generation_latency:30+i,...(i===1?{generation_cost:0.0042}:i===2?{generation_cost:0}:{})});
      for(const token of [settings.key,settings.rotatedKey])assert(!JSON.stringify([history,entries]).includes(token));
    }
    const records=await logs(),history=(await client(path+"/messages")).messages;
    assert.equal(new Set(records.map(r=>r.id)).size,4);
    await mf.dispose();mf=await start(dir,settings);
    assert.deepEqual(await logs(),records);
    assert.deepEqual((await client(path+"/messages")).messages,history);
    assert.deepEqual(await wire(),[]);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});

test("metadata recovery isolates a failed log rewrite and skips deletion fences and orphan logs",async()=>{
  const settings={...responsesSettings,agent:"metadata_probe"};
  const dir=await mkdtemp(join(tmpdir(),"ohagent-metadata-recovery-"));
  let mf;
  try {
    mf=await start(dir,settings);
    const headers={authorization:"Bearer fixture-owner"};
    const url="http://runtime/standard/threads";
    async function create(){
      const r=await mf.dispatchFetch(url,{method:"POST",headers,body:JSON.stringify({agent_id:settings.packageId+"/"+settings.agent})});
      assert.equal(r.status,200);return (await r.json()).threadId;
    }
    const fault=await create(),peer=await create(),fenced=await create(),orphan="absent-thread";
    const name=JSON.stringify(["managed","tenant-1",settings.packageId]);
    const storage=()=>mf.unsafeGetDurableObjectStorage("external-standard","StandardTree",{name});
    let db=await storage();
    const kind="provider_log_v1";
    const summary={model:settings.model,finishReason:"stop",usage:{promptTokens:10,completionTokens:1,totalTokens:11}};
    const original=[{id:"first",summary,status:"pending"},{id:"second",summary,status:"complete",metadata:{generation_cost:0}},
      {id:"third",summary,status:"pending"}];
    const expected=original.map(r=>r.status==="pending"?{...r,status:"interrupted"}:r);
    const read=async id=>JSON.parse((await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?",id,kind))[0].payload);
    for(const id of [fault,peer,fenced,orphan])
      await db.exec("INSERT INTO sa_documents VALUES(?,?,?)",id,kind,JSON.stringify(original));
    await db.exec("INSERT INTO sa_deletion_fence VALUES(?,?)",fenced,fenced);
    assert.match(fault,/^[a-f0-9-]+$/);
    await db.exec(`CREATE TRIGGER reject_log AFTER INSERT ON sa_documents
      WHEN NEW.id='${fault}' AND NEW.kind='provider_log_v1'
      BEGIN SELECT RAISE(ABORT,'fixture log write fault'); END`);
    async function reopen(){
      await mf.dispose();mf=await start(dir,settings);
      const r=await mf.dispatchFetch(url+"/"+peer,{headers});
      assert.equal(r.status,200,await r.clone().text());
      assert.equal((await r.json()).status.state,"idle");
      db=await storage();
      assert.deepEqual(await read(peer),expected);
      assert.deepEqual(await read(fenced),original);
      assert.deepEqual(await read(orphan),original);
      assert.deepEqual(await (await (await mf.getWorker("provider-fixture")).fetch("http://fixture/observed")).json(),[]);
    }
    await reopen();
    assert.deepEqual(await read(fault),original);
    await db.exec("DROP TRIGGER reject_log");
    await reopen();
    assert.deepEqual(await read(fault),expected);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});

test("SDK provider diagnostics preserve foreign attribution but reject malformed fields and prose",async()=>{
  const settings=responsesSettings;
  const dir=await mkdtemp(join(tmpdir(),"ohagent-diagnostics-"));
  let mf;
  try {
    mf=await start(dir,settings);
    const headers={authorization:"Bearer fixture-owner"};
    async function client(path,body) {
      const r=await mf.dispatchFetch("http://runtime/standard/threads"+path,{headers,
        ...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)})});
      assert(r.ok,await r.clone().text());return r.json();
    }
    const {threadId}=await client("",{agent_id:settings.packageId+"/"+settings.agent});
    const path="/"+threadId;
    const common={type:"provider_failure",threadId,nested:true,method:"generate"};
    const expected=[];
    for(const [mode,fields] of [
      ["typed",{origin:"provider:fixture-router",upstream:"lab-west",code:"rate_limit",statusCode:429,retryAfter:7,retryable:true}],
      ["router",{origin:"platform-router",upstream:"lab-east",code:"timeout",statusCode:429,retryAfter:7,retryable:true}],
      ["invalid",{origin:"provider:fixture_responses",code:"unknown",retryable:false}],
      ["plain",null],
    ]){
      const result=await client(path+"/test/nested-error",{mode});
      assert.equal(result.status,"error");assert.equal(result.cause,null);
      assert(!JSON.stringify(result).includes("Synthetic diagnostics sink failure"));
      if(mode==="router")assert.match(result.message,/auth_error is just prose/);
      const events=await client(path+"/test/runtime-errors");
      for(const token of [settings.key,settings.accountSecret])assert(!JSON.stringify([result,events]).includes(token));
      if(fields)expected.push({...common,...fields});
      assert.deepEqual(events.filter(e=>e.type==="provider_failure"),expected);
    }
    assert.deepEqual((await client(path+"/messages")).messages,[]);
    const outbound=await mf.getWorker("provider-fixture");
    assert.deepEqual(await (await outbound.fetch("http://fixture/observed")).json(),[]);
  }finally{await mf?.dispose();await rm(dir,{recursive:true,force:true});}
});
