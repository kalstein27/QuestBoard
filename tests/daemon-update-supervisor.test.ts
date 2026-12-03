import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LocalUpdateTools } from "../src/adapters/mcp/update-tools.js";
import { runQuestBoardMcpProxyStdio } from "../src/adapters/mcp/mcp-proxy.js";
import { QuestBoardDaemonClient } from "../src/adapters/daemon-client.js";
import { SupervisorRequestGate } from "../src/server/daemon-supervised-child.js";
import { atomicWriteUpdateJournal, readUpdateJournal, UpdateLifecycle, createUpdateControlServer, startSupervisedDaemon, databaseFingerprint, type OwnedDaemon, type SupervisorConfig } from "../src/server/daemon-update-supervisor.js";
import { pinQuestBoardDaemonIdentity, QUESTBOARD_DAEMON_PROTOCOL } from "../src/server/daemon-identity.js";
import { SqliteQuestBoardRepository } from "../src/storage/sqlite/sqlite-quest-board-repository.js";

const old={sequence:1,commit:"1".repeat(40),directory:resolve("old-fixture")};
const next={sequence:2,commit:"2".repeat(40),directory:resolve("next-fixture")};
async function until(predicate:()=>boolean):Promise<void>{
  for(let i=0;i<400;i++){if(predicate())return;await delay(25);}
  assert.fail("timed out waiting for lifecycle");
}
async function freePort():Promise<number>{
  const s=createServer();
  await new Promise<void>((ok,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",()=>ok());});
  const address=s.address();assert.ok(address&&typeof address!=="string");
  await new Promise<void>((ok,reject)=>s.close(e=>e?reject(e):ok()));
  return address.port;
}
test("supervised admission denies startup and drain preserves active requests or indexing",()=>{
  const g=new SupervisorRequestGate();
  assert.equal(g.begin(),undefined);
  g.activate();
  const release=g.begin();assert.ok(release);
  assert.equal(g.drain(()=>false),false);
  release();release();
  assert.equal(g.drain(()=>true),false);
  assert.equal(g.drain(()=>false),true);
  assert.equal(g.begin(),undefined);
});
test("lifecycle persists receipts and high-water; busy, startup rollback and uncertain publication are separate",async()=>{
  for(const mode of ["success","busy","startup","database","activation","drain-uncertain"]){
    const events:string[]=[];
    const journal={installed:{...old},highWater:1,receipts:[] as ConstructorParameters<typeof UpdateLifecycle>[0]["receipts"]};
    let fingerprintCalls=0, starts=0, prepares=0;
    const lifecycle=new UpdateLifecycle(journal,()=>{events.push("persist:"+journal.receipts.at(-1)?.phase);},{
      prepare:async()=>{prepares++;return next;},
      check:async()=>next,
      start:async(version)=>{
        starts++;events.push("start:"+version.sequence);
        if(version.sequence===2&&["startup","database"].includes(mode))throw Error("update_start_failed");
        let exited=false;
        const child:OwnedDaemon={
          get exited(){return exited;},
          activate:async()=>{events.push("activate:"+version.sequence);if(version.sequence===2&&mode==="activation")throw Error("update_health_failed");},
          drain:async()=>{events.push("drain:"+version.sequence);if(mode==="drain-uncertain")throw Error("update_child_timeout");
            if(mode==="busy")return false;exited=true;return true;},
        };
        return child;
      },
      fingerprint:async()=>mode==="database"&&fingerprintCalls++>0?"changed":"same",
    });
    await lifecycle.start();
    lifecycle.request("request-fixture-01");
    assert.equal(lifecycle.request("request-fixture-01").phase,"preparing");
    assert.throws(()=>lifecycle.request("request-fixture-02"),/update_unavailable/);
    await until(()=>!lifecycle.busy);
    const receipt=journal.receipts[0]!;
    assert.equal(prepares,1);
    assert.deepEqual(lifecycle.request("request-fixture-01"),receipt);
    if(mode==="success"){
      assert.equal(receipt.phase,"succeeded");
      assert.equal(journal.installed.commit,next.commit);
      assert.equal(journal.highWater,2);
      assert.ok(events.indexOf("persist:activating")<events.indexOf("activate:2"));
    }else if(mode==="busy"){
      assert.equal(receipt.phase,"failed");assert.equal(receipt.error,"update_daemon_busy");
      assert.equal(starts,1);assert.equal(journal.highWater,1);
    }else if(mode==="startup"){
      assert.equal(receipt.phase,"failed");
      assert.equal(journal.installed.commit,old.commit);
      assert.equal(journal.highWater,2);assert.equal(starts,3);
      assert.equal(lifecycle.recoveryRequired,false);
    }else{
      assert.equal(receipt.phase,"recovery_required");assert.equal(lifecycle.recoveryRequired,true);
      assert.throws(()=>lifecycle.request("request-fixture-03"),/update_unavailable/);
      assert.ok(starts<=2);
    }
  }
});
test("journal reload retains successful version and rejects interrupted or recovery-required state",()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"qb-update-journal-")));
  try{
    const releases=join(root,"releases");mkdirSync(releases,{mode:0o700});
    const initial={...old,directory:join(root,"initial")};
    const staged={...next,directory:join(releases,"release-1")};
    const path=join(root,"journal.json");
    const j=readUpdateJournal(path,initial,releases);
    j.installed=staged;j.highWater=2;
    j.receipts.push({requestId:"request-journal-01",phase:"succeeded"});
    atomicWriteUpdateJournal(path,j);
    assert.deepEqual(readUpdateJournal(path,initial,releases),j);
    j.receipts[0]!.phase="activating";atomicWriteUpdateJournal(path,j);
    assert.throws(()=>readUpdateJournal(path,initial,releases),/update_journal_requires_operator_recovery/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test("authenticated MCP local control: rejects spoofed normal headers, arbitrary arguments and unauthorized calls",async()=>{
  const port=await freePort(), key=randomBytes(32).toString("hex");
  let prepared=0;
  const lifecycle=new UpdateLifecycle({installed:old,highWater:1,receipts:[]},()=>{},{
    prepare:async()=>{prepared++;throw Error("update_test_failure");},
    check:async()=>next,start:async()=>({exited:false,activate:async()=>{},drain:async()=>true}),fingerprint:async()=>"same",
  });
  await lifecycle.start();
  const server=createUpdateControlServer({controlKey:key,controlPort:port},lifecycle);
  await new Promise<void>(ok=>server.listen(port,"127.0.0.1",()=>ok()));
  try{
    const url="http://127.0.0.1:"+port;
    const denied=await fetch(url+"/update",{method:"POST",headers:{"x-questboard-daemon-client":"1"},body:"{}"});
    assert.equal(denied.status,403);
    const spoof=await fetch(url+"/update",{method:"POST",headers:{authorization:"Bearer "+"0".repeat(64)},body:"{}"});
    assert.equal(spoof.status,403);
    const tools=new LocalUpdateTools({controlPort:port,controlKey:key});
    const message=(name:string,args:object)=>({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
    const call=message("questboard_update",{requestId:"request-control-01"});
    const unauthorized=await tools.handle(call,false) as {result:{isError?:boolean}};
    assert.equal(unauthorized.result.isError,true);
    const malicious=await tools.handle(message("questboard_update",{requestId:"request-control-01",command:"arbitrary"}),true) as {result:{isError?:boolean}};
    assert.equal(malicious.result.isError,true);
    assert.equal(prepared,0);
    const accepted=await tools.handle(call,true) as {result:{structuredContent:{requestId:string}}};
    assert.equal(accepted.result.structuredContent.requestId,"request-control-01");
    await until(()=>!lifecycle.busy);
    await tools.handle(call,true);assert.equal(prepared,1);
    const status=await tools.handle(message("questboard_update_status",{requestId:"request-control-01"}),true);
    assert.ok(JSON.stringify(status).includes("update_test_failure"));
    assert.ok(!JSON.stringify(status).includes(key));
  }finally{await new Promise<void>(ok=>server.close(()=>ok()));}
});
test("real supervised daemon replacement preserves pinned database and MCP session", {timeout:45_000},async t=>{
  let git:string;
  try{git=execFileSync(process.platform==="win32"?"where.exe":"which",["git"],{encoding:"utf8"}).trim().split(/\r?\n/)[0]!;}
  catch{t.skip("Git unavailable");return;}
  const root=realpathSync(mkdtempSync(join(tmpdir(),"qb-update-lifecycle-")));
  const children:OwnedDaemon[]=[];
  const port=await freePort(), controlPort=await freePort(), key=randomBytes(32).toString("hex");
  const db=join(root,"shared.sqlite"), identityPath=join(root,"identity.json");
  const repository=new SqliteQuestBoardRepository(db);
  const identity=pinQuestBoardDaemonIdentity({protocol:QUESTBOARD_DAEMON_PROTOCOL,databaseId:repository.databaseId,
    workspacePath:root,databasePath:realpathSync(db)},identityPath);
  repository.close();
  function release(name:string,sequence:number){
    const directory=join(root,name);mkdirSync(directory);
    writeFileSync(join(directory,"package.json"),JSON.stringify({name:"qb-supervisor-fixture",type:"module",version:"1.0."+sequence}));
    cpSync(resolve("dist/src"),join(directory,"dist/src"),{recursive:true});
    if(sequence===3)writeFileSync(join(directory,"dist/src/server/main.js"),"process.exit(1);");
    symlinkSync(resolve("node_modules"),join(directory,"node_modules"),"junction");
    const run=(...args:string[])=>execFileSync(git,args,{cwd:directory,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
    run("init","--template=");run("add","package.json","dist");run("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m",name);
    return {sequence,commit:run("rev-parse","HEAD").trim(),directory};
  }
  const initial=release("initial",1), staged=release("staged",2), broken=release("broken",3);
  let target=staged;
  const config:SupervisorConfig={enabled:true,mode:"standalone",controlPort,controlKey:key,trustedPublicKey:"fixture",
    initialSequence:1,initialCommit:initial.commit,initialDirectory:initial.directory,gitExecutable:git,npmCliPath:process.execPath};
  const env={...process.env,QUESTBOARD_IDENTITY_PATH:identityPath,QUESTBOARD_DB_PATH:db,QUESTBOARD_HOST:"127.0.0.1",QUESTBOARD_PORT:String(port),QUESTBOARD_TAILNET:"0",QUESTBOARD_CODE_MAP:"0"};
  const journal={installed:initial,highWater:1,receipts:[] as ConstructorParameters<typeof UpdateLifecycle>[0]["receipts"]};
  const journalPath=join(root,"journal.json");
  const lifecycle=new UpdateLifecycle(journal,()=>atomicWriteUpdateJournal(journalPath,journal),{
    prepare:async()=>target,check:async()=>target,
    start:async version=>{
      const c=await startSupervisedDaemon(version,config,identity,env,false);children.push(c);return c;
    },fingerprint:()=>databaseFingerprint(identity),
  });
  const control=createUpdateControlServer(config,lifecycle);
  const input=new PassThrough(),output=new PassThrough();
  let proxy:Promise<void>|undefined;
  const pending=new Map<number,(value:any)=>void>();let rpcId=0;
  const lines=createInterface({input:output});
  lines.on("line",line=>{const value=JSON.parse(line);const callback=pending.get(value.id);if(callback){pending.delete(value.id);callback(value);}});
  function rpc(method:string,params:object={}):Promise<any>{
    const id=++rpcId;
    return new Promise(ok=>{pending.set(id,ok);input.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");});
  }
  try{
    await lifecycle.start();
    await new Promise<void>(ok=>control.listen(controlPort,"127.0.0.1",()=>ok()));
    const client=new QuestBoardDaemonClient("http://127.0.0.1:"+port);
    await client.assertHealthy(identity);
    proxy=runQuestBoardMcpProxyStdio(client,input,output,"supervisor-fixture-session",{updateTools:new LocalUpdateTools(config)});
    await rpc("initialize",{protocolVersion:"2025-06-18"});
    const listed=await rpc("tools/list");
    assert.ok(listed.result.tools.some((tool:{name:string})=>tool.name==="questboard_update"));
    const actor={id:"agent:update-test",provider:"test"};
    const created=await rpc("tools/call",{name:"questboard_create_project",arguments:{name:"Persist across replacement",actor}});
    const projectId=created.result.structuredContent.project.id;
    const accepted=await rpc("tools/call",{name:"questboard_update",arguments:{requestId:"request-real-update-01"}});
    assert.equal(accepted.result.structuredContent.requestId,"request-real-update-01");
    await until(()=>!lifecycle.busy);
    assert.equal(journal.receipts[0]?.phase,"succeeded",JSON.stringify(journal.receipts));
    assert.equal(children.length,2);
    assert.equal(children[0]?.exited,true);
    assert.equal(children[1]?.exited,false);
    await client.assertHealthy(identity);
    const status=await rpc("tools/call",{name:"questboard_update_status",arguments:{requestId:"request-real-update-01"}});
    assert.equal(status.result.structuredContent.verifiedRunningCommit,staged.commit);
    const projects=await rpc("tools/call",{name:"questboard_list_projects",arguments:{}});
    assert.ok(projects.result.structuredContent.projects.some((p:{id:string})=>p.id===projectId));
    assert.equal(JSON.parse(readFileSync(journalPath,"utf8")).installed.commit,staged.commit);
    target=broken;
    await rpc("tools/call",{name:"questboard_update",arguments:{requestId:"request-real-update-02"}});
    await until(()=>!lifecycle.busy);
    assert.equal(journal.receipts[1]?.phase,"failed",JSON.stringify(journal.receipts));
    assert.equal(journal.installed.commit,staged.commit);
    assert.equal(journal.highWater,3);
    assert.equal(children[1]?.exited,true);
    assert.equal(children[2]?.exited,false);
    await client.assertHealthy(identity);
    const recovered=await rpc("tools/call",{name:"questboard_list_projects",arguments:{}});
    assert.ok(recovered.result.structuredContent.projects.some((p:{id:string})=>p.id===projectId));
    assert.equal(await lifecycle.stop(),true);
  }finally{
    input.end();await proxy;lines.close();output.end();
    await new Promise<void>(ok=>control.close(()=>ok()));
    for(const child of children)if(!child.exited)await child.drain().catch(()=>{});
    rmSync(root,{recursive:true,force:true});
  }
});
