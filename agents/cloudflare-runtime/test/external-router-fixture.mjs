// Serialized into the isolated Miniflare outbound service. No network fallback.
export async function syntheticRouter(req,settings,observations) {
  const url=new URL(req.url);
  const auth=req.headers.get("authorization");
  const reject=()=>{
    observations.push({kind:"rejected",method:req.method,path:url.pathname});
    return new Response("Unexpected fixture request",{status:400});
  };
  if(req.url==="https://openrouter.ai/api/v1/models"&&req.method==="GET"&&!auth){
    observations.push({kind:"catalog"});
    return Response.json({data:[{id:settings.model,pricing:{
      prompt:"0.000002",completion:"0.000008",input_cache_read:"0.0000005"}}]});
  }
  if(url.origin!=="https://router-fixture.invalid")return reject();
  const responses=settings.router==="responses";
  const model=settings.model;
  const n=observations.filter(o=>o.kind==="inference").length;
  const generation=i=>"gen/"+settings.router+"+"+i+"?test&case=1";
  if(req.method==="GET"&&url.pathname==="/v1/generation"){
    const id=url.searchParams.get("id");
    const i=observations.find(o=>o.kind==="inference"&&o.id===id)?.index;
    if(!i||url.search!=="?id="+encodeURIComponent(generation(i))||
        auth!=="Bearer "+(i===1?settings.key:settings.rotatedKey))return reject();
    const retry=i===1&&!observations.some(o=>o.kind==="lookup"&&o.id===id);
    observations.push({kind:"lookup",id,retry});
    if(i===4)return new Response("Metadata temporarily unavailable",{status:503});
    if(retry)return new Response("Not yet available",{status:404});
    return Response.json({data:{id,model,provider_name:"serving-lab-"+i,
      native_tokens_prompt:100+i,native_tokens_completion:10+i,latency:30+i,
      ...(i===1?{total_cost:0.0042}:i===2?{total_cost:0}:{})}});
  }
  if(req.method!=="POST"||url.pathname!==(responses?"/v1/responses":"/v1/chat/completions")||
    url.search||n>=4||auth!=="Bearer "+(n===0?settings.key:settings.rotatedKey))return reject();
  const b=await req.json();
  const index=n+1, id=generation(index), text="Synthetic answer "+index;
  if(b.model!==model||Boolean(b.stream)!==(index===1)||
    !JSON.stringify(responses?b.input:b.messages).includes("Synthetic turn "+index)||
    !responses&&b.stream&&b.stream_options?.include_usage!==true)return reject();
  observations.push({kind:"inference",id,index,stream:!!b.stream});
  const base={id,model,provider:"wire-lab",created:1};
  const usage={total_tokens:50+index,...(responses?{input_tokens:40,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0},output_tokens:10+index}:
    {prompt_tokens:40,completion_tokens:10+index})};
  const payload=responses?{...base,object:"response",created_at:1,status:"completed",usage,completed_at:2,error:null,incomplete_details:null,
    temperature:null,top_p:null,presence_penalty:null,frequency_penalty:null,metadata:null,tools:[],tool_choice:"none",parallel_tool_calls:false,
    output:[{id:"msg_fixture",type:"message",role:"assistant",status:"completed",
      content:[{type:"output_text",text,annotations:[]}]}]}:
    {...base,object:"chat.completion",usage,choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content:text}}]};
  if(!b.stream)return Response.json(payload);
  const events=responses?[{type:"response.output_text.delta",delta:text},{type:"response.completed",response:payload}]:
    [{...base,choices:[{index:0,delta:{role:"assistant",content:text},finish_reason:null}]},
     {...base,choices:[{index:0,delta:{},finish_reason:"stop"}]},
     {...base,choices:[],usage}];
  return new Response(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join("")+"data: [DONE]\n\n",
    {headers:{"content-type":"text/event-stream"}});
}
