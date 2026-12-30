import os from "node:os";
import path from "node:path";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import { acquireFileLock } from "openclaw/plugin-sdk/file-lock";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { computeBackoff, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { WebSocket, WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { receiveUpload, receiveUploadStatus, serveDownload } from "./attachments.js";
import { getDevice, listDevices, mutateDevices, putDevice, removeDevice, setPreviewKey, updateDevice } from "./devices.js";
import { serveBonjour } from "./bonjour.js";
import { authCapabilities, watchAuthHealth, type AuthHealth, type AuthSource } from "./authhealth.js";
import { watchDirect } from "./hints.js";
import { bindAddresses, serveDirect, type DirectListener } from "./direct.js";
import {
  answering,
  BROWSER_INVITE,
  DIRECT,
  HOST_STATE,
  LIVE_ACTIVITY_PUSH,
  PUSH_PROXY,
  PEER_INFO,
  REMOTE_CONTROL,
  type DirectHints,
  type DeviceList,
  type DevicePatch,
  type Event,
  type Reaction,
  type PeerInfo,
  type RemoteSession,
} from "./envelope.js";
import { Hub, type HubOptions, type Link, type Request } from "./hub.js";
import { inOrderAcks, keyedQueue } from "./keyed-queue.js";
import type { HostKeys } from "./keys.js";
import { ActivityStore } from "./activitystore.js";
import { ActivityWatch } from "./activitywatch.js";
import type { OwnerTurnChange } from "./liveactivity.js";
import { LocalPairingFile, localPairingPath } from "./localpair.js";
import { Announcer, mintCode, pairer, pairingQuery, PendingPairings } from "./pairing.js";
import { hostStateFeed } from "./host-state.js";
import { RelaySession } from "./relay-session.js";
import { optedIn, remoteHostDirectory } from "./remote-host.js";
import { dispatchRemote, RemoteControl, type RemoteHostDriver } from "./remote-control.js";
import { devicePreviewKey, firstLine, previewPlaintext, pushTitle, sealPreview, threadRef } from "./push.js";
import { listCursors, mergeCursor } from "./reads.js";
import { b64u, decodeFrame, fingerprint, signFrame } from "./wire.js";

const PING = JSON.stringify({ type: "ping" });
const PONG = JSON.stringify({ type: "pong" });
const HEARTBEAT_MS = 30_000;
const BACKOFF = { initialMs: 1_000, maxMs: 30_000, factor: 2, jitter: 0.3 };
const BATCH_FRAMES = 16;
const BATCH_BYTES = 1024 * 1024 - 4096;

type Status = { connected: boolean; error?: string };

export type RelayHostOptions = {
  relayUrl: string;
  keys: HostKeys;
  signal: AbortSignal;
  log?: ChannelGatewayContext["log"];
  onStatus: (status: Status) => void;
  claim?: HubOptions["claim"];
  bind?: HubOptions["bind"];
  report?: HubOptions["report"];
  reported?: HubOptions["reported"];
  checkPluginUpdate?: HubOptions["checkPluginUpdate"];
  onMessage: HubOptions["onMessage"];
  liveTurn?: (convId: string) => Readonly<{ steps: number; startedAt: number }> | undefined;
  onReaction: (reaction: Reaction) => void;
  onRequest?: (event: Event, generation: boolean) => Promise<Event | undefined>;
  onStop?: (convId: string) => boolean | Promise<boolean>;
  inputModes?: PeerInfo["inputModes"];
  mediaMaxBytes: number;
  agent?: string;
  hostVersion?: string;
  authHealth?: AuthSource;
  ownerAllowFrom?: readonly (string | number)[];
  signInSessionKey?: string;
  directPort?: number;
  directBonjour?: boolean;
  strictPq?: boolean;
  remoteHost?: RemoteHostDriver;
};

export type Pairing = {
  link: string;
  webLink: string;
  fingerprint: string;
  expiresAt: number;
  devices: number;
  directOnly: boolean;
};

const browserEnabled = () => process.env.YOROZU_BROWSER_EPHEMERAL === "1";
const BROWSER_PREVIEW_RELAY = "wss://yorozu-browser-test-relay.yumi-f4f.workers.dev/";
const BROWSER_PREVIEW_ORIGIN = "https://yorozu-v4-staging.yumi-f4f.workers.dev";
const PAIR_WEB_LINK = "https://yorozu.yumi.to/pair";
const MINT_TIMEOUT_MS = 10_000;

const pending = new PendingPairings();
let host: {
  agent?: string;
  relayUrl: string;
  keys: HostKeys;
  log?: ChannelGatewayContext["log"];
  mint: (() => Promise<{ token: string; expiresAt: number }>) | null;
  hints: () => DirectHints | undefined;
  forget: (deviceKeys: string[]) => void;
  broadcast: (events: Event[], generationOnly?: boolean, interim?: boolean) => number;
  notify: ((convId: string, messageId: string, text: string) => Promise<void>) | null;
  activityTurn: (convId: string, change: OwnerTurnChange) => void;
  authHealth?: ReturnType<typeof watchAuthHealth>;
  remote?: RemoteControl;
} | null = null;

export function broadcast(events: Event[], generationOnly = false, interim = false): number {
  return host?.broadcast(events, generationOnly, interim) ?? 0;
}

export function remoteAvailable(agent: string): boolean {
  return !!host?.remote && host.agent === agent && optedIn(remoteHostDirectory(), host.keys.room);
}

export async function remoteStall(convId: string): Promise<Pick<RemoteSession, "convId" | "sessionId" | "state">> {
  if (!host?.remote) throw new Error("remote control is unavailable: the yorozu channel is not running on a Mac");
  const { sessionId, state } = await host.remote.stall(convId);
  return { convId, sessionId, state };
}

export function activityTurn(convId: string, change: OwnerTurnChange): void {
  host?.activityTurn(convId, change);
}

export function requestAuthHealthCheck(): void {
  host?.authHealth?.check();
}

export function modelCallEnded(event: Parameters<ReturnType<typeof watchAuthHealth>["modelCallEnded"]>[0]): void {
  host?.authHealth?.modelCallEnded(event);
}

export async function notifyReply(convId: string, messageId: string, text: string): Promise<void> {
  await host?.notify?.(convId, messageId, text);
}

export async function beginPairing(browser = false): Promise<Pairing> {
  const { link, webLink, fingerprint, expiresAt, directOnly } = await mintPairing(false, browser);
  return { link, webLink, fingerprint, expiresAt, directOnly, devices: (await listDevices()).length };
}

async function mintPairing(directOnly = false, browser = false): Promise<Omit<Pairing, "devices"> & { secret: string }> {
  if (!host) throw new Error("the yorozu channel reaches neither its relay nor its direct listener; check `openclaw channels status`");
  const { relayUrl, keys } = host;
  if (browser && (!browserEnabled() || !host.mint)) throw new Error("browser pairing is disabled or the relay is offline");
  const hints = browser ? undefined : host.hints();
  const code = await mintCode(directOnly ? null : host.mint, hints, directOnly ? undefined : host.log);
  const { token, expiresAt } = code;
  const browserOrigin = new URL(relayUrl).href === BROWSER_PREVIEW_RELAY ? BROWSER_PREVIEW_ORIGIN : "https://app.yorozu.yumi.to";
  const secret = pending.add(expiresAt, Date.now(), browser);
  const query = pairingQuery({ relayUrl, hostStatic: keys.static.publicKey, token, room: keys.room, secret, hints, browser, pq: true }) + (browser ? '&exp=' + expiresAt : '');
  return {
    link: `yorozu://pair?${query}`,
    webLink: browser ? browserOrigin + "/#pair=" + encodeURIComponent("yorozu://pair?" + query) : `${PAIR_WEB_LINK}#${query}`,
    fingerprint: fingerprint(keys.static.publicKey),
    expiresAt,
    directOnly: code.directOnly,
    secret,
  };
}

export async function unpairDevice(deviceKey: string): Promise<boolean> {
  return mutateDevices(async () => {
    const removed = await removeDevice(deviceKey);
    host?.forget([deviceKey]);
    return removed;
  });
}

async function stopRun(onStop: RelayHostOptions["onStop"], convId: string, log?: RelayHostOptions["log"]): Promise<boolean> {
  try {
    return (await onStop?.(convId)) === true;
  } catch (error) {
    log?.warn(`yorozu: stop failed ${convId}: ${String(error)}`);
    return false;
  }
}

export async function runRelayHost(opts: RelayHostOptions): Promise<void> {
  const { keys, signal, log } = opts;
  const peerInfo: PeerInfo = {
    ...PEER_INFO,
    name: os.hostname().replace(/\.local$/, ""),
    mediaMaxBytes: opts.mediaMaxBytes,
    ...(opts.agent && { agent: opts.agent }),
    ...(opts.hostVersion && { hostVersion: opts.hostVersion }),
    ...(opts.inputModes && { inputModes: opts.inputModes }),
  };
  const alerted = new Map<string, Set<string>>();

  const url = new URL(opts.relayUrl);
  url.searchParams.set("room", keys.room);

  const relaySession = new RelaySession();
  const announceOptions = {
    allowlist: async () => (await listDevices()).map((d) => d.signingPub),
    relaySend: () => relaySession.send,
    log,
  };
  const announcer = new Announcer(announceOptions);
  let direct: DirectListener | null = null;
  let hints: DirectHints | undefined;
  let stopWatching: (() => Promise<void>) | undefined;
  let health: AuthHealth | undefined;
  const healthCapabilities = authCapabilities(!!opts.authHealth, opts.ownerAllowFrom);
  let bonjour: Awaited<ReturnType<typeof serveBonjour>> | undefined;
  let closeLocal: (() => Promise<void>) | undefined;
  const relayLink: Link = { path: "relay", send: (payloads) => relaySession.frames?.(payloads) };

  const activities = new ActivityWatch({
    liveTurn: opts.liveTurn ?? (() => undefined),
    store: new ActivityStore(path.join(resolveStateDir(), "yorozu", "live-activities.json"), acquireFileLock),
    warn: (message) => log?.warn(message),
    send: (raw) => relaySession.send?.(raw),
    now: () => Date.now(),
    setTimer: (callback, delay) => setTimeout(callback, delay).unref(),
    clearTimer: (timer) => clearTimeout(timer),
    pairedDevices: async () => (await listDevices()).map((d) => d.signingPub),
  });

  await activities.start();
  let me!: NonNullable<typeof host>;
  let stopHostFeed: (() => void) | undefined;
  try {

  const deviceList = (deviceKey: string, roster: Awaited<ReturnType<typeof listDevices>>): Event => {
    const devices = roster.map((d) => ({
      id: d.signingPub,
      ...(d.name && { name: d.name }),
      pairedAt: d.pairedAt,
      push: d.push !== false,
      current: d.signingPub === deviceKey,
      kex: d.kex === "pq1" ? "pq1" as const : "classical" as const,
    }));
    return { kind: "device_list", data: { devices } satisfies DeviceList };
  };
  const notifyDevices = async (except: string) => {
    const roster = await listDevices();
    for (const key of hub.peers("devices")) {
      if (key !== except) hub.sendTo(key, [deviceList(key, roster)]);
    }
  };
  const patchDevice = async (patch: DevicePatch, deviceKey: string): Promise<Event> => {
    const device = await getDevice(patch.id);
    if (!device) return { kind: "device_list", data: { error: "unknown device" } };
    if (patch.removed) {
      await unpairDevice(patch.id);
      log?.info("yorozu: device removed from Settings");
    } else if (patch.name !== undefined || patch.push !== undefined) {
      await updateDevice(patch);
    }
    if (patch.name || patch.removed) await notifyDevices(deviceKey);
    return deviceList(deviceKey, await listDevices());
  };
  const syncHere = (convId: string, reader: string): void => {
    const marked = alerted.get(convId);
    alerted.delete(convId);
    const connected = hub.direct();
    const devices = [...(marked ?? [])].filter((key) => key !== reader && !connected.has(key));
    if (!devices.length) return;
    relaySession.send?.(JSON.stringify({ type: "notify", class: "sync", threadRef: threadRef(convId), devices }));
  };

  const hostFeed = hostStateFeed((data) => void hub.broadcast([{ kind: "host_state", data }]), (changed) => opts.remoteHost && new RemoteControl({
    driver: opts.remoteHost,
    broadcast: (events) => void hub.broadcast(events),
    sendTo: (deviceKey, events) => hub.sendTo(deviceKey, events),
    peers: (reachableOnly) => hub.peers(REMOTE_CONTROL, reachableOnly),
    hostStatePeers: () => hub.peers(HOST_STATE),
    changed,
    log,
  }));
  const { remote } = hostFeed;
  stopHostFeed = hostFeed.stop;

  async function dispatch({ deviceKey, event, reply, refuse, generation }: Request): Promise<boolean> {
    switch (event.kind) {
      case "reaction":
        opts.onReaction(event.data);
        return true;
      case "read_cursor": {
        const merged = await mergeCursor(event.data);
        hub.broadcast([{ kind: "read_cursor", data: merged }]);
        if (!merged.unread) syncHere(merged.convId, deviceKey);
        return true;
      }
      case "upload":
        reply(await receiveUpload(event.data, opts.mediaMaxBytes));
        return true;
      case "upload_status":
        reply(await receiveUploadStatus(event.data, opts.mediaMaxBytes));
        return true;
      case "download":
        reply([await serveDownload(event.data)]);
        return true;
      case "live_activity":
        activities.report(deviceKey, event.data);
        return true;
      case "push_token":
        if (relaySession.pushProxy && relaySession.send) relaySession.send(JSON.stringify({ type: "push", device: deviceKey, token: event.data.token }));
        else log?.info(`yorozu: push token dropped (the relay is ${relaySession.send ? "without pushProxy" : "unreachable"})`);
        return true;
      case "push_preview_key":
        await setPreviewKey(deviceKey, event.data.key);
        log?.info("yorozu: pq1 preview key stored");
        return true;
      case "error":
        log?.info(`yorozu: device error ${event.data.code}`);
        return true;
      case "remote_session":
      case "remote_signal":
        return dispatchRemote(remote, { deviceKey, event, reply }, log);
      case "input_stop":
        reply([{ kind: "input_stop", data: { convId: event.data.convId, ok: await stopRun(opts.onStop, event.data.convId, log) } }]);
        return true;
      case "device_list":
        reply([deviceList(deviceKey, await listDevices())]);
        return true;
      case "device_patch":
        reply([await patchDevice(event.data, deviceKey)]);
        return true;
      case "pair_invite":
        void (async () => {
          let answer: Event;
          const { target, requestId } = event.data;
          try {
            const { link, webLink, fingerprint, expiresAt } = await beginPairing(target === "browser");
            answer = { kind: "pair_invite", data: { target, requestId, link, webLink, fingerprint, expiresAt } };
            log?.info("yorozu: pairing code made for a paired device");
          } catch (error) {
            answer = { kind: "pair_invite", data: { target, requestId, error: error instanceof Error ? error.message : String(error) } };
          }
          reply([answer]);
        })();
        return true;
      case "cron_list":
      case "conv_list":
      case "history":
      case "conv_patch": {
        const answer = await opts.onRequest?.(event, generation);
        if (answer) reply([answer]);
        else if (event.kind !== "conv_patch") refuse({ code: "unsupported", message: `this host does not answer "${event.kind}"`, ...answering(event) });
        return true;
      }
      default:
        return false;
    }
  }

  const perDevice = keyedQueue((error) => log?.warn(`yorozu: relay message failed: ${String(error)}`));
  const hub: Hub = new Hub({
    keys,
    log,
    peerInfo: () => ({
      ...peerInfo,
      capabilities: [
        ...peerInfo.capabilities,
        ...(browserEnabled() ? [BROWSER_INVITE] : []),
        ...(activities.liveActivity ? [LIVE_ACTIVITY_PUSH] : []),
        ...(direct?.listening ? [DIRECT] : []),
        ...(relaySession.pushProxy ? [PUSH_PROXY] : []),
        ...healthCapabilities,
        ...(remote ? [REMOTE_CONTROL] : []),
      ],
    }),
    directHints: () => direct?.listening ? hints : undefined,
    authHealth: () => health,
    hostState: hostFeed.state,
    staticKeyOf: (deviceKey) => getDevice(deviceKey).then(
      (device) => device
        ? { ...(device.browser ? { browser: true as const } : { staticPub: device.staticPub }), ...(device.kex === "pq1" && { kex: device.kex }) }
        : { absent: true as const },
      () => ({ unread: true as const }),
    ),
    strictPq: opts.strictPq === true,
    pinPq: (deviceKey) => mutateDevices(async () => {
      const device = await getDevice(deviceKey);
      if (!device || device.kex === "pq1") return;
      await putDevice({ ...device, kex: "pq1" });
      log?.info("yorozu: device pinned to pq1");
    }),
    pair: pairer({
      pending,
      put: (device) => mutateDevices(async () => {
        if ((await getDevice(device.signingPub))?.browser) throw new Error("mode mismatch");
        return putDevice(device);
      }),
      forget: (deviceKeys) => me!.forget(deviceKeys),
      ...announceOptions,
    }, announcer),
    browser: browserEnabled() ? {
      canPair: (accepted, now) => pending.acceptsBrowser(accepted.payload.proof, b64u(accepted.deviceStatic), b64u(accepted.deviceSigningKey), now),
      authorize: (accepted, wasKnown, stillPending) => mutateDevices(async () => {
        const signingPub = b64u(accepted.deviceSigningKey);
        const existing = await getDevice(signingPub);
        if (!stillPending()) return false;
        if (wasKnown) return existing?.browser === true;
        if (existing || !pending.spend(accepted.payload.proof, b64u(accepted.deviceStatic), signingPub, Date.now(), true)) return false;
        const evicted = await putDevice({ browser: true, signingPub, pairedAt: Date.now(), push: false });
        me.forget(evicted);
        announcer.announce();
        return true;
      }),
    } : undefined,
    refused: (deviceKey) => relaySession.send?.(JSON.stringify({ type: "revoke", pubkey: deviceKey })),
    gone: (deviceKey) => remote?.gone(deviceKey),
    onPeer: async ({ deviceKey, event, reply }) => {
      if (event.kind !== "peer_info") return;
      const name = event.data.name?.trim().slice(0, 64);
      if (name) await mutateDevices(async () => {
        const device = await getDevice(deviceKey);
        if (device && !device.renamed && device.name !== name) {
          await putDevice({ ...device, name });
          await notifyDevices(deviceKey);
        }
      });
      const cursors = await listCursors();
      if (cursors.length) reply(cursors.map((data) => ({ kind: "read_cursor", data })));
    },
    checkPluginUpdate: opts.checkPluginUpdate,
    claim: opts.claim,
    bind: opts.bind,
    report: opts.report,
    reported: opts.reported,
    onMessage: opts.onMessage,
    dispatch,
  });

  me = (host = {
    agent: opts.agent,
    relayUrl: opts.relayUrl,
    keys,
    log,
    mint: null,
    hints: () => direct?.listening ? hints : undefined,
    broadcast: (events, generationOnly, interim) => hub.broadcast(events, generationOnly, interim),
    notify: null,
    forget: (deviceKeys) => {
      for (const key of deviceKeys) {
        hub.revoke(key);
        activities.forget(key, false);
        relaySession.send?.(JSON.stringify({ type: "revoke", pubkey: key }));
      }
    },
    activityTurn: (convId, change) => activities.turn(convId, change),
    remote,
  });

  if (opts.authHealth) {
    me.authHealth = watchAuthHealth({ source: opts.authHealth, log, signInSessionKey: opts.signInSessionKey, changed: (next) => {
      health = next;
      hub.broadcast([{ kind: "auth_health", data: next }]);
    } });
  }

  if (opts.directPort !== undefined) {
    const local = new LocalPairingFile({
      file: localPairingPath(resolveStateDir()),
      mint: () => mintPairing(true),
      pending: (secret) => pending.has(secret),
      log,
    });
    await local.close();
    const onSpend = (secret: string) => local.spent(secret);
    pending.onSpend = onSpend;
    closeLocal = async () => {
      if (pending.onSpend === onSpend) pending.onSpend = undefined;
      await local.close();
    };
    direct = await serveDirect({
      addresses: bindAddresses(os.networkInterfaces()),
      port: opts.directPort,
      keys,
      hub,
      server: (options) => new WebSocketServer(options),
      transmit: (socket, raw) =>
        void captureEffectAuthority()
          .initiate(() => socket.send(raw))
          .catch((error: unknown) => log?.warn(`yorozu: direct send failed: ${String(error)}`)),
      localPair: () => local.ensure(),
      log,
    });
    stopWatching = await watchDirect({ listener: direct, port: opts.directPort, log, changed: async (next) => {
      hints = next;
      if (next) hub.broadcast([{ kind: "direct_hints", data: next }]);
      if (opts.directBonjour !== false) {
        const addresses = next?.lan ?? [];
        if (!addresses.length) {
          await bonjour?.close();
          bonjour = undefined;
        } else if (bonjour) await bonjour.update(addresses);
        else bonjour = await serveBonjour({ hostStaticPub: keys.static.publicKey, port: opts.directPort!, addresses, log });
      }
    } });
    if (!direct.listening) log?.warn(`yorozu: direct listener could not bind port ${opts.directPort}; relay only`);
  }

  function connect(): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
      let registered = false;
      let pongDue = false;
      let queue = Promise.resolve();
      const acks = inOrderAcks((seq) => send(JSON.stringify({ type: "ack", seq })));
      const minting: { resolve: (t: { token: string; expiresAt: number }) => void; reject: (e: Error) => void }[] = [];

      const send = (raw: string): void => {
        if (ws.readyState !== WebSocket.OPEN) return;
        captureEffectAuthority()
          .initiate(() => ws.send(raw))
          .catch((error: unknown) => log?.warn(`yorozu: relay send failed: ${String(error)}`));
      };
      const sendFrames = (payloads: string[]): void => {
        let batch: { payload: string; sig: string }[] = [];
        let bytes = 0;
        const flush = () => {
          if (batch.length) send(JSON.stringify(batch.length === 1 ? { type: "frame", ...batch[0] } : { type: "frame", frames: batch }));
          batch = [];
          bytes = 0;
        };
        for (const payload of payloads) {
          const frame = { payload, sig: signFrame(keys.signing.privateKey, payload) };
          const size = payload.length + frame.sig.length + 32;
          if (batch.length === BATCH_FRAMES || (batch.length && bytes + size > BATCH_BYTES)) flush();
          batch.push(frame);
          bytes += size;
        }
        flush();
      };
      const notifyHere = async (convId: string, messageId: string, text: string): Promise<void> => {
        const body = firstLine(text);
        if (!body) return;
        const watching = hub.watching(convId);
        const devices = (await listDevices()).filter((device) => !device.browser && device.push !== false && !watching.has(device.signingPub));
        if (!devices.length) return log?.info("yorozu: notify skipped (every device has the app open or push off)");
        const marked = alerted.get(convId) ?? new Set<string>();
        for (const device of devices) marked.add(device.signingPub);
        alerted.set(convId, marked);
        const title = await pushTitle(convId);
        const plaintext = previewPlaintext({ b: body, c: "reply", e: threadRef(messageId), t: title, v: convId });
        const previews: Record<string, { n: string; c: string }> = {};
        for (const device of devices) {
          const key = plaintext && devicePreviewKey(keys.static.privateKey, device);
          if (key) previews[device.signingPub] = sealPreview(key, plaintext);
        }
        send(
          JSON.stringify({
            type: "notify",
            class: "reply",
            threadRef: threadRef(convId),
            eventRef: threadRef(messageId),
            ...(Object.keys(previews).length ? { previews } : {}),
            devices: devices.map((device) => device.signingPub),
          }),
        );
        log?.info(`yorozu: notify sent (${devices.length} device${devices.length === 1 ? "" : "s"}, ${watching.size} skipped)`);
      };

      async function receive(raw: string): Promise<void> {
        if (raw === PONG) {
          pongDue = false;
          return;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (msg.type) {
          case "nonce":
            if (typeof msg.nonce !== "string") return;
            return send(
              JSON.stringify({
                type: "register",
                pubkey: b64u(keys.signing.publicKey),
                nonceSig: signFrame(keys.signing.privateKey, msg.nonce),
              }),
            );
          case "registered": {
            registered = true;
            relayLink.noPhones = msg.phones === 0;
            const generation = activities.relayConnecting({ liveActivity: msg.liveActivity, activityTimestamp: msg.activityTimestamp, activityGeneration: msg.activityGeneration });
            relaySession.registered({ send, frames: sendFrames, pushProxy: msg.pushProxy === true });
            me.notify = notifyHere;
            me.mint = () =>
              new Promise((resolve, reject) => {
                const waiter = { resolve, reject };
                minting.push(waiter);
                setTimeout(() => {
                  const i = minting.indexOf(waiter);
                  if (i < 0) return;
                  minting.splice(i, 1);
                  reject(new Error("the relay did not answer the token request"));
                }, MINT_TIMEOUT_MS).unref();
                send(JSON.stringify({ type: "mint" }));
              });
            log?.info(`yorozu: registered at relay, room ${keys.room}`);
            opts.onStatus({ connected: true });
            announcer.announce();
            await announcer.idle();
            if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
            void activities.relayRegistered(generation)
              .catch((error: unknown) => log?.warn(`yorozu: Live Activity registration failed: ${String(error)}`));
            return;
          }
          case "pong":
            pongDue = false;
            return;
          case "frame": {
            const seq = Number.isSafeInteger(msg.seq) ? msg.seq as number : undefined;
            if (seq !== undefined) acks.take(seq);
            let handled: Promise<void> | undefined;
            try {
              if (typeof msg.payload === "string" && typeof msg.sig === "string") {
                const frame = decodeFrame(msg.payload);
                if (frame?.type === "init") await hub.handshake(msg.payload, msg.sig, relayLink);
                else if (frame?.type === "box") {
                  const opened = hub.open(frame, relayLink);
                  if (opened) handled = perDevice(opened.deviceKey, () => hub.handle(opened));
                }
              }
            } finally {
              if (seq !== undefined) {
                if (handled) void handled.then(() => acks.done(seq));
                else acks.done(seq);
              }
            }
            return;
          }
          case "token": {
            const waiter = minting.shift();
            if (typeof msg.token === "string" && Number.isSafeInteger(msg.expiresAt)) {
              waiter?.resolve({ token: msg.token, expiresAt: msg.expiresAt as number });
            } else waiter?.reject(new Error("the relay sent a malformed token"));
            return;
          }
          case "state":
            return log?.info(`yorozu: relay state: ${String(msg.state).slice(0, 64)}`);
          case "activityGone": {
            if (typeof msg.device !== "string") return;
            const target = msg.target;
            if (target === undefined) return activities.tokenGone(msg.device);
            if (target && typeof target === "object" && "token" in target && "generation" in target
              && typeof target.token === "string" && typeof target.generation === "number") {
              activities.tokenGone(msg.device, { token: target.token, generation: target.generation });
            }
            return;
          }
          case "phones":
            if (typeof msg.count !== "number") return;
            relayLink.noPhones = msg.count === 0;
            if (relayLink.noPhones) hub.relayGone();
            return;
          default:
            return;
        }
      }

      const heartbeat = setInterval(() => {
        if (pongDue) return ws.terminate();
        pongDue = true;
        send(PING);
      }, HEARTBEAT_MS);
      const stop = () => {
        ws.close(1000, "stopping");
        setTimeout(() => ws.terminate(), 1_000).unref();
      };
      signal.addEventListener("abort", stop, { once: true });

      ws.on("message", (data) => {
        queue = queue
          .then(() => receive(String(data)))
          .catch((error: unknown) => log?.warn(`yorozu: relay message failed: ${String(error)}`));
      });
      ws.on("error", (error) => {
        if (!signal.aborted) log?.warn(`yorozu: relay socket error: ${error.message}`);
      });
      ws.on("close", (code, reason) => {
        clearInterval(heartbeat);
        signal.removeEventListener("abort", stop);
        if (registered) {
          relaySession.closed();
          hub.browserRelayDown(relayLink);
          hub.relayGone(relayLink);
          activities.relayDown();
          me.mint = null;
          me.notify = null;
          for (const waiter of minting.splice(0)) waiter.reject(new Error("the relay connection closed"));
        }
        if (!signal.aborted) {
          const why = `relay closed (${code}${reason.length ? ` ${reason.toString().slice(0, 64)}` : ""})`;
          log?.warn(`yorozu: ${why}`);
          opts.onStatus({ connected: false, error: why });
        }
        resolve(registered);
      });
    });
  }

  let attempt = 0;
  while (!signal.aborted) {
    if (await connect()) attempt = 0;
    if (signal.aborted) break;
    const delay = computeBackoff(BACKOFF, ++attempt);
    log?.info(`yorozu: reconnecting in ${Math.round(delay / 100) / 10} s`);
    await sleepWithAbort(delay, signal).catch(() => {});
  }
  } finally {
    me?.authHealth?.stop();
    stopHostFeed?.();
    me?.remote?.stop();
    for (const close of [() => activities.stop(), () => stopWatching?.(), () => bonjour?.close(),
      () => direct?.close(), () => closeLocal?.()]) {
      try { await close(); } catch (error) {
        log?.warn(`yorozu: relay teardown failed (${(error as NodeJS.ErrnoException)?.code ?? "UNKNOWN"})`);
      }
    }
    if (host === me) host = null;
  }
}
