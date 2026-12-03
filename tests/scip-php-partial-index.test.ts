import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { extractPhpLexicalScopes, type PhpParseFailure } from "../src/adapters/code-intelligence/php-lexical-scopes.js";
import { QuestBoardDaemonClient } from "../src/adapters/daemon-client.js";
import { BundledScipIndexReader, loadScipGraphInProcess } from "../src/adapters/code-intelligence/scip-provider.js";
import { queryCodeGraph } from "../src/application/code-map-query.js";

test("actual PHP parse failures are accounted exactly, strict rejects and infrastructure failures stay fatal", async t => {
  const autoload=process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if(!autoload||!existsSync(autoload)){t.skip("Trusted PHP Parser fixture unavailable");return;}
  const root=realpathSync(mkdtempSync(join(tmpdir(),"qb-rev6-parser-")));
  try{
    mkdirSync(join(root,"vendor"));
    writeFileSync(join(root,"vendor/autoload.php"),"<?php require "+JSON.stringify(realpathSync(autoload))+";");
    writeFileSync(join(root,"Good.php"),"<?php class Good { public function go(): void {} }");
    writeFileSync(join(root,"Legacy.php"),"<?php\nfunction legacy($s) { return $s{0}; }\n");
    const failures:PhpParseFailure[]=[];
    const opts={strict:false,onFailures:(items:readonly PhpParseFailure[])=>failures.push(...items)};
    const scopes=await extractPhpLexicalScopes(root,["Good.php","Legacy.php"],opts);
    assert.ok(scopes.get("Good.php")?.some(scope=>scope.name==="go"));
    assert.equal(scopes.has("Legacy.php"),false);
    assert.equal(failures.length,1);
    assert.equal(failures[0]?.path,"Legacy.php");
    assert.equal(failures[0]?.line,2);
    assert.match(failures[0]!.message,/syntax error|unexpected/i);
    await assert.rejects(extractPhpLexicalScopes(root,["Good.php","Legacy.php"]),/Legacy\.php:2:/);
    const all=await extractPhpLexicalScopes(root,["Legacy.php"],{strict:false});
    assert.equal(all.size,0);
    await assert.rejects(extractPhpLexicalScopes(root,["Missing.php"],opts),/extraction failed/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("native document rejected by the host parser loses its definitions and keeps its diagnostic", async t => {
  const autoload=process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if(!autoload||process.platform==="win32"||!existsSync(autoload)){t.skip("POSIX native fixture unavailable");return;}
  const vendor=dirname(realpathSync(autoload));
  if(!existsSync(join(vendor,"bin/scip-php"))||!existsSync(join(dirname(vendor),"composer.lock"))){t.skip("Native SCIP fixture unavailable");return;}
  const root=realpathSync(mkdtempSync(join(tmpdir(),"qb-rev6-native-failure-")));
  const priorStrict=process.env.QUESTBOARD_CODE_MAP_PHP_STRICT;
  try{
    symlinkSync(vendor,join(root,"vendor"),"dir");
    copyFileSync(join(dirname(vendor),"composer.lock"),join(root,"composer.lock"));
    writeFileSync(join(root,"composer.json"),JSON.stringify({name:"questboard/rev6-native-failure",autoload:{classmap:["src/"]}}));
    mkdirSync(join(root,"src"));
    const good="src/Good.php",bad="src/NativeLegacy.php";
    writeFileSync(join(root,good),"<?php final class Rev6NativeGood { public function go(): void {} }");
    writeFileSync(join(root,bad),"<?php final class Rev6NativeLegacy { public function bad(): void {} }");
    execFileSync("php",[join(vendor,"bin/scip-php")],{cwd:root});
    const indexPath=join(root,"index.scip");
    const native=await new BundledScipIndexReader().read(indexPath);
    assert.ok(native.documents.some(d=>d.relativePath===bad));
    // Simulate a native artifact produced with a different parser version.
    // The real host PHP parser must reject this document, not publish its facts.
    writeFileSync(join(root,bad),"<?php\nfunction legacy($s) { return $s{0}; }\n");
    process.env.QUESTBOARD_CODE_MAP_PHP_STRICT="0";
    const graph=await loadScipGraphInProcess({indexPath,request:{projectId:"native-failure",rootPath:root},
      indexedAt:"2026-12-03T00:00:00.000Z",providerId:"scip-php",eligiblePhpPaths:[good],
      discoveredPhpPaths:[good]});
    assert.ok(graph.nodes.some(n=>n.location?.path===good&&n.name==="go"));
    assert.ok(!graph.nodes.some(n=>n.location?.path===bad));
    assert.ok(graph.coverage?.degraded);
    // The failure remains queryable even outside the first-party inventory.
    const result=queryCodeGraph(graph,"scip-php",{operation:"list_files",path:bad});
    assert.equal(result.operation,"list_files");
    assert.equal(result.counts.failed,1);
    assert.equal(result.files[0]?.diagnostic?.line,2);
    writeFileSync(join(root,good),"<?php\nfunction legacy2($s) { return $s{0}; }\n");
    await assert.rejects(loadScipGraphInProcess({indexPath,request:{projectId:"native-failure",rootPath:root},
      indexedAt:"2026-12-03T00:00:00.000Z",providerId:"scip-php",eligiblePhpPaths:[good,bad],
      discoveredPhpPaths:[good,bad]}),/all first-party PHP.*failed/i);
  }finally{
    if(priorStrict===undefined)delete process.env.QUESTBOARD_CODE_MAP_PHP_STRICT;
    else process.env.QUESTBOARD_CODE_MAP_PHP_STRICT=priorStrict;
    rmSync(root,{recursive:true,force:true});
  }
});

async function freePort():Promise<number>{
  const s=createServer();await new Promise<void>((ok,reject)=>{s.once("error",reject);s.listen(0,"127.0.0.1",()=>ok());});
  const address=s.address();assert.ok(address&&typeof address!=="string");
  await new Promise<void>((ok,reject)=>s.close(e=>e?reject(e):ok()));return address.port;
}
test("native PHP and real daemon MCP partial refresh, diagnostics and strict last-good preservation", {timeout:60_000}, async t=>{
  const autoload=process.env.QUESTBOARD_TEST_PHP_PARSER_AUTOLOAD;
  if(!autoload||process.platform==="win32"||!existsSync(autoload)){t.skip("POSIX trusted native Composer fixture unavailable");return;}
  const vendor=dirname(realpathSync(autoload));
  if(!existsSync(join(vendor,"bin/scip-php"))||!existsSync(join(dirname(vendor),"composer.lock"))){t.skip("Native SCIP PHP fixture unavailable");return;}
  const temp=realpathSync(mkdtempSync(join(tmpdir(),"qb-rev6-mcp-")));
  const root=join(temp,"project"),storage=join(temp,"storage");
  const children:ChildProcess[]=[];
  let child:ChildProcess|undefined,stderr="";
  try{
    mkdirSync(root);mkdirSync(join(root,"src"));
    symlinkSync(vendor,join(root,"vendor"),"dir");
    copyFileSync(join(dirname(vendor),"composer.lock"),join(root,"composer.lock"));
    writeFileSync(join(root,"composer.json"),JSON.stringify({name:"questboard/rev6-fixture",autoload:{classmap:["src/"]}}));
    writeFileSync(join(root,"src/Good.php"),"<?php final class Rev6Good { public function go(): void {} public function run(): void { $this->go(); } }");
    writeFileSync(join(root,"Legacy.php"),"<?php\nfunction legacy($s) { return $s{0}; }\n");
    const php=execFileSync("php",["-r","echo PHP_BINARY;"],{encoding:"utf8"}).trim();
    const wrapper=join(temp,"scip-wrapper");
    const quote=(v:string)=>"'"+v.replaceAll("'","'\"'\"'")+"'";
    writeFileSync(wrapper,"#!/bin/sh\nexec "+quote(php)+" "+quote(join(vendor,"bin/scip-php"))+' "$@"\n',{mode:0o700});
    const port=await freePort(),base="http://127.0.0.1:"+port;
    const client=new QuestBoardDaemonClient(base);
    let id=0;
    async function call(name:string,args:object):Promise<any>{
      const response=await client.forwardMcp("rev6-native-mcp-fixture",{jsonrpc:"2.0",id:++id,method:"tools/call",params:{name,arguments:args}}) as any;
      assert.equal(response?.result?.isError,undefined,JSON.stringify(response));
      return response.result.structuredContent;
    }
    async function launch(strict:string){
      stderr="";
      child=spawn(process.execPath,["dist/src/server/main.js"],{env:{...process.env,
        QUESTBOARD_DB_PATH:join(temp,"test.sqlite"),QUESTBOARD_IDENTITY_PATH:join(temp,"identity.json"),
        QUESTBOARD_HOST:"127.0.0.1",QUESTBOARD_PORT:String(port),QUESTBOARD_TAILNET:"0",QUESTBOARD_CONCURRENCY_LOG:"0",
        QUESTBOARD_CODE_MAP:"1",QUESTBOARD_CODE_MAP_PROVIDER:"scip-php",QUESTBOARD_CODE_MAP_PROVIDERS:"scip-php",
        QUESTBOARD_CODE_MAP_STORAGE_ROOT:storage,QUESTBOARD_CODE_MAP_ISOLATED_REFRESH:"1",QUESTBOARD_CODE_MAP_ISOLATED_READ:"1",
        QUESTBOARD_CODE_MAP_PHP_STRICT:strict,QUESTBOARD_PHP_EXECUTABLE:php,QUESTBOARD_SCIP_PHP_EXECUTABLE:wrapper,
      },stdio:["ignore","ignore","pipe"]});
      children.push(child);
      child.stderr?.on("data",chunk=>{stderr=(stderr+chunk).slice(-4000);});
      for(let i=0;i<200;i++){
        if(child.exitCode!==null)assert.fail("daemon exited: "+stderr);
        try{if((await fetch(base+"/health")).ok)break;}catch{}
        if(i===199)assert.fail("daemon health unavailable: "+stderr);
        await delay(25);
      }
      await client.forwardMcp("rev6-native-mcp-fixture",{jsonrpc:"2.0",id:++id,method:"initialize",params:{protocolVersion:"2025-06-18"}});
    }
    async function stop(){
      if(!child||child.exitCode!==null)return;
      const exited=once(child,"exit");child.kill("SIGTERM");await exited;child=undefined;
    }
    async function refresh(projectId:string){
      await call("questboard_refresh_code_map",{projectId});
      for(let i=0;i<400;i++){
        const {refresh}=await call("questboard_get_code_map_refresh_status",{projectId});
        if(refresh.state!=="running")return refresh;
        await delay(25);
      }
      assert.fail("refresh did not terminate: "+stderr);
    }
    await launch("0");
    const actor={id:"agent:rev6-test",provider:"test"};
    const created=await call("questboard_create_project",{name:"PHP partial fixture",rootPath:root,actor});
    const projectId=created.project.id;
    const done=await refresh(projectId);
    assert.equal(done.state,"succeeded",JSON.stringify(done));
    const {query}=await call("questboard_query_code_map",{projectId,operation:"list_files",language:"php"});
    const failed=query.files.find((f:any)=>f.path==="Legacy.php");
    assert.equal(failed?.analysisState,"failed");
    assert.equal(failed?.analysisLevel,"file-only");
    assert.equal(failed?.reason,"scip_php_parse_failed");
    assert.equal(failed?.diagnostic.line,2);
    assert.match(failed?.diagnostic.message,/syntax error|unexpected/i);
    assert.equal(query.counts.failed,1);
    assert.equal(query.files.find((f:any)=>f.path==="src/Good.php")?.analysisLevel,"semantic");
    const good=await call("questboard_query_code_map",{projectId,operation:"find_nodes",query:"go",path:"src/Good.php"});
    const go=good.query.nodes.find((n:any)=>n.name==="go");
    assert.ok(go,JSON.stringify(good));
    const callers=await call("questboard_query_code_map",{projectId,operation:"relations",nodeId:go.id,semantic:"callers"});
    assert.ok(callers.query.entries.some((entry:any)=>entry.node.name==="run"),JSON.stringify(callers));
    const {codeMap}=await call("questboard_get_code_map_status",{projectId});
    assert.equal(codeMap.providerHealth,"degraded");
    assert.ok(codeMap.semanticFileFailures?.some((f:any)=>f.count===1&&f.examples[0].path==="Legacy.php"),JSON.stringify(codeMap));
    const snapshotId=codeMap.snapshotId;
    assert.ok(snapshotId);
    console.log(JSON.stringify({partial:done.state,failed:failed.diagnostic,goodCallers:callers.query.totalCount,health:codeMap.providerHealth}));
    await stop();
    await launch("1");
    const strict=await refresh(projectId);
    assert.equal(strict.state,"failed",JSON.stringify(strict));
    assert.match(JSON.stringify(strict.error),/Legacy\.php:2:/);
    assert.equal(strict.lastGoodSnapshotAvailable,true);
    const after=await call("questboard_get_code_map_status",{projectId});
    assert.equal(after.codeMap.snapshotId,snapshotId);
    const persisted=await call("questboard_query_code_map",{projectId,operation:"list_files",language:"php"});
    assert.equal(persisted.query.counts.failed,1);
    console.log(JSON.stringify({strict:strict.state,lastGood:strict.lastGoodSnapshotAvailable,error:strict.error}));
    await stop();
    // Produce a real native artifact, then emulate parser disagreement:
    // a tolerant refresh must not replace last-good with zero native facts.
    execFileSync(php,[join(vendor,"bin/scip-php")],{cwd:root});
    const retainedArtifact=join(temp,"retained.scip");
    copyFileSync(join(root,"index.scip"),retainedArtifact);
    rmSync(join(root,"index.scip"));
    writeFileSync(wrapper,"#!/bin/sh\ncp "+quote(retainedArtifact)+" index.scip\n",{mode:0o700});
    writeFileSync(join(root,"src/Good.php"),"<?php\nfunction legacy2($s) { return $s{0}; }\n");
    await launch("0");
    const total=await refresh(projectId);
    assert.equal(total.state,"failed",JSON.stringify(total));
    assert.match(JSON.stringify(total.error),/all first-party PHP.*failed/i);
    assert.equal(total.lastGoodSnapshotAvailable,true);
    const lastGood=await call("questboard_get_code_map_status",{projectId});
    assert.equal(lastGood.codeMap.snapshotId,snapshotId);
    await stop();
  }finally{
    for(const c of children)if(c.exitCode===null&&c.signalCode===null){const e=once(c,"exit");c.kill("SIGTERM");await e;}
    rmSync(temp,{recursive:true,force:true});
  }
});
