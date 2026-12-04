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
const dir = process.env.YOROZU_RELEASE_SMOKE_STATE;
if (!dir || !dir.startsWith("/tmp/yorozu-release-smoke-")) throw Error("Missing disposable fixture path");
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
const {runRelayHost,beginPairing,broadcast,unpairDevice} = await import("../src/relay.ts");
const {ed25519Keypair,x25519Keypair,roomId} = await import("../src/wire.ts");
const stateFile = dir + "/fixture-state.json";
let durable;
try { durable = JSON.parse(await fs.readFile(stateFile, "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const restoreKey = record => ({publicKey: Buffer.from(record.publicKey, "base64"), privateKey: Buffer.from(record.privateKey, "base64")});
const storeKey = key => ({publicKey: key.publicKey.toString("base64"), privateKey: key.privateKey.toString("base64")});
const signing = durable ? restoreKey(durable.signing) : ed25519Keypair();
const keys = {signing, static: durable ? restoreKey(durable.static) : x25519Keypair(), room: roomId(signing.publicKey)};
for (const [namespace, entries] of durable?.stores ?? []) owner.stores.set(namespace, new Map(entries));
const controller = new AbortController();
const relayUrl = process.env.YOROZU_RELEASE_SMOKE_RELAY;
if (!["wss://yorozu-browser-test-relay.yumi-f4f.workers.dev/", "wss://relay.yumi.to/"].includes(relayUrl)) throw Error("Unexpected relay");
let ready=false, busy=false, seenCount=durable?.seenCount ?? 0;
const threads = new Map(durable?.threads);
const starter = randomUUID();
if (!durable) threads.set(starter, Array.from({length:65},(_,i)=>({kind:i%2?"agent":"user",id:randomUUID(),seq:i+1,ts:Date.now(),text:"Synthetic line "+(i+1)})));
const summary = async () => {
  await fs.writeFile(dir+"/status.json",JSON.stringify({ready,pid:process.pid,paired:owner.stores.get("devices")?.size ?? 0,received:seenCount}),{mode:0o600});
};
const running = runRelayHost({
  relayUrl,keys,signal:controller.signal,mediaMaxBytes:1024,
  onStatus(status) { ready=status.connected; void summary(); },
  onMessage(message) {
    seenCount++;
    const ts=Date.now();
    const reply={convId:message.convId,messageId:randomUUID(),text:"Preview received: "+message.text,ts};
    const prior=threads.get(message.convId)??[];
    const seq=(prior.at(-1)?.seq??0)+1;
    threads.set(message.convId,[...prior,
      {kind:"user",id:message.messageId,seq,ts,text:message.text},
      {kind:"agent",id:reply.messageId,seq:seq+1,ts,text:reply.text},
    ]);
    broadcast([{kind:"reply",data:reply}]);
    void summary();
  },
  onReaction() {},
  async onRequest(event) {
    if (event.kind==="conv_list") return {kind:"conv_list",data:{conversations:[...threads.keys()].map(convId=>({convId,updatedAt:Date.now(),rev:2}))}};
    if (event.kind==="history" && !("items" in event.data)) {
       const rows=(threads.get(event.data.convId)??[]).filter(row=>event.data.before===undefined||row.seq<event.data.before);
       return {kind:"history",data:{...event.data,items:rows.slice(-60),more:rows.length>60,rev:rows.length}};
    }
  },
});
async function mint() {
  if (busy || !ready) return;
  busy=true;
  try {
    let native=false;
    try { await fs.unlink(dir+"/mint"); } catch (e) {
      if (e.code!=="ENOENT") throw e;
      try { await fs.unlink(dir+"/mint-native"); native=true; } catch(e) { if(e.code==="ENOENT")return;throw e; }
    }
    const {link,webLink,expiresAt,fingerprint}=await beginPairing(!native);
    const name=native?"native-invite":"invite";
    const preview = native ? link : process.env.YOROZU_RELEASE_SMOKE_ORIGIN + new URL(webLink).hash;
    await fs.writeFile(dir+"/"+name+".tmp",JSON.stringify({link:preview,expiresAt,fingerprint}),{mode:0o600});
    await fs.rename(dir+"/"+name+".tmp",dir+"/"+name+".json");
  } finally { busy=false; }
}
async function revoke() {
  try { await fs.unlink(dir+"/revoke"); } catch (error) { if(error.code==="ENOENT")return;throw error; }
  for (const device of owner.stores.get("devices")?.keys() ?? []) await unpairDevice(device);
  await summary();
}
const timer=setInterval
(()=>{void mint().catch(()=>console.error("Could not mint disposable browser invitation"));void revoke().catch(()=>console.error('Disposable revocation failed'));void summary();},500);
const limit=setTimeout(()=>controller.abort(), 8*60_000);
process.once("SIGTERM",()=>controller.abort());
process.once("SIGINT",()=>controller.abort());
try { await running; }
finally {
  clearInterval(timer); clearTimeout(limit);
  await owner.close();
  await fs.writeFile(stateFile + ".tmp", JSON.stringify({
    signing: storeKey(keys.signing), static: storeKey(keys.static), seenCount,
    stores: [...owner.stores].map(([namespace, rows]) => [namespace, [...rows]]),
    threads: [...threads],
  }), {mode:0o600});
  await fs.rename(stateFile + ".tmp", stateFile);
  await fs.rm(dir+"/invite.json",{force:true});
  await fs.rm(root,{recursive:true,force:true});
}
