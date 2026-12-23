import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import type { Event, RemoteSession, RemoteSignal, RemoteState, RemoteStatus } from "./envelope.js";
import type { Request } from "./hub.js";

export const TOKEN_MS = 120_000;
export const CONNECT_MS = 30_000;
export const LIVE_MS = 30 * 60_000;
const PROBE_MS = 15_000;
const OFFERS_MAX = 8;
const SPENT_MAX = 256;
const THUMBNAIL_MAX = 512 * 1024;

export type Thumbnail = { jpeg: string; width: number; height: number };
export type Probe = { locked: true } | { locked: false; thumbnail?: Thumbnail };
export type HostMessage =
  | { type: "offer" | "answer"; sdp: string }
  | { type: "ice"; candidate: string; sdpMid?: string; sdpMLineIndex?: number }
  | { type: "state"; state: "live" }
  | { type: "end"; reason?: string };
export type HostSession = { send: (message: HostMessage) => void; close: () => void };
export type RemoteHostDriver = {
  probe: (thumbnail: boolean) => Promise<Probe>;
  open: (listener: (message: HostMessage) => void) => HostSession;
};

type Timer = ReturnType<typeof setTimeout>;
type Log = { info: (message: string) => void; warn: (message: string) => void };
export type RemoteControlOptions = {
  driver: RemoteHostDriver;
  broadcast: (events: Event[]) => void;
  sendTo: (deviceKey: string, events: Event[]) => boolean;
  peers: () => string[];
  changed?: () => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  log?: Log;
};

type Offer = { convId: string; sessionId: string; tokens: Map<string, string>; expiresAt: number; timer: Timer };
type Live = { convId: string; sessionId: string; deviceKey: string; host?: HostSession; live: boolean; timer?: Timer };

const str = (value: unknown): value is string => typeof value === "string";
const short = (value: unknown): value is string => str(value) && value.length > 0 && value.length <= 64;
const dimension = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 8192;

const sameToken = (expected: string, given: string | undefined): boolean => {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function parseProbe(text: string): Probe | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const { locked, thumbnail, width, height } = value as Record<string, unknown>;
  if (locked === true) return { locked: true };
  if (locked !== false) return undefined;
  if (thumbnail === undefined) return { locked: false };
  if (!str(thumbnail) || !thumbnail.length || thumbnail.length > THUMBNAIL_MAX || !/^[A-Za-z0-9+/]+=*$/.test(thumbnail)) return undefined;
  if (!dimension(width) || !dimension(height)) return undefined;
  return { locked: false, thumbnail: { jpeg: thumbnail, width, height } };
}

export function parseHostLine(line: string): HostMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const m = value as Record<string, unknown>;
  switch (m.type) {
    case "offer":
    case "answer":
      return str(m.sdp) && m.sdp.length ? { type: m.type, sdp: m.sdp } : undefined;
    case "ice":
      if (!str(m.candidate) || !m.candidate.length) return undefined;
      return {
        type: "ice", candidate: m.candidate,
        ...(short(m.sdpMid) && { sdpMid: m.sdpMid }),
        ...(Number.isSafeInteger(m.sdpMLineIndex) && { sdpMLineIndex: m.sdpMLineIndex as number }),
      };
    case "state":
      return m.state === "live" ? { type: "state", state: "live" } : undefined;
    case "end":
      return { type: "end", ...(short(m.reason) && { reason: m.reason }) };
    default:
      return undefined;
  }
}

export function stateFor(reason: string, wasLive: boolean): RemoteState {
  if (reason === "locked") return "locked";
  if (reason === "error" || reason === "host_unavailable") return "failed";
  return wasLive || reason === "user" ? "ended" : "failed";
}

export class RemoteControl {
  private readonly offers = new Map<string, Offer>();
  private readonly spent = new Map<string, string>();
  private session?: Live;
  private stopped = false;
  private readonly opts: RemoteControlOptions;

  constructor(opts: RemoteControlOptions) {
    this.opts = opts;
  }

  get active(): { sessionId: string; deviceKey: string; live: boolean } | undefined {
    const s = this.session;
    return s && { sessionId: s.sessionId, deviceKey: s.deviceKey, live: s.live };
  }

  get status(): RemoteStatus | undefined {
    if (this.session) return this.session.live ? "live" : "connecting";
    return this.offers.size ? "pending" : undefined;
  }

  get pending(): number {
    return this.offers.size;
  }

  async stall(convId: string): Promise<RemoteSession> {
    const probe = await this.opts.driver.probe(true);
    if (this.stopped) throw new Error("remote control is stopped");
    const sessionId = randomUUID();
    if (probe.locked) {
      this.opts.log?.info("yorozu: remote stall while the Mac is locked");
      return this.emit({ convId, sessionId, state: "locked", reason: "locked" });
    }
    if (!probe.thumbnail) {
      this.opts.log?.warn("yorozu: remote stall without a screen capture");
      return this.emit({ convId, sessionId, state: "failed", reason: "capture_failed" });
    }
    while (this.offers.size >= OFFERS_MAX) this.expire(this.offers.keys().next().value!);
    const tokens = new Map(this.opts.peers().map((deviceKey) => [deviceKey, randomBytes(32).toString("base64url")]));
    const expiresAt = this.now() + TOKEN_MS;
    const timer = this.set(() => this.expire(sessionId), TOKEN_MS);
    this.offers.set(sessionId, { convId, sessionId, tokens, expiresAt, timer });
    this.opts.changed?.();
    const { jpeg, width, height } = probe.thumbnail;
    const data: RemoteSession = { convId, sessionId, state: "pending", expiresAt, thumbnail: jpeg, width, height };
    for (const [deviceKey, token] of tokens) this.opts.sendTo(deviceKey, [{ kind: "remote_session", data: { ...data, token } }]);
    this.opts.log?.info(`yorozu: remote session offered to ${tokens.size} device${tokens.size === 1 ? "" : "s"}`);
    return data;
  }

  async request(deviceKey: string, data: RemoteSession, answer: (events: Event[]) => void): Promise<void> {
    const capable = this.opts.peers().includes(deviceKey);
    if (data.action === "end") return capable ? this.end(deviceKey, data) : undefined;
    if (data.action !== "start") return;
    const { convId, sessionId } = data;
    if (!capable) return;
    const fail = (reason: string) => answer([{ kind: "remote_session", data: { convId, sessionId, state: "failed", reason } }]);
    const offer = this.offers.get(sessionId);
    if (!offer) return fail(this.spent.get(sessionId) ?? "token_invalid");
    const expected = offer.tokens.get(deviceKey);
    if (offer.convId !== convId || !expected || !sameToken(expected, data.token)) return fail("token_invalid");
    if (this.now() >= offer.expiresAt) {
      this.expire(sessionId);
      return fail("token_expired");
    }
    this.consume(offer, "token_replayed");
    if (this.session || this.stopped) {
      this.emit({ convId, sessionId, state: "failed", reason: "busy" });
      return;
    }
    const live: Live = { convId, sessionId, deviceKey, live: false };
    this.session = live;
    this.opts.changed?.();
    live.timer = this.set(() => this.finish(live, "connect_timeout"), CONNECT_MS);
    return this.launch(live);
  }

  private async launch(live: Live): Promise<void> {
    let probe: Probe;
    try {
      probe = await this.opts.driver.probe(false);
    } catch (error) {
      this.opts.log?.warn(`yorozu: remote host unavailable: ${error instanceof Error ? error.message : "unknown error"}`);
      this.finish(live, "host_unavailable");
      return;
    }
    if (this.session !== live) return;
    if (probe.locked) return this.finish(live, "locked");
    try {
      live.host = this.opts.driver.open((message) => this.fromHost(live, message));
    } catch {
      this.finish(live, "host_unavailable");
      return;
    }
    this.opts.log?.info("yorozu: remote session starting");
  }

  signal(deviceKey: string, data: RemoteSignal): boolean {
    const live = this.session;
    if (!live?.host || live.sessionId !== data.sessionId || live.deviceKey !== deviceKey) return false;
    if (data.type === "answer" && data.sdp) live.host.send({ type: "answer", sdp: data.sdp });
    else if (data.type === "ice" && data.candidate) {
      live.host.send({
        type: "ice", candidate: data.candidate,
        ...(data.sdpMid !== undefined && { sdpMid: data.sdpMid }),
        ...(data.sdpMLineIndex !== undefined && { sdpMLineIndex: data.sdpMLineIndex }),
      });
    } else return false;
    return true;
  }

  gone(deviceKey: string): void {
    for (const offer of this.offers.values()) offer.tokens.delete(deviceKey);
    if (this.session?.deviceKey === deviceKey) this.finish(this.session, "disconnected");
  }

  stop(): void {
    this.stopped = true;
    for (const offer of this.offers.values()) this.clear(offer.timer);
    this.offers.clear();
    this.opts.changed?.();
    if (this.session) this.finish(this.session, "stopped");
  }

  private end(deviceKey: string, { convId, sessionId }: RemoteSession): void {
    const offer = this.offers.get(sessionId);
    if (offer && offer.convId === convId) {
      this.consume(offer, "token_expired");
      this.emit({ convId, sessionId, state: "ended", reason: "dismissed" });
      return;
    }
    const live = this.session;
    if (live && live.sessionId === sessionId && live.convId === convId && live.deviceKey === deviceKey) this.finish(live, "user");
  }

  private fromHost(live: Live, message: HostMessage): void {
    if (this.session !== live) return;
    switch (message.type) {
      case "offer":
      case "ice":
        if (!this.opts.sendTo(live.deviceKey, [{ kind: "remote_signal", data: { sessionId: live.sessionId, ...message } }])) {
          this.finish(live, "disconnected");
        }
        return;
      case "state":
        if (live.live) return;
        live.live = true;
        this.clear(live.timer);
        live.timer = this.set(() => this.finish(live, "timeout"), LIVE_MS);
        this.opts.log?.info("yorozu: remote session live");
        this.emit({ convId: live.convId, sessionId: live.sessionId, state: "live" });
        return;
      case "end":
        this.finish(live, message.reason ?? "ended");
        return;
      default:
        return;
    }
  }

  private finish(live: Live, reason: string): void {
    if (this.session !== live) return;
    this.session = undefined;
    this.clear(live.timer);
    const offer = this.offers.get(live.sessionId);
    if (offer) this.consume(offer, "token_replayed");
    try {
      live.host?.close();
    } catch (error) {
      this.opts.log?.warn(`yorozu: remote host close failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    this.opts.log?.info(`yorozu: remote session over (${reason})`);
    this.emit({ convId: live.convId, sessionId: live.sessionId, state: stateFor(reason, live.live), reason });
  }

  private expire(sessionId: string): void {
    const offer = this.offers.get(sessionId);
    if (!offer) return;
    this.consume(offer, "token_expired");
    this.emit({ convId: offer.convId, sessionId, state: "ended", reason: "expired" });
  }

  private consume(offer: Offer, reason: string): void {
    this.clear(offer.timer);
    this.offers.delete(offer.sessionId);
    this.spent.set(offer.sessionId, reason);
    while (this.spent.size > SPENT_MAX) this.spent.delete(this.spent.keys().next().value!);
  }

  private emit(data: RemoteSession): RemoteSession {
    this.opts.broadcast([{ kind: "remote_session", data }]);
    this.opts.changed?.();
    return data;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private set(callback: () => void, ms: number): Timer {
    return this.opts.setTimer ? this.opts.setTimer(callback, ms) : setTimeout(callback, ms).unref();
  }

  private clear(timer: Timer | undefined): void {
    if (timer === undefined) return;
    if (this.opts.clearTimer) this.opts.clearTimer(timer);
    else clearTimeout(timer);
  }
}

export async function dispatchRemote(remote: RemoteControl | undefined, request: Pick<Request, "deviceKey" | "event" | "reply">, log?: Log): Promise<boolean> {
  const { deviceKey, event, reply } = request;
  if (!remote) return false;
  if (event.kind === "remote_session") {
    if (!event.data.action) return false;
    void remote.request(deviceKey, event.data, reply);
    return true;
  }
  if (event.kind !== "remote_signal") return false;
  if (!remote.signal(deviceKey, event.data)) log?.info("yorozu: remote signal for no live session dropped");
  return true;
}

type Spawn =(command: string, args: string[], options: { stdio: ["ignore" | "pipe", "pipe", "ignore"] }) => {
  stdin: NodeJS.WritableStream & { destroyed?: boolean } | null;
  stdout: NodeJS.ReadableStream | null;
  exitCode: number | null;
  kill: (signal?: NodeJS.Signals) => boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
};

export function helperDriver(binary = process.env.YOROZU_REMOTE_HOST || "yorozu-remote-host", spawn: Spawn = nodeSpawn as unknown as Spawn): RemoteHostDriver {
  return {
    probe: (thumbnail) => new Promise((resolve, reject) => {
      const child = spawn(binary, ["probe", ...(thumbnail ? ["--thumbnail"] : [])], { stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_MS);
      timer.unref();
      child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const probe = code === 0 ? parseProbe(Buffer.concat(chunks).toString("utf8")) : undefined;
        if (probe) resolve(probe);
        else reject(new Error(`remote host probe failed (${code ?? "killed"})`));
      });
    }),
    open: (listener) => {
      const child = spawn(binary, ["session"], { stdio: ["pipe", "pipe", "ignore"] });
      let ended = false;
      const end = (reason: string) => {
        if (ended) return;
        ended = true;
        listener({ type: "end", reason });
      };
      if (child.stdout) {
        createInterface({ input: child.stdout }).on("line", (line) => {
          const message = parseHostLine(line);
          if (!message || ended) return;
          if (message.type === "end") end(message.reason ?? "ended");
          else listener(message);
        });
      }
      child.stdin?.on("error", () => end("error"));
      child.on("error", () => end("host_unavailable"));
      child.on("close", (code) => end(code === 0 ? "ended" : "error"));
      return {
        send: (message) => {
          if (!ended && child.stdin && !child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`);
        },
        close: () => {
          ended = true;
          child.stdin?.end();
          setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
          }, 2_000).unref();
        },
      };
    },
  };
}
