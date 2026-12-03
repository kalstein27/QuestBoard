import { createHmac, timingSafeEqual } from "node:crypto";

export const UPDATE_NONCE = /^[a-f0-9]{64}$/;
export function updateProof(key:string, kind:"challenge"|"request"|"response", nonce:string, route:string, payload:string):string {
  return createHmac("sha256",Buffer.from(key,"hex"))
    .update(JSON.stringify(["questboard-update-control-v1",kind,nonce,route,payload])).digest("hex");
}
export function verifyUpdateProof(expected:string, actual:unknown):boolean {
  return typeof actual==="string" && UPDATE_NONCE.test(actual) &&
    timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(actual,"hex"));
}
