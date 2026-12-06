import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs";
import type { QuestBoardDaemonIdentity } from "./daemon-identity.js";

export function verifyExistingUpdateDatabase(identity:QuestBoardDaemonIdentity):void{
  // Verify the original database read-only BEFORE any repository migration.
  const path=identity.databasePath;
  if(!existsSync(path)||!lstatSync(path).isFile()||realpathSync.native(path)!==path)
    throw Error("update_database_identity_mismatch");
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const row=db.prepare("SELECT value FROM questboard_metadata WHERE key = 'database_id'").get();
    if(row?.value!==identity.databaseId)throw Error("update_database_identity_mismatch");
  }finally{db.close();}
}
export function updateDatabaseLockPath(databasePath:string):string{
  return realpathSync.native(databasePath)+".questboard-update.lock";
}
export function acquireUpdateDatabaseLock(databasePath:string):()=>void{
  const path=updateDatabaseLockPath(databasePath);
  mkdirSync(path,{mode:0o700}); // never steal an uncertain owner's lock
  return ()=>rmdirSync(path);
}
export function rejectOrdinaryDaemonDuringUpdate(databasePath:string):void{
  if(existsSync(databasePath)&&existsSync(updateDatabaseLockPath(databasePath)))
    throw Error("QuestBoard database is owned by a standalone update supervisor");
}
