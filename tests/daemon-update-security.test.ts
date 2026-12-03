import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LocalUpdateTools } from "../src/adapters/mcp/update-tools.js";
import { updateProof } from "../src/server/daemon-update-auth.js";
import { runUpdateCommand, UpdateCleanupUncertain } from "../src/server/daemon-update-command.js";
import { downloadUpdateManifest, QUESTBOARD_UPDATE_MANIFEST } from "../src/server/daemon-update-prepare.js";
import { acquireUpdateDatabaseLock, rejectOrdinaryDaemonDuringUpdate, verifyExistingUpdateDatabase } from "../src/server/daemon-update-storage.js";
import { createUpdateControlServer, UpdateLifecycle } from "../src/server/daemon-update-supervisor.js";
import { QUESTBOARD_DAEMON_PROTOCOL } from "../src/server/daemon-identity.js";
import { SqliteQuestBoardRepository } from "../src/storage/sqlite/sqlite-quest-board-repository.js";

const initial={sequence:1,commit:"1".repeat(40),directory:resolve("initial-fixture")};
async function listen(server:ReturnType<typeof createServer>):Promise<number>{
  await new Promise<void>((ok,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",()=>ok());});
  const a=server.address();assert.ok(a&&typeof a!=="string");return a.port;
}
const close=(server:ReturnType<typeof createServer>)=>new Promise<void>(ok=>server.close(()=>ok()));
const rpc=(name:string,args:object={})=>({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});

test("manifest follows only official HTTPS redirects and bounds decoded body",async()=>{
  const redirect=(location:string)=>new Response(null,{status:302,headers:{location}});
  let urls:string[]=[];
  const mock:typeof fetch=async(input)=>{
    urls.push(String(input));
    return urls.length===1?redirect("https://release-assets.githubusercontent.com/asset"):new Response("{}");
  };
  assert.equal(await downloadUpdateManifest(mock),"{}");
  assert.deepEqual(urls,[QUESTBOARD_UPDATE_MANIFEST,"https://release-assets.githubusercontent.com/asset"]);
  for(const url of ["http://github.com/file","https://attacker.invalid/file","https://github.com:8443/file","https://user@github.com/file"]){
    urls=[];
    await assert.rejects(downloadUpdateManifest(async input=>{urls.push(String(input));return redirect(url);}),/update_untrusted_redirect/);
    assert.equal(urls.length,1);
  }
  await assert.rejects(downloadUpdateManifest(async()=>new Response("x".repeat(8193))),/update_manifest_too_large/);
  await assert.rejects(downloadUpdateManifest(async()=>redirect("/loop")),/update_invalid_redirect/);
});

test("fake control server never receives secret or update proof for an unverified challenge",async()=>{
  const key=randomBytes(32).toString("hex"), seen:string[]=[];
  const nonce=randomBytes(32).toString("hex");
  // Previously captured challenge signed for a DIFFERENT client nonce.
  const oldProof=updateProof(key,"challenge",nonce,"","0".repeat(64));
  const server=createServer((req,res)=>{
    seen.push(JSON.stringify({url:req.url,headers:req.headers}));
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({nonce,proof:oldProof}));
  });
  const port=await listen(server);
  try{
    const tools=new LocalUpdateTools({controlPort:port,controlKey:key});
    const response=await tools.handle(rpc("questboard_update",{requestId:"request-spoof-01"}),true);
    assert.ok(JSON.stringify(response).includes("update_control_unavailable"));
    assert.equal(seen.length,1);assert.ok(seen[0]?.includes("/challenge"));
    assert.ok(!seen[0]?.includes(key));assert.ok(!seen[0]?.includes("x-qb-update-proof"));
  }finally{await close(server);}
});

test("control proof binds body and route, challenges cannot be replayed",async()=>{
  const key=randomBytes(32).toString("hex");
  const config={controlPort:0,controlKey:key};
  let prepare=0;
  const lifecycle=new UpdateLifecycle({installed:initial,highWater:1,receipts:[]},()=>{},{
    prepare:async()=>{prepare++;throw Error("update_fixture_failure");},
    check:async()=>null,start:async()=>({exited:false,activate:async()=>{},drain:async()=>true}),fingerprint:async()=>"same",
  });
  await lifecycle.start();
  const server=createUpdateControlServer(config,lifecycle);
  config.controlPort=await listen(server);
  const base="http://127.0.0.1:"+config.controlPort;
  async function challenge(){
    const clientNonce=randomBytes(32).toString("hex");
    const r=await fetch(base+"/challenge",{method:"POST",headers:{"x-qb-update-client-nonce":clientNonce}});
    assert.equal(r.status,200);
    const x=await r.json() as {nonce:string;proof:string};
    assert.equal(x.proof,updateProof(key,"challenge",x.nonce,"",clientNonce));
    return x.nonce;
  }
  try{
    const raw=JSON.stringify({requestId:"request-proof-01"});
    let nonce=await challenge();
    let headers={"x-qb-update-nonce":nonce,"x-qb-update-proof":updateProof(key,"request",nonce,"/status",raw)};
    assert.equal((await fetch(base+"/update",{method:"POST",headers,body:raw})).status,403);
    nonce=await challenge();
    headers={"x-qb-update-nonce":nonce,"x-qb-update-proof":updateProof(key,"request",nonce,"/update",raw)};
    assert.equal((await fetch(base+"/update",{method:"POST",headers,body:JSON.stringify({requestId:"request-proof-02"})})).status,403);
    assert.equal(prepare,0);
    nonce=await challenge();
    headers={"x-qb-update-nonce":nonce,"x-qb-update-proof":updateProof(key,"request",nonce,"/update",raw)};
    const accepted=await fetch(base+"/update",{method:"POST",headers,body:raw});
    assert.equal(accepted.status,202);
    const payload=await accepted.text();
    assert.equal(accepted.headers.get("x-qb-update-proof"),updateProof(key,"response",nonce,"/update","202\n"+payload));
    assert.equal((await fetch(base+"/update",{method:"POST",headers,body:raw})).status,403);
    assert.equal(prepare,1);
  }finally{await close(server);}
});

test("wrong database UUID fails read-only and canonical database update lock excludes other owners",()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"qb-update-dblock-")));
  try{
    const path=join(root,"db.sqlite");
    const repo=new SqliteQuestBoardRepository(path);
    const identity={protocol:QUESTBOARD_DAEMON_PROTOCOL,databaseId:repo.databaseId,databasePath:realpathSync.native(path),workspacePath:root} as const;
    repo.close();
    const before=readFileSync(path);
    assert.throws(()=>verifyExistingUpdateDatabase({...identity,databaseId:"different"}),/update_database_identity_mismatch/);
    assert.deepEqual(readFileSync(path),before);
    verifyExistingUpdateDatabase(identity);
    const release=acquireUpdateDatabaseLock(path);
    try{
      assert.throws(()=>acquireUpdateDatabaseLock(path),/EEXIST/);
      assert.throws(()=>rejectOrdinaryDaemonDuringUpdate(path),/owned by a standalone/);
    }finally{release();}
    rejectOrdinaryDaemonDuringUpdate(path);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("hung POSIX build command terminates the child process group before returning", {timeout:15_000},async t=>{
  if(process.platform==="win32"){t.skip("POSIX process-group assertion; Windows Job Object acceptance is separate");return;}
  const root=realpathSync(mkdtempSync(join(tmpdir(),"qb-update-hung-")));
  const pidFile=join(root,"child.pid"), marker=join(root,"late-write");
  try{
    const grandchild="const fs=require('node:fs');setTimeout(()=>fs.writeFileSync(process.argv[1],'orphan'),1200);setInterval(()=>{},1000)";
    const parent="const cp=require('node:child_process'),fs=require('node:fs');const child=cp.spawn(process.execPath,['-e',process.argv[3],process.argv[2]],{stdio:'inherit'});fs.writeFileSync(process.argv[1],String(child.pid));setInterval(()=>{},1000)";
    await assert.rejects(runUpdateCommand(process.execPath,["-e",parent,pidFile,marker,grandchild],root,process.env,500),/update_command_failed|update_process_cleanup_uncertain/);
    assert.ok(existsSync(pidFile),"fixture descendant must actually have started");
    await delay(1300);
    assert.equal(existsSync(marker),false,"descendant must not continue executing after cancellation");
    // A zombie may survive until OS reaping; do not claim cleanup verification
    // if the runner reported uncertainty.
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("uncertain preparation cleanup keeps supervisor in recovery, never begins a second update",async()=>{
  const journal={installed:initial,highWater:1,receipts:[] as ConstructorParameters<typeof UpdateLifecycle>[0]["receipts"]};
  let drains=0;
  const lifecycle=new UpdateLifecycle(journal,()=>{},{
    prepare:async()=>{throw new UpdateCleanupUncertain();},
    check:async()=>null,start:async()=>({exited:false,activate:async()=>{},drain:async()=>{drains++;return true;}}),fingerprint:async()=>"same",
  });
  await lifecycle.start();
  lifecycle.request("request-cleanup-01");
  for(let i=0;lifecycle.busy&&i<100;i++)await delay(10);
  assert.equal(journal.receipts[0]?.phase,"recovery_required");
  assert.equal(journal.receipts[0]?.error,"update_process_cleanup_uncertain");
  assert.equal(drains,0);assert.equal(lifecycle.running,true);
  assert.throws(()=>lifecycle.request("request-cleanup-02"),/update_unavailable/);
});
