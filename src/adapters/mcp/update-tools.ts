import type { SupervisorConfig } from "../../server/daemon-update-supervisor.js";
import { randomBytes } from "node:crypto";
import { UPDATE_NONCE, updateProof, verifyUpdateProof } from "../../server/daemon-update-auth.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const requestId = { type: "string", minLength: 8, maxLength: 128 };
const tools = [
  { name: "questboard_check_update", description: "Check the signed official update against the local supervisor's accepted version.",
    inputSchema: {type:"object",properties:{},additionalProperties:false}, annotations:{readOnlyHint:true} },
  { name: "questboard_update", description: "Request an official signed update using the locally authorized standalone supervisor. Retain the requestId for status and exact retries.",
    inputSchema: {type:"object",properties:{requestId},required:["requestId"],additionalProperties:false},annotations:{readOnlyHint:false} },
  { name: "questboard_update_status", description: "Read the durable update receipt and verified running version, including during daemon restart.",
    inputSchema: {type:"object",properties:{requestId},additionalProperties:false},annotations:{readOnlyHint:true} },
];
const routes: ReadonlyMap<string,string> = new Map([
  ["questboard_check_update","/check"],["questboard_update","/update"],["questboard_update_status","/status"],
]);
async function boundedText(response:Response,maxBytes:number):Promise<string>{
  if(!response.body)throw Error("update_control_unavailable");
  const reader=response.body.getReader();
  const parts:Buffer[]=[];
  let total=0;
  try{
    for(;;){
      const next=await reader.read();
      if(next.done)break;
      total+=next.value.byteLength;
      if(total>maxBytes)throw Error("update_control_unavailable");
      parts.push(Buffer.from(next.value));
    }
    return Buffer.concat(parts).toString("utf8");
  }finally{await reader.cancel().catch(()=>{});}
}
export class LocalUpdateTools {
  readonly #config: Pick<SupervisorConfig,"controlPort"|"controlKey">;
  constructor(config: Pick<SupervisorConfig,"controlPort"|"controlKey">) {
    this.#config={controlPort:config.controlPort,controlKey:config.controlKey};
  }
  appendCatalog(response:unknown):unknown {
    if(!response||typeof response!=="object")return response;
    const envelope=response as {result?:{tools?:unknown;nextCursor?:unknown}};
    if(!Array.isArray(envelope.result?.tools)||envelope.result.nextCursor)return response;
    const existing=envelope.result.tools;
    return {...envelope,result:{...envelope.result,tools:[...existing,...tools.filter(t=>!existing.some(x=>x?.name===t.name))]}};
  }
  async handle(message:unknown,negotiated:boolean):Promise<unknown|undefined> {
    if(!message||typeof message!=="object"||Array.isArray(message))return undefined;
    const m=message as {jsonrpc?:unknown;id?:unknown;method?:unknown;params?:{name?:unknown;arguments?:unknown}};
    if(m.method!=="tools/call"||typeof m.params?.name!=="string")return undefined;
    const route=routes.get(m.params.name);
    if(!route)return undefined;
    const args=m.params.arguments??{};
    const reply=(value:unknown,isError=false)=>({jsonrpc:"2.0",id:m.id??null,result:{
      ...(isError?{isError:true}:{}),content:[{type:"text",text:JSON.stringify(value)}],structuredContent:value}});
    // Never send an unauthenticated notification or caller-supplied credential.
    if(!negotiated||m.jsonrpc!=="2.0"||(typeof m.id!=="number"&&typeof m.id!=="string")
      || !args||typeof args!=="object"||Array.isArray(args))return reply({error:"update_invalid_request"},true);
    const input=args as Record<string,unknown>;
    if(Object.keys(input).some(k=>k!=="requestId")
      || (input.requestId!==undefined&&(typeof input.requestId!=="string"||!ID.test(input.requestId)))
      || (route==="/update"&&typeof input.requestId!=="string")
      || (route==="/check"&&Object.keys(input).length))return reply({error:"update_invalid_request"},true);
    try{
      const base="http://127.0.0.1:"+this.#config.controlPort;
      const clientNonce=randomBytes(32).toString("hex");
      const challenge=await fetch(base+"/challenge",{method:"POST",headers:{"x-qb-update-client-nonce":clientNonce},redirect:"error",signal:AbortSignal.timeout(5_000)});
      if(!challenge.ok)throw Error("update_control_unavailable");
      const {nonce,proof}=JSON.parse(await boundedText(challenge,1024)) as {nonce?:unknown;proof?:unknown};
      if(typeof nonce!=="string"||!UPDATE_NONCE.test(nonce)||
        !verifyUpdateProof(updateProof(this.#config.controlKey,"challenge",nonce,"",clientNonce),proof))throw Error("update_control_untrusted");
      const raw=JSON.stringify(input);
      const response=await fetch(base+route,{
        method:"POST",headers:{"x-qb-update-nonce":nonce,"x-qb-update-proof":updateProof(this.#config.controlKey,"request",nonce,route,raw),"content-type":"application/json"},
        body:raw,redirect:"error",signal:AbortSignal.timeout(35_000),
      });
      const payload=await boundedText(response,64*1024);
      if(!verifyUpdateProof(updateProof(this.#config.controlKey,"response",nonce,route,String(response.status)+"\n"+payload),response.headers.get("x-qb-update-proof")))throw Error("update_control_untrusted");
      const value=JSON.parse(payload) as unknown;
      return reply(value,!response.ok);
    }catch{return reply({error:"update_control_unavailable"},true);}
  }
}
