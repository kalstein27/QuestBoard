import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { createReadStream, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DaemonUpdatePreparer, type PreparedUpdate } from "./daemon-update-prepare.js";
import { resolveQuestBoardIdentityPath, type QuestBoardDaemonIdentity } from "./daemon-identity.js";
import { resolveQuestBoardRuntimePaths } from "./managed-service.js";
import { QuestBoardDaemonClient } from "../adapters/daemon-client.js";
import { parseQuestBoardHost, parseQuestBoardPort } from "./runtime.js";
import { findTailscaleIpv4 } from "./network.js";
import { UPDATE_NONCE, updateProof, verifyUpdateProof } from "./daemon-update-auth.js";
import { UpdateCleanupUncertain } from "./daemon-update-command.js";
import { acquireUpdateDatabaseLock, verifyExistingUpdateDatabase } from "./daemon-update-storage.js";

const SHA = /^[0-9a-f]{40}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const CONTROL_KEY = /^[a-f0-9]{64}$/;
type Version = PreparedUpdate;
type Phase = "preparing" | "draining" | "starting" | "activating" | "succeeded" | "failed" | "recovery_required";
interface Receipt {
  requestId: string;
  phase: Phase;
  target?: { sequence: number; commit: string };
  error?: string;
}
interface Journal {
  installed: Version;
  highWater: number;
  receipts: Receipt[];
}
export interface SupervisorConfig {
  enabled: true;
  mode: "standalone";
  controlPort: number;
  controlKey: string;
  trustedPublicKey: string;
  initialSequence: number;
  initialCommit: string;
  initialDirectory: string;
  gitExecutable: string;
  npmCliPath: string;
}
function fail(code: string): never { throw new Error(code); }
function privatePath(path: string, directory: boolean): string {
  if (!isAbsolute(path)) fail("update_config_requires_absolute_path");
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) fail("update_insecure_local_path");
  if (process.platform === "win32") {
    // Check actual ACLs rather than treating Windows mode bits as permissions.
    // Only the current Windows identity, SYSTEM and Administrators may have
    // allow entries. A failed or unavailable ACL check must deny enablement.
    const windows = process.env.SystemRoot;
    if (!windows || !isAbsolute(windows)) fail("update_windows_acl_unverified");
    try {
      const result = execFileSync(join(windows,"System32","WindowsPowerShell","v1.0","powershell.exe"),[
        "-NoLogo","-NoProfile","-NonInteractive","-Command",
        "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:QB_ACL_PATH; $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value; if($owner -ne $sid){exit 1}; $allowed=@($sid,'S-1-5-18','S-1-5-32-544'); foreach($r in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if($r.AccessControlType -eq 'Allow' -and $allowed -notcontains $r.IdentityReference.Value){exit 1}}; Write-Output 'private'",
      ],{env:{...process.env,QB_ACL_PATH:path},encoding:"utf8",timeout:10_000,windowsHide:true});
      if(result.trim()!=="private") fail("update_windows_acl_unverified");
    } catch { fail("update_windows_acl_unverified"); }
  } else if ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) fail("update_insecure_local_path");
  return realpathSync(path);
}
function within(path: string, parent: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"));
}
function validVersion(x: Version): boolean {
  return !!x && Number.isSafeInteger(x.sequence) && x.sequence >= 0 && typeof x.commit==="string"
    && SHA.test(x.commit) && typeof x.directory==="string" && isAbsolute(x.directory);
}
export function loadSupervisorConfig(path: string): SupervisorConfig {
  privatePath(dirname(path), true);
  const file = privatePath(path, false);
  if (lstatSync(file).size > 64 * 1024) fail("update_invalid_config");
  const x = JSON.parse(readFileSync(file, "utf8")) as SupervisorConfig;
  if (!x || x.enabled !== true || x.mode !== "standalone" || !Number.isInteger(x.controlPort)
    || x.controlPort < 1024 || x.controlPort > 65535 || typeof x.controlKey!=="string" || !CONTROL_KEY.test(x.controlKey)
    || typeof x.trustedPublicKey !== "string" || !validVersion({sequence:x.initialSequence,commit:x.initialCommit,directory:x.initialDirectory})
    || !isAbsolute(x.gitExecutable) || !isAbsolute(x.npmCliPath)) fail("update_invalid_config");
  if (createPublicKey(x.trustedPublicKey).asymmetricKeyType !== "ed25519") fail("update_invalid_config");
  return x;
}
export function atomicWriteUpdateJournal(path: string, value: Journal): void {
  const temporary = path + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + "\n", "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try {
    renameSync(temporary, path);
    if (process.platform !== "win32") {
      const parent = openSync(dirname(path), "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  } finally { rmSync(temporary, {force:true}); }
}
export function readUpdateJournal(path: string, initial: Version, releases: string): Journal {
  if (!existsSync(path)) {
    const value: Journal = {installed:initial,highWater:initial.sequence,receipts:[]};
    atomicWriteUpdateJournal(path,value);
    return value;
  }
  const file=privatePath(path,false);
  if(lstatSync(file).size>4*1024*1024)fail("update_journal_requires_operator_recovery");
  const x = JSON.parse(readFileSync(file,"utf8")) as Journal;
  if (!validVersion(x.installed) || !Number.isSafeInteger(x.highWater) || x.highWater < x.installed.sequence
    || x.highWater < initial.sequence || !Array.isArray(x.receipts)
    || x.receipts.length>4096 || new Set(x.receipts.map(r=>r?.requestId)).size!==x.receipts.length
    || x.receipts.some(r => !r || typeof r.requestId!=="string" || !ID.test(r.requestId) || !["succeeded","failed","recovery_required"].includes(r.phase))
    || x.receipts.some(r => r.phase === "recovery_required")
    || !(x.installed.directory === initial.directory || within(x.installed.directory,releases))) {
    fail("update_journal_requires_operator_recovery");
  }
  return x;
}
function sameIdentity(a: unknown, b: QuestBoardDaemonIdentity): boolean {
  if (!a || typeof a !== "object") return false;
  const x = a as QuestBoardDaemonIdentity;
  return x.protocol === b.protocol && x.databaseId === b.databaseId
    && x.workspacePath === b.workspacePath && x.databasePath === b.databasePath;
}
interface ChildMessage { type: string; identity?: unknown; url?: unknown; commit?: unknown }
export interface OwnedDaemon {
  readonly exited: boolean;
  activate(): Promise<void>;
  drain(): Promise<boolean>;
}
interface LifecyclePorts {
  prepare(policy: {installedSequence:number; installedCommit:string}): Promise<Version>;
  check(policy: {installedSequence:number; installedCommit:string}): Promise<{sequence:number;commit:string}|null>;
  start(version: Version): Promise<OwnedDaemon>;
  fingerprint(): Promise<string>;
}
function waitFor<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([promise,new Promise<never>((_,reject) => {timer=setTimeout(()=>reject(new Error("update_child_timeout")),ms);})])
    .finally(()=>clearTimeout(timer));
}

class ChildDaemon implements OwnedDaemon {
  #exited = false;
  #exit: Promise<number | null>;
  readonly #child: ChildProcess;
  #url = "";
  #identity: QuestBoardDaemonIdentity;
  constructor(child: ChildProcess, identity: QuestBoardDaemonIdentity) {
    this.#child=child;
    this.#identity=identity;
    this.#exit=new Promise(resolve=>{
      child.once("exit",code=>{this.#exited=true;resolve(code);});
      child.once("error",()=>{ if (!child.pid) {this.#exited=true;resolve(null);} });
    });
  }
  get exited(): boolean { return this.#exited; }
  async message(types: string[], send?: string): Promise<ChildMessage> {
    if (this.exited) fail("update_child_exited");
    let onMessage: (m:unknown)=>void;
    let onExit: ()=>void;
    let onError: ()=>void;
    const reply=new Promise<ChildMessage>((resolve,reject)=>{
      onMessage=m=>{
        if (m && typeof m==="object" && types.includes((m as ChildMessage).type)) resolve(m as ChildMessage);
      };
      onExit=()=>reject(new Error("update_child_exited"));
      onError=()=>reject(new Error("update_child_error"));
      this.#child.on("message",onMessage);
      this.#child.once("exit",onExit);
      this.#child.once("error",onError);
      if(send) this.#child.send({type:send},error=>{if(error) reject(new Error("update_child_ipc_failed"));});
    });
    try {return await waitFor(reply,20_000);}
    finally {
      this.#child.off("message",onMessage!);
      this.#child.off("exit",onExit!);
      this.#child.off("error",onError!);
    }
  }
  async ready(commit:string):Promise<void>{
    const r=await this.message(["ready"]);
    if(r.commit!==commit || !sameIdentity(r.identity,this.#identity) || typeof r.url!=="string") fail("update_child_identity_mismatch");
    this.#url=r.url;
  }
  async activate():Promise<void>{
    await this.message(["active"],"activate");
    await new QuestBoardDaemonClient(this.#url).assertHealthy(this.#identity);
  }
  async drain():Promise<boolean>{
    const r=await this.message(["busy","stopped"],"drain");
    if(r.type==="busy") return false;
    if(await waitFor(this.#exit,20_000)!==0) fail("update_child_exit_failed");
    return true;
  }
}

// A start failure carries the owned process, if any. Never guess that a
// timed-out process is dead, or launch a second writer on that assumption.
class StartFailure extends Error {
  constructor(readonly child: OwnedDaemon | undefined, cause:unknown) {
    super("update_child_start_failed",{cause});
  }
}
export function startSupervisedDaemon(version:Version,config:SupervisorConfig,identity:QuestBoardDaemonIdentity,env:NodeJS.ProcessEnv,tailnet:boolean):Promise<OwnedDaemon>{
  let child:ChildDaemon|undefined;
  return (async()=>{
    try{
      const directory=realpathSync(version.directory);
      const head=execFileSync(config.gitExecutable,["rev-parse","--verify","HEAD"],{cwd:directory,env,encoding:"utf8",timeout:10_000}).trim();
      if(head!==version.commit) fail("update_commit_mismatch");
      verifyExistingUpdateDatabase(identity);
      const host=tailnet||env.QUESTBOARD_TAILNET==="1" ? findTailscaleIpv4() : parseQuestBoardHost(env.QUESTBOARD_HOST);
      if(!host) fail("update_daemon_host_unavailable");
      // Check the intended listener before opening the shared database.
      // The operator must stop unmanaged daemons before enabling the supervisor.
      const probe=createTcpServer();
      await new Promise<void>((ok,reject)=>{
        probe.once("error",reject);
        probe.listen(parseQuestBoardPort(env.QUESTBOARD_PORT),host,()=>probe.close(error=>error?reject(error):ok()));
      });
      child=new ChildDaemon(fork(join(directory,"dist/src/server/main.js"),["--supervised",...(tailnet?["--tailnet"]:[])],{
        cwd:directory,env:{...env,QUESTBOARD_SUPERVISED_COMMIT:version.commit},execArgv:[],stdio:["ignore","inherit","inherit","ipc"],
      }),identity);
      await child.ready(version.commit);
      return child;
    }catch(error){throw new StartFailure(child,error);}
  })();
}

export async function databaseFingerprint(identity: QuestBoardDaemonIdentity): Promise<string> {
  const hash=createHash("sha256");
  // No backup restore. Rollback is allowed only when the closed DB and WAL
  // bytes are unchanged; a possible migration requires operator recovery.
  for(const path of [identity.databasePath,identity.databasePath+"-wal"]){
    hash.update(path+"\0");
    if(!existsSync(path)){hash.update("absent\0");continue;}
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.isSymbolicLink())fail("update_database_not_regular");
    hash.update(String(stat.size)+"\0");
    for await(const chunk of createReadStream(path))hash.update(chunk);
  }
  return hash.digest("hex");
}

/** Single supervisor instance owns a durable journal and exactly one child. */
export class UpdateLifecycle {
  #daemon:OwnedDaemon|undefined;
  #busy=false;
  #recovery=false;
  #verifiedCommit:string|undefined;
  constructor(readonly journal:Journal,private readonly persist:()=>void,private readonly ports:LifecyclePorts){}
  get busy():boolean{return this.#busy;}
  get recoveryRequired():boolean{return this.#recovery;}
  get running():boolean{return !!this.#daemon&&!this.#daemon.exited;}
  status(requestId?:string):object{
    const receipt=requestId?this.journal.receipts.find(r=>r.requestId===requestId):this.journal.receipts.at(-1);
    return {installed:{commit:this.journal.installed.commit,sequence:this.journal.installed.sequence},
      highWater:this.journal.highWater,running:this.running,verifiedRunningCommit:this.running?this.#verifiedCommit??null:null,
      busy:this.#busy,recoveryRequired:this.#recovery,receipt:receipt??null};
  }
  async start():Promise<void>{
    this.#busy=true;
    try{this.#daemon=await this.ports.start(this.journal.installed);await this.#daemon.activate();this.#verifiedCommit=this.journal.installed.commit;}
    catch(error){if(error instanceof StartFailure)this.#daemon=error.child;this.#recovery=true;throw error;}
    finally{this.#busy=false;}
  }
  #versionPolicy(){return {installedSequence:this.journal.highWater,installedCommit:this.journal.installed.commit};}
  async check(){if(this.#busy||this.#recovery)fail("update_unavailable");return this.ports.check(this.#versionPolicy());}
  request(requestId:string):Receipt{
    if(!ID.test(requestId))fail("update_invalid_request_id");
    const previous=this.journal.receipts.find(r=>r.requestId===requestId);
    if(previous)return {...previous};
    if(this.#busy||this.#recovery||!this.running)fail("update_unavailable");
    if(this.journal.receipts.length>=4096)fail("update_receipt_capacity");
    const receipt:Receipt={requestId,phase:"preparing"};
    this.#busy=true;
    this.journal.receipts.push(receipt);
    try{this.persist();}catch(error){this.#busy=false;this.#recovery=true;throw error;}
    void this.#perform(receipt);
    return {...receipt};
  }
  async #perform(receipt:Receipt):Promise<void>{
    const old=this.journal.installed;
    let staged:Version|undefined;
    let oldStopped=false;
    let oldDrainAttempted=false;
    let before:string|undefined;
    let candidate:OwnedDaemon|undefined;
    let publicationAttempted=false;
    const phase=(value:Phase,error?:string)=>{
      receipt.phase=value;
      if(error)receipt.error=error;
      this.persist();
    };
    try{
      staged=await this.ports.prepare(this.#versionPolicy());
      if(!validVersion(staged)||staged.sequence<=this.journal.highWater||staged.commit===old.commit)fail("update_not_newer");
      receipt.target={sequence:staged.sequence,commit:staged.commit};
      phase("draining");
      oldDrainAttempted=true;
      if(!await this.#daemon!.drain()){
        oldDrainAttempted=false;
        fail("update_daemon_busy");
      }
      oldStopped=true;
      this.#verifiedCommit=undefined;
      before=await this.ports.fingerprint();
      this.journal.highWater=staged.sequence;
      phase("starting");
      try{candidate=await this.ports.start(staged);}
      catch(error){if(error instanceof StartFailure){candidate=error.child;this.#daemon=candidate;}throw error;}
      this.#daemon=candidate;
      // Persist exact activated version BEFORE opening the API gate. If
      // activation acknowledgement is lost, never roll back possible writes.
      this.journal.installed=staged;
      phase("activating");
      publicationAttempted=true;
      await candidate.activate();
      this.#verifiedCommit=staged.commit;
      phase("succeeded");
    }catch(error){
      const code=error instanceof Error&&/^update_[a-z_]+$/.test(error.message)?error.message:"update_failed";
      try{
        if(error instanceof UpdateCleanupUncertain)throw error;
        if(!oldStopped){
          if(oldDrainAttempted||!this.running)fail("update_old_daemon_state_uncertain");
          phase("failed",code);
        }else{
          if(publicationAttempted||!before)fail("update_activation_uncertain");
          // Never automatically kill an unknown or unresponsive candidate.
          if(candidate&&!candidate.exited){
            if(!await candidate.drain())fail("update_candidate_busy");
          }
          if(await this.ports.fingerprint()!==before)fail("update_database_changed");
          this.journal.installed=old;
          this.#daemon=await this.ports.start(old);
          await this.#daemon.activate();
          this.#verifiedCommit=old.commit;
          phase("failed",code);
        }
      }catch(recoveryError){
        this.#recovery=true;
        this.#verifiedCommit=undefined;
        receipt.phase="recovery_required";
        receipt.error=recoveryError instanceof Error&&/^update_[a-z_]+$/.test(recoveryError.message)?recoveryError.message:code;
        try{this.persist();}catch{/* Existing nonterminal receipt also blocks automatic restart. */}
      }
    }finally{this.#busy=false;}
  }
  async stop():Promise<boolean>{
    if(this.#busy||this.#recovery)return false;
    this.#busy=true;
    if(!this.running)return true;
    try{
      const stopped=await this.#daemon!.drain();
      if(stopped)this.#verifiedCommit=undefined;
      else this.#busy=false;
      return stopped;
    }catch(error){this.#recovery=true;this.#busy=false;throw error;}
  }
}

async function body(request:IncomingMessage):Promise<string>{
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of request){size+=chunk.length;if(size>4096)fail("update_request_too_large");chunks.push(chunk);}
  return Buffer.concat(chunks).toString("utf8");
}
function respond(response:ServerResponse,status:number,value:unknown):void{
  response.writeHead(status,{"content-type":"application/json","cache-control":"no-store","connection":"close"});
  response.end(JSON.stringify(value));
}
export function createUpdateControlServer(config:Pick<SupervisorConfig,"controlKey"|"controlPort">,lifecycle:UpdateLifecycle){
  const challenges=new Map<string,number>();
  return createServer({requestTimeout:40_000,headersTimeout:10_000,maxHeaderSize:8192},(request,response)=>{
    // Loopback is not authentication. No CORS, cookies, normal daemon headers
    // or remotely forwarded MCP identities grant this capability.
    if(request.headers.host!==("127.0.0.1:"+config.controlPort)||request.socket.remoteAddress!=="127.0.0.1"){
      respond(response,403,{error:"update_not_authorized"});return;
    }
    if(request.method==="POST"&&request.url==="/challenge"){
      const clientNonce=request.headers["x-qb-update-client-nonce"];
      if(typeof clientNonce!=="string"||!UPDATE_NONCE.test(clientNonce)){
        respond(response,403,{error:"update_not_authorized"});return;
      }
      const now=Date.now();
      for(const [nonce,expiry] of challenges)if(expiry<=now)challenges.delete(nonce);
      if(challenges.size>=128){respond(response,429,{error:"update_challenge_capacity"});return;}
      const nonce=randomBytes(32).toString("hex");
      challenges.set(nonce,now+15_000);
      respond(response,200,{nonce,proof:updateProof(config.controlKey,"challenge",nonce,"",clientNonce)});
      return;
    }
    const nonce=request.headers["x-qb-update-nonce"];
    if(typeof nonce!=="string"||!UPDATE_NONCE.test(nonce)||!challenges.has(nonce)){
      respond(response,403,{error:"update_not_authorized"});return;
    }
    const expiry=challenges.get(nonce)!;
    challenges.delete(nonce); // consumed before any await; no concurrent replay
    const route=request.url??"";
    let authenticated=false;
    const signedRespond=(status:number,value:unknown)=>{
      const payload=JSON.stringify(value);
      response.setHeader("x-qb-update-proof",updateProof(config.controlKey,"response",nonce,route,String(status)+"\n"+payload));
      respond(response,status,value);
    };
    void(async()=>{
      if(request.method!=="POST"||!["/check","/update","/status"].includes(route)){
        respond(response,404,{error:"not_found"});return;
      }
      const raw=await body(request);
      if(Date.now()>expiry||!verifyUpdateProof(updateProof(config.controlKey,"request",nonce,route,raw),request.headers["x-qb-update-proof"])){
        respond(response,403,{error:"update_not_authorized"});return;
      }
      authenticated=true;
      const x=JSON.parse(raw) as Record<string,unknown>;
      if(!x||typeof x!=="object"||Array.isArray(x))fail("update_invalid_request");
      if(Object.keys(x).some(k=>k!=="requestId")||(x.requestId!==undefined&&(typeof x.requestId!=="string"||!ID.test(x.requestId))))fail("update_invalid_request");
      if(request.url==="/status"){signedRespond(200,lifecycle.status(x.requestId as string|undefined));return;}
      if(request.url==="/check"){
        if(Object.keys(x).length)fail("update_invalid_request");
        signedRespond(200,{available:await lifecycle.check()});return;
      }
      if(typeof x.requestId!=="string")fail("update_invalid_request_id");
      signedRespond(202,lifecycle.request(x.requestId));
    })().catch(error=>{
      if(!response.headersSent&&!response.destroyed){
        if(authenticated)signedRespond(409,{error:error instanceof Error&&/^update_[a-z_]+$/.test(error.message)?error.message:"update_failed"});
        else respond(response,403,{error:"update_not_authorized"});
      }
    });
  }).setTimeout(35_000);
}

export async function runStandaloneSupervisor(configPath:string,tailnet:boolean):Promise<void>{
  const config=loadSupervisorConfig(configPath);
  const root=privatePath(dirname(configPath),true);
  const initial:Version={sequence:config.initialSequence,commit:config.initialCommit,directory:realpathSync(config.initialDirectory)};
  const env:NodeJS.ProcessEnv={...process.env,QUESTBOARD_IDENTITY_PATH:resolveQuestBoardIdentityPath()};
  delete env.QUESTBOARD_UPDATE_CONFIG;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  for(const key of Object.keys(env))if(/^GIT_/i.test(key))delete env[key];
  const identity=resolveQuestBoardRuntimePaths(env,initial.directory,true).pinnedIdentity;
  if(!identity||!existsSync(identity.databasePath))fail("update_pinned_identity_required");
  verifyExistingUpdateDatabase(identity);
  if(within(root,initial.directory)||within(root,identity.workspacePath))fail("update_state_must_be_external");
  // Relative storage configuration must not drift when the release cwd changes.
  for(const name of ["QUESTBOARD_CODE_MAP_STORAGE_ROOT","XDG_DATA_HOME","XDG_STATE_HOME"]){
    const value=env[name as keyof typeof env];
    if(value&&!isAbsolute(value))fail("update_absolute_storage_required");
  }
  const releases=join(root,"releases");
  mkdirSync(releases,{recursive:true,mode:0o700});
  privatePath(releases,true);
  if(within(identity.databasePath,releases))fail("update_data_must_be_external");
  const lock=join(root,"supervisor.lock");
  mkdirSync(lock,{mode:0o700}); // stale lock is deliberately never auto-stolen
  const journalPath=join(root,"journal.json");
  const journal=readUpdateJournal(journalPath,initial,releases);
  const releaseDatabaseLock=acquireUpdateDatabaseLock(identity.databasePath);
  const preparer=(version:{installedSequence:number;installedCommit:string})=>new DaemonUpdatePreparer({
    ...version,enabled:true,authorize:()=>true,trustedPublicKey:config.trustedPublicKey,
    stagingRoot:releases,gitExecutable:config.gitExecutable,npmCliPath:config.npmCliPath,
  });
  const lifecycle=new UpdateLifecycle(journal,()=>atomicWriteUpdateJournal(journalPath,journal),{
    prepare:version=>preparer(version).prepare(),check:version=>preparer(version).check(),
    start:version=>startSupervisedDaemon(version,config,identity,env,tailnet),
    fingerprint:()=>databaseFingerprint(identity),
  });
  // Refuse to adopt any arbitrary running daemon. This supervisor is the
  // sole lifecycle owner and starts only its configured installation.
  const server=createUpdateControlServer(config,lifecycle);
  await new Promise<void>((ok,reject)=>{server.once("error",reject);server.listen(config.controlPort,"127.0.0.1",()=>ok());});
  let closing=false;
  const stop=async()=>{
    if(closing)return;
    closing=true;
    try{
      if(!await lifecycle.stop()){closing=false;console.error("QuestBoard supervisor busy or recovery required; not stopping");return;}
      await new Promise<void>((ok,reject)=>server.close(error=>error?reject(error):ok()));
      releaseDatabaseLock();
      rmdirSync(lock);
    }catch{closing=false;console.error("QuestBoard supervisor stop requires operator recovery");}
  };
  process.on("SIGINT",()=>{void stop();});
  process.on("SIGTERM",()=>{void stop();});
  await lifecycle.start().catch(()=>{console.error("QuestBoard supervisor startup requires operator recovery");});
  console.log("QuestBoard standalone update control listening on loopback");
}
