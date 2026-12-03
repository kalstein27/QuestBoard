import { execFile, spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** An uncertain cleanup is not an ordinary build failure. The caller must
 * retain the stage, block further updates and require operator recovery. */
export class UpdateCleanupUncertain extends Error {
  constructor(){super("update_process_cleanup_uncertain");}
}
function groupExists(pid:number):boolean{
  try{process.kill(-pid,0);return true;}catch(error){
    if((error as NodeJS.ErrnoException).code==="ESRCH")return false;
    return true;
  }
}
async function stopGroup(pid:number):Promise<boolean>{
  try{process.kill(-pid,"SIGKILL");}catch(error){
    if((error as NodeJS.ErrnoException).code==="ESRCH")return true;
    return false;
  }
  for(let i=0;i<40;i++){
    if(!groupExists(pid))return true;
    await delay(50);
  }
  return !groupExists(pid);
}
async function stopWindowsTree(pid:number):Promise<void>{
  const root=process.env.SystemRoot;
  if(!root||!isAbsolute(root))return;
  await new Promise<void>(resolve=>{
    execFile(join(root,"System32","taskkill.exe"),["/PID",String(pid),"/T","/F"],
      {timeout:5000,windowsHide:true},()=>resolve());
  });
}

/** Own the POSIX process group, including npm's child shell and compiler.
 * Windows taskkill is best effort (not a Job Object), so a timeout there is
 * deliberately classified as uncertain even if the direct child exits. */
export async function runUpdateCommand(executable:string,args:readonly string[],cwd:string,env:NodeJS.ProcessEnv,timeoutMs=300_000):Promise<string>{
  const windows=process.platform==="win32";
  const child=spawn(executable,[...args],{cwd,env,shell:false,windowsHide:true,detached:!windows,stdio:["ignore","pipe","pipe"]});
  const chunks:Buffer[]=[];
  let bytes=0,failed=false,closed=false,cancelled=false;
  let abort!:()=>void;
  const cancellation=new Promise<"abort">(resolve=>{abort=()=>{cancelled=true;resolve("abort");};});
  const completed=new Promise<number|null>(resolve=>{
    child.once("error",()=>{failed=true;abort();});
    child.once("close",code=>{closed=true;resolve(code);});
  });
  const collect=(chunk:Buffer,stdout:boolean)=>{
    bytes+=chunk.length;
    if(bytes>1024*1024){abort();return;}
    if(stdout)chunks.push(chunk);
  };
  child.stdout.on("data",chunk=>collect(chunk,true));
  child.stderr.on("data",chunk=>collect(chunk,false));
  const timer=setTimeout(abort,timeoutMs);
  try{
    const result=await Promise.race([completed,cancellation]);
    const pid=child.pid;
    const leftover=!!pid&&!windows&&groupExists(pid);
    if(result==="abort"||cancelled||leftover){
      let cleaned=!pid;
      if(pid){
        if(windows){if(child.exitCode===null&&child.signalCode===null)await stopWindowsTree(pid);}
        else cleaned=await stopGroup(pid);
      }
      if(!closed)await Promise.race([completed,delay(3000)]);
      if(!cleaned||!closed) {
        child.stdout.destroy();child.stderr.destroy();child.unref();
        throw new UpdateCleanupUncertain();
      }
      throw Error("update_command_failed");
    }
    if(failed||result!==0)throw Error("update_command_failed");
    return Buffer.concat(chunks).toString("utf8");
  }finally{clearTimeout(timer);}
}
