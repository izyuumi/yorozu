import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { ownerRuntime } from "./conversation-owner-fixture.ts";
const sdk = process.env.YOROZU_OPENCLAW_SDK;
if (!sdk) throw Error("missing SDK path");
const root = await fs.mkdtemp("/tmp/yorozu-v4-state-");
const dir = "/tmp/yorozu-iphone-v4-live";
await fs.mkdir(dir,{recursive:true,mode:0o700});
Object.assign(process.env,{HOME:root,OPENCLAW_STATE_DIR:root,YOROZU_BROWSER_EPHEMERAL:"1"});
const prefix = "openclaw/plugin-sdk/";
registerHooks({resolve(specifier, context, next) {
  if (specifier.startsWith(prefix)) return next(pathToFileURL(path.join(sdk,"dist/plugin-sdk",specifier.slice(prefix.length)+".js")).href,context);
  if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
    const ts = new URL(specifier.replace(/\.js$/,".ts"),context.parentURL);
    if (existsSync(ts)) return next(ts.href,context);
  }
  return next(specifier,context);
}});
const {resolveStateDir} = await import(prefix+"state-paths");
if (path.resolve(resolveStateDir()) !== path.resolve(root)) throw Error("test state is not isolated");
const owner = await ownerRuntime(new URL("../src/",import.meta.url));
const {runRelayHost,beginPairing,broadcast} = await import("../src/relay.ts");
const {ed25519Keypair,x25519Keypair,roomId} = await import("../src/wire.ts");
const signing = ed25519Keypair();
const keys = {signing,static:x25519Keypair(),room:roomId(signing.publicKey)};
const controller = new AbortController();
const relayUrl = "wss://yorozu-browser-test-relay.yumi-f4f.workers.dev/";
let ready=false, busy=false, seenCount=0;
const threads = new Map();
const summary = async () => {
  await fs.writeFile(dir+"/status.json",JSON.stringify({ready,paired:owner.stores.get("devices")?.size ?? 0,received:seenCount}),{mode:0o600});
};
const running = runRelayHost({
  relayUrl,keys,signal:controller.signal,mediaMaxBytes:1024,
  onStatus(status) { ready=status.connected; void summary(); },
  onMessage(message) {
    seenCount++;
    const ts=Date.now();
    const reply={convId:message.convId,messageId:randomUUID(),text:"Preview received: "+message.text,ts};
    threads.set(message.convId,[
      {kind:"user",id:message.messageId,seq:1,ts,text:message.text},
      {kind:"agent",id:reply.messageId,seq:2,ts,text:reply.text},
    ]);
    broadcast([{kind:"reply",data:reply}]);
    void summary();
  },
  onReaction() {},
  async onRequest(event) {
    if (event.kind==="conv_list") return {kind:"conv_list",data:{conversations:[...threads.keys()].map(convId=>({convId,updatedAt:Date.now(),rev:2}))}};
    if (event.kind==="history" && !("items" in event.data)) return {kind:"history",data:{...event.data,items:threads.get(event.data.convId)??[],more:false,rev:2}};
  },
});
async function mint() {
  if (busy || !ready) return;
  busy=true;
  try {
    try { await fs.unlink(dir+"/mint"); } catch (e) { if (e.code==="ENOENT") return; throw e; }
    const {webLink,expiresAt,fingerprint}=await beginPairing(true);
    await fs.writeFile(dir+"/invite.tmp",JSON.stringify({webLink,expiresAt,fingerprint}),{mode:0o600});
    await fs.rename(dir+"/invite.tmp",dir+"/invite.json");
  } finally { busy=false; }
}
const timer=setInterval(()=>{void mint().catch(()=>console.error("Could not mint disposable browser invitation"));void summary();},500);
const limit=setTimeout(()=>controller.abort(), 60*60_000);
process.once("SIGTERM",()=>controller.abort());
process.once("SIGINT",()=>controller.abort());
try { await running; }
finally {
  clearInterval(timer); clearTimeout(limit);
  await owner.close();
  await fs.rm(dir+"/invite.json",{force:true});
  await fs.rm(root,{recursive:true,force:true});
}
