import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { QuestBoardDaemonClient } from "../src/adapters/daemon-client.js";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { clientReadTimeoutError, snapshotSizeErrorFromReply, workerHeapError, workerTimeoutError } from "../src/application/code-map-resource-error.js";
import { isolatedWorkerExit } from "../src/server/code-map-isolated-env.js";

test("resource diagnostics have fixed codes, bounded recommendations and no arbitrary stderr",()=>{
  const heap=workerHeapError("read",512,20,null,"SIGABRT").diagnostic;
  assert.equal(heap.code,"read_worker_heap_exhausted");
  assert.equal(heap.recommendedValue,768);
  assert.equal(workerHeapError("read",4096,20,1,null).diagnostic.recommendedValue,undefined);
  assert.equal(workerTimeoutError("refresh",240000,240005).diagnostic.recommendedValue,360008);
  assert.equal(workerTimeoutError("refresh",1800000,1800005).diagnostic.recommendedValue,undefined);
  assert.equal(workerTimeoutError("read",20000,20000).diagnostic.environmentVariable,"QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS");
  const clientDeadline = clientReadTimeoutError(1000,1002).diagnostic;
  assert.equal(clientDeadline.code,"code_map_client_request_timeout");
  assert.equal(clientDeadline.environmentVariable,"QUESTBOARD_DAEMON_REQUEST_TIMEOUT_MS");
  assert.equal(clientDeadline.currentValue,1000);
  assert.equal(clientDeadline.elapsedMs,1002);
  assert.equal(clientDeadline.recommendedValue,30000);
  assert.equal(clientReadTimeoutError(135000,135000).diagnostic.recommendedValue,undefined);
  assert.equal(snapshotSizeErrorFromReply({code:"snapshot_size_limit_exceeded",currentValue:16,snapshotBytes:16*1048576}),undefined);
  assert.equal(snapshotSizeErrorFromReply({code:"snapshot_size_limit_exceeded",currentValue:1,snapshotBytes:1e9}),undefined);
  const reconstructed=snapshotSizeErrorFromReply({code:"snapshot_size_limit_exceeded",currentValue:16,snapshotBytes:20*1048576,message:"untrusted"});
  assert.equal(reconstructed?.diagnostic.recommendedValue,25);
  assert.doesNotMatch(reconstructed!.message,/untrusted/);
  assert.doesNotMatch(isolatedWorkerExit("read",1,null,"private path").message,/private path/);
});
async function freePort():Promise<number>{
  const s=createServer();await new Promise<void>((ok,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",()=>ok());});
  const address=s.address() as AddressInfo;await new Promise<void>(ok=>s.close(()=>ok()));return address.port;
}

test("real daemon: snapshot warning, read heap exhaustion, timeout and durable refresh receipt", {timeout:90000},async()=>{
  const temp=realpathSync(mkdtempSync(join(tmpdir(),"qb-rev6-resources-")));
  const root=join(temp,"project"),storage=join(temp,"storage");
  const repoPath=join(temp,"test.sqlite"),identity=join(temp,"identity.json");
  mkdirSync(root);mkdirSync(join(root,"src"));
  writeFileSync(join(root,"src","Good.php"),"<?php class Good {}");
  // Deliberately unavailable explicit provider keeps this fixture file-only.
  const env:NodeJS.ProcessEnv={...process.env,QUESTBOARD_CODE_MAP:"1",QUESTBOARD_CODE_MAP_PROVIDER:"scip-php",
    QUESTBOARD_CODE_MAP_PROVIDERS:"scip-php",QUESTBOARD_SCIP_PHP_EXECUTABLE:join(temp,"not-installed"),
    QUESTBOARD_CODE_MAP_STORAGE_ROOT:storage,QUESTBOARD_DB_PATH:repoPath,QUESTBOARD_IDENTITY_PATH:identity,
    QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB:"128",QUESTBOARD_HOST:"127.0.0.1",QUESTBOARD_TAILNET:"0",
    QUESTBOARD_CONCURRENCY_LOG:"0",QUESTBOARD_CODE_MAP_ISOLATED_REFRESH:"1",QUESTBOARD_CODE_MAP_ISOLATED_READ:"1"};
  const port=await freePort(),base="http://127.0.0.1:"+port;
  let child:ChildProcess|undefined,stderr="";
  const client=new QuestBoardDaemonClient(base);
  let id=0;
  async function rpc(name:string,args:object):Promise<any>{
    const response=await client.forwardMcp("rev6-resource-fixture",{jsonrpc:"2.0",id:++id,method:"tools/call",params:{name,arguments:args}}) as any;
    return response.result;
  }
  async function call(name:string,args:object):Promise<any>{
    const result=await rpc(name,args);assert.equal(result.isError,undefined,JSON.stringify(result));return result.structuredContent;
  }
  async function launch(overrides:NodeJS.ProcessEnv={}){
    stderr="";
    child=spawn(process.execPath,["dist/src/server/main.js"],{env:{...env,QUESTBOARD_PORT:String(port),...overrides},stdio:["ignore","ignore","pipe"]});
    child.stderr?.on("data",chunk=>{stderr=(stderr+chunk).slice(-4000);});
    for(let i=0;i<250;i++){
      if(child.exitCode!==null)assert.fail("daemon exited: "+stderr);
      try{if((await fetch(base+"/health")).ok)break;}catch{}
      if(i===249)assert.fail("daemon health unavailable: "+stderr);
      await delay(25);
    }
    await client.forwardMcp("rev6-resource-fixture",{jsonrpc:"2.0",id:++id,method:"initialize",params:{protocolVersion:"2025-06-18"}});
  }
  async function stop(){
    if(!child||child.exitCode!==null||child.signalCode!==null)return;
    const exited=once(child,"exit");child.kill("SIGTERM");await exited;child=undefined;
  }
  async function refresh(projectId:string){
    await call("questboard_refresh_code_map",{projectId});
    for(let i=0;i<300;i++){
      const {refresh}=await call("questboard_get_code_map_refresh_status",{projectId});
      if(refresh.state!=="running")return refresh;
      await delay(30);
    }
    assert.fail("refresh did not finish");
  }
  try{
    await launch();
    const {project}=await call("questboard_create_project",{name:"Resource fixture",rootPath:root,actor:{id:"agent:resources-test",provider:"test"}});
    const projectId=project.id;
    assert.equal((await refresh(projectId)).state,"succeeded");
    const snapshot=join(storage,"snapshots",createHash("sha256").update(projectId).digest("hex"),"snapshot.json");
    const original=readFileSync(snapshot,"utf8");
    await stop();
    // Whitespace is legal JSON, leaves exact graph digest unchanged, and
    // gives a real on-disk size just over the 80% threshold.
    const nearBytes=Math.ceil(16*1048576*0.81);
    writeFileSync(snapshot,original+" ".repeat(nearBytes-Buffer.byteLength(original)));
    await launch({QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB:"16"});
    const {codeMap}=await call("questboard_get_code_map_status",{projectId});
    assert.equal(codeMap.snapshotSize.bytes,statSync(snapshot).size);
    assert.equal(codeMap.snapshotSize.warning,"snapshot_near_size_limit");
    assert.equal(codeMap.snapshotSize.usagePercent,81);
    const httpStatus=await fetch(base+"/projects/"+projectId+"/code-map/status");
    assert.equal(httpStatus.status,200);
    assert.deepEqual((await httpStatus.json() as any).codeMap.snapshotSize,codeMap.snapshotSize);
    await stop();
    const args={projectId,operation:"find_nodes",query:"Good.php"};
    writeFileSync(snapshot,original+" ".repeat(16*1048576+1-Buffer.byteLength(original)));
    await launch({QUESTBOARD_CODE_MAP_MAX_SNAPSHOT_MIB:"16"});
    const over=await rpc("questboard_query_code_map",args);
    assert.equal(over.isError,true,JSON.stringify(over));
    assert.equal(over.structuredContent.error.code,"snapshot_size_limit_exceeded");
    assert.equal(over.structuredContent.error.snapshotBytes,16*1048576+1);
    assert.equal(over.structuredContent.error.currentValue,16);
    assert.equal(over.structuredContent.error.recommendedValue,21);
    const overStatus=await call("questboard_get_code_map_status",{projectId});
    assert.equal(overStatus.codeMap.indexed,null);
    assert.equal(overStatus.codeMap.snapshotSize.warning,"snapshot_size_limit_exceeded");
    assert.equal(overStatus.codeMap.snapshotReadError.code,"snapshot_size_limit_exceeded");
    await stop();
    // A bounded, deliberately oversized JSON payload forces actual V8 old
    // space exhaustion in the isolated reader (not the daemon or test host).
    // The additional field is outside the graph digest, so the fixture
    // remains a valid envelope; readFile/JSON.parse alone exceed 64 MiB.
    const padded=JSON.parse(original);
    padded.testPadding=Array.from({length:850000},(_,i)=>({value:"fixture-"+i+"-".padEnd(34,"x")}));
    writeFileSync(snapshot,JSON.stringify(padded));
    assert.ok(statSync(snapshot).size<128*1048576);
    await launch({QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB:"64"});
    // A cold MCP read may report pending before the worker's terminal diagnostic.
    // Retry only that interim response, with the same session, tool and arguments.
    const heapReadDeadline=AbortSignal.timeout(20_000);
    let oom;
    do {
      heapReadDeadline.throwIfAborted();
      oom=await rpc("questboard_query_code_map",args);
      heapReadDeadline.throwIfAborted();
      if (oom?.isError!==true || oom.structuredContent?.error?.code!=="code_map_read_pending") break;
      await delay(1000,undefined,{signal:heapReadDeadline});
    } while (true);
    assert.equal(oom.isError,true,JSON.stringify(oom));
    const diagnostic=oom.structuredContent.error;
    assert.equal(diagnostic.code,"read_worker_heap_exhausted");
    assert.equal(diagnostic.currentValue,64);
    assert.equal(diagnostic.recommendedValue,96);
    assert.equal(diagnostic.environmentVariable,"QUESTBOARD_CODE_MAP_ISOLATED_READ_HEAP_MIB");
    assert.ok(diagnostic.elapsedMs>=0);
    const query=await fetch(base+"/projects/"+projectId+"/code-map/query",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(args)});
    assert.equal(query.status,503);
    const httpError=(await query.json() as any).error;
    assert.equal(httpError.code,diagnostic.code);
    assert.equal(httpError.environmentVariable,diagnostic.environmentVariable);
    const oomStatus=await call("questboard_get_code_map_status",{projectId});
    assert.equal(oomStatus.codeMap.indexed,null);
    assert.equal(oomStatus.codeMap.snapshotReadError.code,"read_worker_heap_exhausted");
    assert.equal(oomStatus.codeMap.snapshotSize.bytes,statSync(snapshot).size);
    const degradedHttp=await fetch(base+"/projects/"+projectId+"/code-map/status");
    assert.equal(degradedHttp.status,200);
    assert.equal((await degradedHttp.json() as any).codeMap.snapshotReadError.code,"read_worker_heap_exhausted");
    assert.equal((await fetch(base+"/health")).status,200);
    console.log("actual isolated OOM",JSON.stringify(diagnostic));
    await stop();
    // Restored tiny snapshot; a short actual refresh deadline must leave
    // the snapshot byte-for-byte unchanged and persist its typed receipt.
    writeFileSync(snapshot,original);
    await launch({QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS:"100",QUESTBOARD_CODE_MAP_ISOLATED_READ_TIMEOUT_MS:"100"});
    const timed=await refresh(projectId);
    assert.equal(timed.state,"failed",JSON.stringify(timed));
    assert.equal(timed.error.code,"refresh_worker_timeout");
    assert.equal(timed.error.currentValue,100);
    assert.ok(timed.error.elapsedMs>=90);
    assert.ok(timed.error.recommendedValue>100);
    assert.equal(timed.error.environmentVariable,"QUESTBOARD_CODE_MAP_ISOLATED_REFRESH_TIMEOUT_MS");
    assert.equal(readFileSync(snapshot,"utf8"),original);
    await stop();
    await launch();
    const again=await call("questboard_get_code_map_refresh_status",{projectId});
    assert.deepEqual(again.refresh.error,timed.error);
    assert.equal(again.refresh.lastGoodSnapshotAvailable,true);
    console.log("actual refresh deadline",JSON.stringify(timed.error));
  }finally{await stop();rmSync(temp,{recursive:true,force:true});}
});
