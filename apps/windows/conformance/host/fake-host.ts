import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Attachment, Message, Event, HistoryItem, ConvUpdate, ConvPatch, PeerInfo, Upload, UploadStatus, Download } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";
import type { AuthHealth } from "../../../../plugins/openclaw-yorozu/src/authhealth.ts";
import { randomUUID } from "node:crypto";
import type { Link } from "../../../../plugins/openclaw-yorozu/src/hub.ts";
import type { Receiver, Spool as SpoolType } from "../../../../plugins/openclaw-yorozu/src/spool.ts";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});
const { Hub } = await import("../../../../plugins/openclaw-yorozu/src/hub.ts");
const { CHUNK_BYTES, encodeEvent } = await import("../../../../plugins/openclaw-yorozu/src/envelope.ts");
const { Spool, receiveChunk, receiveStatus } = await import("../../../../plugins/openclaw-yorozu/src/spool.ts");
const { pairer, PendingPairings, pairingQuery } = await import("../../../../plugins/openclaw-yorozu/src/pairing.ts");
const { b64u, decodeFrame, ed25519Keypair, roomId, signFrame, x25519Keypair } = await import("../../../../plugins/openclaw-yorozu/src/wire.ts");
const { startRelay } = await import("../../../relay/src/index.ts");
const { connectMac, mintToken } = await import("../../../relay/src/testing.ts");
const { createPrivateKey } = await import("node:crypto");

type TransferHooks = {
  maxBytes?: number;
  spoolDir?: string;
  onUploadStatus?: (query: UploadStatus, reply: (events: Event[]) => void, next: (send?: (events: Event[]) => void) => Promise<void>) => Promise<void> | void;
  onUpload?: (upload: Upload, reply: (events: Event[]) => void, next: (send?: (events: Event[]) => void) => Promise<void>) => Promise<void> | void;
  onDownload?: (download: Download, reply: (events: Event[]) => void, next: (send?: (events: Event[]) => void) => Promise<void>) => Promise<void> | void;
};
type HistoryQuery = { convId: string; before?: number; requestId?: string };
type HostOptions = { peer?: Partial<PeerInfo>; authHealth?: () => AuthHealth | undefined; transfers?: TransferHooks; onHistory?: (query: HistoryQuery) => void };
export async function fakeHost(arg: string[] | HostOptions = {}) {
  const capabilities = Array.isArray(arg) ? arg : [];
  const opts: HostOptions = Array.isArray(arg) ? {} : arg;
  const transferHooks: TransferHooks = { ...opts.transfers };
  const relay = await startRelay(0);
  const signing = ed25519Keypair();
  const identity = { pub: b64u(signing.publicKey), priv: createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), signing.privateKey]), format: "der", type: "pkcs8" }) };
  const keys = { static: x25519Keypair(), room: roomId(signing.publicKey) };
  const pending = new PendingPairings();
  const devices = new Map<string, string>();
  const pinnedPq = new Set<string>();
  const paired = new Map<string, { pairedAt: number; push: boolean }>();
  let pairRegistrations = 0;
  const held = new Set<string>();
  const parked: (() => Promise<boolean>)[] = [];
  const invites: { link: string; webLink: string }[] = [];
  const messages: Message[] = [];
  const store = new Map<string,{title?:string;updatedAt:number;items:HistoryItem[]}>();
  const reactions: Extract<Event,{kind:"reaction"}>["data"][] = [];
  const hold = { reactions: false };
  const cursors = new Map<string, Extract<Event,{kind:"read_cursor"}>["data"]>();
  const patches: ConvPatch[] = [];
  const crons: { answer?: Extract<Event,{kind:"cron_list"}>["data"]; asked: number } = { asked: 0 };
  const clientPeers: PeerInfo[] = [];
  const uploads: Upload[] = [];
  const uploadStatuses: UploadStatus[] = [];
  const downloads: Download[] = [];
  const storedFiles = new Map<string, Attachment & { bytes: Buffer }>();
  let ownedSpoolDir: string | undefined;
  let spoolDir = transferHooks.spoolDir;
  let spool: SpoolType | undefined;
  const ensureSpool = async (): Promise<SpoolType> => {
    if (!spoolDir) {
      ownedSpoolDir = await mkdtemp(join(tmpdir(), "yorozu-spool-"));
      spoolDir = ownedSpoolDir;
    }
    spool ??= new Spool({ dir: spoolDir, chunkBytes: CHUNK_BYTES });
    return spool;
  };
  const hostPeerInfo = (): PeerInfo => ({ app: "conformance", protocolMin: 3, protocolMax: 3, capabilities: ["devices", "invite", "unversioned-wire", ...capabilities], ...opts.peer });
  const transferReceiver = async (): Promise<Receiver> => ({
    spool: await ensureSpool(),
    maxBytes: transferHooks.maxBytes ?? hostPeerInfo().mediaMaxBytes ?? 128 * 1024 * 1024,
    isStored: async id => storedFiles.has(id),
    store: async ({ meta, path: file }) => {
      const bytes = await readFile(file);
      storedFiles.set(meta.id, { id: meta.id, name: meta.name, mime: meta.mime, size: meta.size, bytes });
    },
  });
  const serveDownload = (request: Download): Event => {
    const file = storedFiles.get(request.attachmentId);
    if (!file) return { kind: "error", data: { code: "not_found", message: "attachment no longer available", attachmentId: request.attachmentId } };
    const count = Math.max(1, Math.ceil(file.bytes.length / CHUNK_BYTES));
    if (request.index >= count) return { kind: "error", data: { code: "not_found", message: "attachment no longer available", attachmentId: request.attachmentId } };
    const slice = file.bytes.subarray(request.index * CHUNK_BYTES, (request.index + 1) * CHUNK_BYTES);
    return { kind: "chunk", data: { attachmentId: request.attachmentId, index: request.index, count, data: slice.toString("base64") } };
  };
  let mac: Awaited<ReturnType<typeof connectMac>>;
  let link: Link;
  const announce = () => mac.send({ type: "devices", devices: [...devices.keys()] });
  const pair = pairer({ pending, put: async d => { pairRegistrations++; devices.set(d.signingPub, d.staticPub); paired.set(d.signingPub, { pairedAt: Date.now(), push: true }); announce(); return []; }, forget: () => {}, allowlist: async () => [...devices.keys()], relaySend: () => null });
  const hub = new Hub({
    keys, peerInfo: hostPeerInfo,
    authHealth: opts.authHealth,
    staticKeyOf: async key => {
      const staticPub = devices.get(key);
      if (!staticPub) return null;
      return pinnedPq.has(key) ? { staticPub, kex: "pq1" as const } : { staticPub };
    },
    pinPq: async key => { pinnedPq.add(key); },
    pair,
    refused: pubkey => mac.send({ type: "revoke", pubkey }),
    onMessage: message => {
      messages.push(message);
      const row=store.get(message.convId) ?? {updatedAt:Date.now(),items:[]};
      const seq=(row.items.at(-1)?.seq ?? 0)+1,ts=Date.now();
      const reply={convId:message.convId,messageId:randomUUID(),text:"echo: "+message.text,ts};
      row.items.push({kind:"user",id:message.messageId,seq,ts,text:message.text,...(message.attachments ? {attachments:message.attachments}:{})},{kind:"agent",id:reply.messageId,seq:seq+1,ts,text:reply.text});row.updatedAt=ts;store.set(message.convId,row);
      hub.broadcast([{kind:"run_started",data:message},{kind:"reply",data:reply}]);
    },
    dispatch: async function answer(request): Promise<boolean> {
      const { deviceKey, event, reply } = request;
      if (held.has(event.kind)) { parked.push(() => answer(request)); return true; }
      const deviceList = (): Event => ({ kind: "device_list", data: { devices: [...paired].map(([id, d]) => ({ id, pairedAt: d.pairedAt, push: d.push, current: id === deviceKey })) } });
      if (event.kind === "device_list") { reply([deviceList()]); return true; }
      if (event.kind === "device_patch") {
        const { id, push, removed } = event.data;
        const row = paired.get(id);
        if (!row) { reply([{ kind: "device_list", data: { error: "unknown device" } }]); return true; }
        if (removed) { devices.delete(id); paired.delete(id); announce(); mac.send({ type: "revoke", pubkey: id }); }
        else if (push !== undefined) row.push = push;
        reply([deviceList()]); return true;
      }
      if (event.kind === "pair_invite") {
        const query = await inviteQuery();
        const minted = { link: "yorozu://pair?" + query, webLink: "https://yorozu.yumi.to/pair#" + query };
        invites.push(minted);
        reply([{ kind: "pair_invite", data: { ...minted, fingerprint: "conformance", expiresAt: Date.now() + 600_000 } }]); return true;
      }
      if (event.kind === "conv_list") { reply([{ kind: "conv_list", data: { conversations: [...store].map(([convId,row])=>({convId,updatedAt:row.updatedAt,rev:row.items.length,...(row.title ? {title:row.title}:{})})).sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,2000) } }]); return true; }
      if (event.kind === "history") {
        const {convId, before, requestId}: HistoryQuery = event.data;
        if (opts.onHistory) { opts.onHistory(event.data); return true; }
        const entry = hub.served.get(deviceKey);
        const tagged = hostPeerInfo().capabilities.includes("history-request-id")
          && entry?.phase === "live" && entry.peer.capabilities.includes("history-request-id");
        const all=(store.get(convId)?.items ?? []).filter(i=>before===undefined || i.seq<before);
        const items=all.slice(-60);
        reply([{kind:"history",data:{convId,...(tagged && requestId ? {requestId} : {}),...(before===undefined ? {}:{before}),items,more:all.length>items.length,rev:store.get(convId)?.items.length ?? 0}}]);return true;
      }
      if (event.kind === "read_cursor") {
        const old=cursors.get(event.data.convId);const data={...event.data,ts:Math.max(old?.ts ?? 0,event.data.ts)};
        cursors.set(data.convId,data);hub.broadcast([{kind:"read_cursor",data}]);return true;
      }
      if (event.kind === "reaction") reactions.push(event.data);
      if (event.kind === "reaction" && capabilities.includes("reactions")) {
        const {convId,messageId,emoji,remove}=event.data;
        const item=store.get(convId)?.items.find(i=>i.id===messageId && (i.kind==="user" || i.kind==="agent"));
        if (hold.reactions || !item || !("text" in item) || (remove ? item.reactions?.user!==emoji : item.reactions?.user===emoji)) return true;
        item.reactions={...item.reactions,user:remove ? undefined : emoji};
        hub.broadcast([{kind:"reaction",data:{convId,messageId,emoji,...(remove ? {remove:true}:{}),by:"user"}}]);return true;
      }
      if (event.kind === "conv_patch") {
        const patch=event.data;patches.push(patch);const row=store.get(patch.convId);
        if (patch.deleted) {
          store.delete(patch.convId);
          cursors.delete(patch.convId);
          hub.broadcast([{kind:"conv_update",data:{convId:patch.convId,deleted:true}}]);
          return true;
        }
        if (!row) {hub.broadcast([{kind:"conv_update",data:{convId:patch.convId,deleted:true}}]);return true;}
        if (patch.title!==undefined) row.title=[...patch.title.trim()].slice(0,60).join("").trim() || undefined;
        hub.broadcast([{kind:"conv_update",data:{convId:patch.convId,...(row.title ? {title:row.title}:{})}}]);return true;
      }
      if (event.kind === "cron_list") { crons.asked++; if (crons.answer) reply([{kind:"cron_list",data:crons.answer}]); return true; }
      if (event.kind === "upload_status") {
        uploadStatuses.push(event.data);
        if (!hostPeerInfo().capabilities.includes("attachments")) return false;
        const next = async (send = reply) => { send(await receiveStatus(await transferReceiver(), event.data)); };
        if (transferHooks.onUploadStatus) await transferHooks.onUploadStatus(event.data, reply, next);
        else await next();
        return true;
      }
      if (event.kind === "upload") {
        uploads.push(event.data);
        if (!hostPeerInfo().capabilities.includes("attachments")) return false;
        const next = async (send = reply) => { send(await receiveChunk(await transferReceiver(), event.data)); };
        if (transferHooks.onUpload) await transferHooks.onUpload(event.data, reply, next);
        else await next();
        return true;
      }
      if (event.kind === "download") {
        downloads.push(event.data);
        if (!hostPeerInfo().capabilities.includes("attachments")) return false;
        const next = async (send = reply) => { send([serveDownload(event.data)]); };
        if (transferHooks.onDownload) await transferHooks.onDownload(event.data, reply, next);
        else await next();
        return true;
      }
      return false;
    },
    directHints: undefined,
    onPeer: async ({ event }) => { if (event.kind === "peer_info") clientPeers.push(event.data); },
    log: undefined,
  });
  async function reconnect() {
    mac = await connectMac(relay.port, identity);
    announce();
    link = { path: "relay", send(payloads) {
      for (let i = 0; i < payloads.length; i += 16) {
        const frames = payloads.slice(i, i + 16).map(payload => ({ payload, sig: signFrame(signing.privateKey, payload) }));
        mac.send(frames.length === 1 ? { type: "frame", ...frames[0] } : { type: "frame", frames });
      }
    } };
    const thisMac = mac;
    const thisLink = link;
    let chain = Promise.resolve();
    mac.ws.on("message", raw => {
      const value = JSON.parse(raw.toString());
      if (value.type !== "frame") return;
      chain = chain.then(async () => {
        const frame = decodeFrame(value.payload);
        if (frame?.type === "init") await hub.handshake(value.payload, value.sig, thisLink);
        else if (frame?.type === "box") { const opened = hub.open(frame, thisLink); if (opened) await hub.handle(opened); }
        if (typeof value.seq === "number") thisMac.send({ type: "ack", seq: value.seq });
      });
    });
    mac.ws.on("close", () => hub.detach(thisLink));
  }
  async function inviteQuery() { return pairingQuery({ relayUrl: `ws://127.0.0.1:${relay.port}`, hostStatic: keys.static.publicKey, token: await mintToken({ ...mac, next: async () => { while (true) { const value = await mac.next(); if (value.type === "token") return value; } } }), room: keys.room, secret: pending.add(Date.now() + 600_000) }); }
  await reconnect();
  return {
    relay, hub, devices, pinnedPq, messages, reactions, hold, reconnect, crons, cursors, patches, store,
    clientPeers, uploads, uploadStatuses, downloads, storedFiles, transferHooks,
    pairCount: () => pairRegistrations,
    hostInfo: () => ({ relay: `ws://127.0.0.1:${relay.port}`, room: keys.room, hostKey: b64u(keys.static.publicKey) }),
    seedDevice(signingPub: string, staticPub: string, deviceOpts?: { pq?: boolean }) {
      devices.set(signingPub, staticPub);
      paired.set(signingPub, { pairedAt: Date.now(), push: true });
      if (deviceOpts?.pq) pinnedPq.add(signingPub);
      announce();
    },
    stageOutbound(file: { id?: string; name: string; mime: string; bytes: Buffer }): Attachment {
      const attachment: Attachment = { id: file.id ?? randomUUID(), name: file.name, mime: file.mime, size: file.bytes.length };
      storedFiles.set(attachment.id, { ...attachment, bytes: file.bytes });
      return attachment;
    },
    sendRaw(event: Event) {
      for (const entry of hub.served.values()) {
        if (entry.phase !== "live") continue;
        entry.link.send([entry.session.seal(encodeEvent(event))]);
      }
    },
    restartSpool() { spool = undefined; },
    async dropSpool(id: string) { if (spool) await spool.drop(id); },
    broadcast(events: Event[]) {return hub.broadcast(events);},
    seed(convId: string, items: HistoryItem[]) {store.set(convId,{items,updatedAt:items.at(-1)?.ts ?? 0});},
    update(data: ConvUpdate) {
      if (data.deleted || data.archived) store.delete(data.convId);
      else {const row=store.get(data.convId) ?? {items:[],updatedAt:Date.now()};row.title=data.title;store.set(data.convId,row);}
      hub.broadcast([{kind:"conv_update",data}]);
    },
    held, invites,
    async parkedRequest() { const deadline = Date.now() + 8000; while (!parked.length) { assert.ok(Date.now() < deadline, "no request was parked"); await new Promise(r => setTimeout(r, 10)); } },
    async release() { held.clear(); for (const run of parked.splice(0)) await run(); },
    async link() { return "yorozu://pair?" + await inviteQuery(); },
    async close() { const closed = mac.closed; mac.ws.close(); await closed; },
    async stop() { await relay.close(); if (ownedSpoolDir) await rm(ownedSpoolDir, { recursive: true, force: true }); },
  };
}

export function probe(dir: string, extra: string[] = []) {
  const bin = process.env.YOROZU_PROBE_BIN;
  assert.ok(bin && existsSync(bin), "YOROZU_PROBE_BIN must point to the built probe");
  const child = spawn(bin, ["--dir", dir, "--fast", ...extra], { stdio: ["pipe", "pipe", "pipe"] });
  const events: any[] = [];
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const waiters = new Set<() => void>();
  createInterface({ input: child.stdout }).on("line", line => { events.push(JSON.parse(line)); for (const wake of waiters) wake(); });
  const exited = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", code => { if (code === 0) resolve(); else reject(new Error(`probe exit ${code}: ${stderr}`)); for (const wake of waiters) wake(); });
  });
  void exited.catch(() => {});
  return {
    child, events, exited,
    send(cmd: unknown) { child.stdin.write(JSON.stringify(cmd) + "\n"); },
    async wait(predicate: (event: any) => boolean, from = 0): Promise<any> {
      const deadline = Date.now() + 8000;
      while (true) {
        const event = events.slice(from).find(predicate); if (event) return event;
        if (Date.now() >= deadline || child.exitCode !== null) throw new Error(`probe wait failed: ${JSON.stringify(events)} ${stderr}`);
        await new Promise<void>(resolve => { const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve(); }; const timer = setTimeout(wake, Math.min(100, deadline - Date.now())); waiters.add(wake); });
      }
    },
    async quit() {
      if (child.exitCode === null) child.stdin.end('{"cmd":"quit"}\n');
      let timer: NodeJS.Timeout | undefined;
      const stuck = new Promise<never>((_, reject) => { timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`probe ignored quit: ${stderr}`)); }, 10_000); });
      try { await Promise.race([exited, stuck]); } finally { clearTimeout(timer); }
    },
  };
}
