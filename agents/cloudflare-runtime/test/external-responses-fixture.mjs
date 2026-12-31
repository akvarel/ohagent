// Fixed synthetic data and transport. No request may leave the test.
export const responsesSettings = {
  packageId: "@ohagent/responses-portability-fixture", agent: "responses_probe",
  tree: "external-responses", key: "synthetic-responses-key",
  model: "gpt-6-sol", input: "Synthetic receipt, 21 minor units times 4.",
  image: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=",
  finalText: "Synthetic total: 84. Pārbaudīts.", nextText: "Synthetic receipt checked again.",
  accountSecret: "synthetic-account-header-secret",
  opaque: "synthetic-opaque-reasoning-token", rotatedKey: "synthetic-responses-rotated"
};
export async function syntheticResponses(req, settings, observations) {
  const url = new URL(req.url);
  if (url.origin !== "https://openai-fixture.invalid" || url.pathname !== "/v1/responses" ||
      req.method !== "POST" || ![settings.key,settings.rotatedKey].some(key=>req.headers.get("authorization")==="Bearer "+key) ||
      req.headers.get("x-fixture-profile") !== "fixture-header" || req.headers.get("x-fixture-fixed") !== "fixed" ||
      req.headers.get("x-fixture-account") !== settings.accountSecret || req.headers.has("x-fixture-optional")) {
    observations.push({ rejected: true, origin: url.origin, path: url.pathname });
    return new Response("Unexpected synthetic provider request", { status: 400 });
  }
  const transport = req.headers.get("x-fixture-transport");
  const route = req.headers.get("x-fixture-route");
  if (settings.transport && (!transport || !route || observations.some(b=>b.transport===transport))) {
    observations.push({rejected:true, transport, route});
    return new Response("Missing or repeated request transport", {status:400});
  }
  const b = await req.json();
  observations.push({...b, ...(settings.transport?{transport,route}:{}), authVariant:req.headers.get("authorization")==="Bearer "+settings.rotatedKey?"rotated":"original"});
  const noToolFirst = settings.requireRetry && observations.length === 1;
  const items = b.input ?? [];
  const outputs = items.filter(item => item.type === "function_call_output");
  const isFollowup = b.instructions === "Direct transport receipt probe." || items.some(item => item.role === "user" && item.content?.some(part => part.text === "Check again."));
  if (b.model !== settings.model || b.store !== false || b.reasoning?.effort !== "low" ||
      !b.tools?.some(t=>t.type === "function" && t.name === "calculate_minor" && t.strict === true)) {
    return new Response("Wrong synthetic request shape", { status: 400 });
  }
  const nestedRequest = b.instructions === "Nested receipt probe.";
  const nestedRun = settings.terminal === "nested-echo";
  const secretDiagnostic = "Synthetic provider diagnostic: " + req.headers.get("authorization") + " account=" + req.headers.get("x-fixture-account") + " public-marker";
  if ((settings.terminal === "auth-echo" && !isFollowup) || (nestedRun && nestedRequest && !b.stream)) {
    return Response.json({error:{message:secretDiagnostic,type:"invalid_request_error",code:"invalid_api_key"}},{status:401});
  }
  const call = { type: "function_call", id: "fc_synthetic", call_id: "call_synthetic", name: nestedRun && !nestedRequest ? "nested_receipt" : "calculate_minor",
    arguments: nestedRun && !nestedRequest ? "{}" : '{"unit":21,"count":4}', status: "completed" };
  const reasoning = { type: "reasoning", id: "rs_synthetic", summary: [{type:"summary_text",text:"Synthetic arithmetic."}],
    encrypted_content: settings.opaque };
  const finalReasoning = { type: "reasoning", id: "rs_final", summary: [{type:"summary_text",text:"Synthetic final reasoning."}],
    encrypted_content: settings.opaque+"-final" };
  const message = { type: "message", id: "msg_synthetic", status: "completed", role: "assistant",
    content: [{type:"output_text",text:isFollowup?settings.nextText:settings.finalText,annotations:[]}] };
  const response = { id: "resp_synthetic_"+(isFollowup?"followup":outputs.length), object:"response", created_at:1,
    model:settings.model,status:"completed",output:isFollowup || noToolFirst ? [message] : outputs.length ? [finalReasoning,message] : [reasoning,call],
    usage:{input_tokens:100,output_tokens:10,total_tokens:110,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:2}} };
  const terminal = !outputs.length && !isFollowup ? (nestedRun ? (nestedRequest ? "stream-echo" : undefined) : settings.terminal) : undefined;
  const incomplete = terminal === "incomplete" || terminal === "filtered";
  const terminalResponse = incomplete ? {...response, status:"incomplete", incomplete_details:{reason:terminal === "filtered" ? "content_filter" : "max_output_tokens"}} :
    terminal === "failed" || terminal === "stream-echo" ? {...response,status:"failed",error:{code:"server_error",message:terminal === "stream-echo" ? secretDiagnostic : "Synthetic failed response"}} : response;
  if (!b.stream) return Response.json(terminalResponse);
  const events = [{type:"response.created",response:{...response,status:"in_progress",output:[]}}];
  if (!outputs.length && !isFollowup && !noToolFirst) {
    events.push({type:"response.reasoning.delta",item_id:reasoning.id,delta:"Synthetic arithmetic."},
      {type:"response.output_item.added",output_index:1,item:{...call,arguments:"",status:"in_progress"}},
      {type:"response.function_call_arguments.delta",item_id:call.id,output_index:1,delta:call.arguments.slice(0,11)},
      {type:"response.function_call_arguments.delta",item_id:call.id,output_index:1,delta:call.arguments.slice(11)},
      {type:"response.function_call_arguments.done",item_id:call.id,output_index:1,arguments:call.arguments},
      {type:"response.output_item.done",output_index:1,item:call});
  } else {
    const text=message.content[0].text;
    if (!isFollowup && !noToolFirst) events.push({type:"response.reasoning.delta",item_id:finalReasoning.id,delta:"Synthetic final reasoning."});
    events.push({type:"response.output_item.added",output_index:0,item:{...message,content:[],status:"in_progress"}},
      {type:"response.output_text.delta",item_id:message.id,output_index:0,content_index:0,delta:text.slice(0,10)},
      {type:"response.output_text.delta",item_id:message.id,output_index:0,content_index:0,delta:text.slice(10)},
      {type:"response.output_text.done",item_id:message.id,output_index:0,content_index:0,text},
      {type:"response.output_item.done",output_index:0,item:message});
  }
  if (terminal !== "eof") events.push({type:incomplete ? "response.incomplete" : terminal === "failed" || terminal === "stream-echo" ? "response.failed" : "response.completed",response:terminalResponse});
  const bytes=new TextEncoder().encode(events.map((e,i)=>"event: "+e.type+"\ndata: "+JSON.stringify({...e,sequence_number:i})+"\n\n").join(""));
  // Deliberately separate network reads inside an SSE field and in the middle
  // of a UTF-8 character. SSE event boundaries remain independent of bytes.
  const cuts=[9];
  const multibyte=bytes.findIndex((byte,index)=>byte===0xc4 && bytes[index+1]===0x81);
  if (multibyte>=0) cuts.push(multibyte+1);
  let offset=0;
  const stream=new ReadableStream({async pull(controller){
    const next=cuts.shift()??bytes.length;
    await new Promise(resolve=>setTimeout(resolve,2));
    controller.enqueue(bytes.slice(offset,next));
    offset=next;
    if(offset===bytes.length) controller.close();
  }});
  return new Response(stream,{headers:{"content-type":"text/event-stream"}});
}
