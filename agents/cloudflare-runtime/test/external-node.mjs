// Unmodified published SDK, package and Node runtime; only HTTP is replaced.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scenarios, syntheticAnthropic } from "./external-model-fixture.mjs";
const observations=[];
const settings=scenarios[process.argv[2]];
if (!settings) throw Error("Unknown external package fixture");
globalThis.fetch = (url, init) => syntheticAnthropic(new Request(url, init), settings, observations);
const { Runtime } = await import("@t-works/standardagents-runtime");
const { loadSource, hasErrors, formatIssues } = await import("@t-works/standardagents-runtime/loader");
const { ThreadStore } = await import("@t-works/standardagents-runtime/store");
const { triggerSideFor } = await import("@t-works/standardagents-runtime/thread");
const source=await loadSource(settings.packageId);
if (hasErrors(source.issues)) throw Error(formatIssues(source.issues));
const dir=await mkdtemp(join(tmpdir(),"ohagent-external-node-"));
try {
  const runtime=new Runtime({store:new ThreadStore(dir,{keyFile:join(dir,"test.key")}),registry:source.registry,
    instanceEnv:name=>["DESIGNER_MODEL_API_KEY","ANTHROPIC_API_KEY"].includes(name)?settings.key:undefined,providerRetries:0});
  const thread=await runtime.createThread({agentId:settings.agent});
  await thread.queueMessage({role:"user",content:settings.input},{trigger:false});
  await runtime.start(thread,triggerSideFor("user")); await runtime.settle();
  const attachments=[];
  for(const message of thread.messages) for(const attachment of message.attachments??[]) {
    const bytes=await thread.readFile(attachment.path);
    if(!bytes) throw Error("Missing attachment");
    attachments.push({name:attachment.name,mimeType:attachment.mimeType,bytes:Buffer.from(bytes).toString("base64")});
  }
  console.log(JSON.stringify({packageId:source.id,status:thread.data.status,messages:thread.messages,attachments,observations}));
} finally { await rm(dir,{recursive:true,force:true}); }
