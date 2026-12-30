// Fixed synthetic transport, never contacting the real provider.
export const input = "Make one blue dot move slowly to the right, once.";
export const key = "synthetic-external-agent-key";
export const model = "claude-fable-5-2";
export const finalText = "Synthetic dot animation ready.";
export const animation = {
  name: "dot", title: "Moving dot", width: 200, height: 100, loop: false,
  shapes: [{ id: "dot", type: "circle", x: 40, y: 50, r: 12, fill: "#0969da" }],
  steps: [{ targets: ["dot"], to: { x: 140 }, duration: 1000, ease: "inOutSine" }],
};

// Self-contained function usable in both a Node fetch stub and a separate
// workerd network-only fixture. All other outbound requests fail closed.
export async function syntheticAnthropic(req, settings, observations) {
  const url = new URL(req.url);
  if (url.origin !== "https://api.anthropic.com" || url.pathname !== "/v1/messages" ||
      req.method !== "POST" || req.headers.get("x-api-key") !== settings.key) {
    observations.push({ rejected: true, origin: url.origin, path: url.pathname });
    return new Response("Unexpected synthetic provider request", { status: 400 });
  }
  const body = await req.json();
  observations.push({ model: body.model, stream: body.stream, tools: body.tools?.map(t => t.name),
    messages: body.messages, system: body.system });
  const resultBlocks = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === "tool_result") : []);
  if (body.model !== settings.model || !body.tools?.some(t => t.name === "motion_reference") ||
      !body.tools?.some(t => t.name === "create_animation") || resultBlocks.length > 2)
    return new Response("Wrong synthetic message shape", {status:400});
  const result = resultBlocks.at(-1), step = resultBlocks.length;
  if (step && (result.tool_use_id !== ["toolu_ref", "toolu_animation"][step-1] || result.is_error))
    return new Response("Wrong synthetic tool result", {status:400});
  const content = step === 0 ? [{type:"tool_use",id:"toolu_ref",name:"motion_reference",input:{}}] :
    step === 1 ? [{type:"tool_use",id:"toolu_animation",name:"create_animation",input:settings.animation}] :
    [{type:"text",text:settings.finalText}];
  const message = {id:"msg_fixture_"+step,type:"message",role:"assistant",model:settings.model,content,
    stop_reason:step < 2 ? "tool_use" : "end_turn",stop_sequence:null,
    usage:{input_tokens:100,output_tokens:10}};
  if (!body.stream) return Response.json(message);
  const events=[{type:"message_start",message:{...message,content:[],stop_reason:null,usage:{input_tokens:100,output_tokens:0}}}];
  for (const [index,block] of content.entries()) {
    events.push({type:"content_block_start",index,content_block:block.type==="tool_use"?{...block,input:{}}:{...block,text:""}});
    events.push({type:"content_block_delta",index,delta:block.type==="tool_use"?
      {type:"input_json_delta",partial_json:JSON.stringify(block.input)}:{type:"text_delta",text:block.text}});
    events.push({type:"content_block_stop",index});
  }
  events.push({type:"message_delta",delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:10}},
    {type:"message_stop"});
  return new Response(events.map(e=>"event: "+e.type+"\ndata: "+JSON.stringify(e)+"\n\n").join(""),
    {headers:{"content-type":"text/event-stream"}});
}
