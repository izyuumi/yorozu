import {
  ATTACHMENTS,
  DIRECT,
  type DirectHints,
  encodeEvent,
  FAILURE_REASONS,
  negotiate,
  parseEvent,
  PRESENTATION,
  SESSION_REPORT,
  PROTOCOL_VERSION,
  REACTIONS,
  REPLIES,
  rejection,
  type ErrorInfo,
  type Event,
  type Message,
  type PeerInfo,
} from "./envelope.js";
import { AUTH_HEALTH, AUTH_LOGIN, authHealthForPeer, type AuthHealth } from "./authhealth.js";
import type { Claim } from "./ledger.js";
import { acceptHandshake, b64u, HANDSHAKE_MAX_AGE_MS, type Frame, type Keypair, type Session } from "./wire.js";

const TAKEN_MS = 24 * 60 * 60 * 1000;
const TAKEN_MAX = 10_000;

export const CLOSE = { unauthorized: 4101, replaced: 4102, tooLarge: 4103 } as const;

export type Log = { info: (message: string) => void; warn: (message: string) => void };
export type Path = "relay" | "direct";
export type Link = { path: Path; send: (payloads: string[]) => void; close?: (code: number, reason: string) => void };
export type DeviceSession =
  | { phase: "awaitingPeer"; session: Session; link: Link }
  | { phase: "live"; session: Session; link: Link; peer: PeerInfo; foreground?: string; active?: boolean; authHealthKey?: string };
export type Opened = { deviceKey: string; entry: DeviceSession; plain: Buffer };
export type Request = {
  deviceKey: string;
  event: Event;
  reply: (events: Event[]) => void;
  refuse: (data: ErrorInfo) => void;
};

export type StaticKey = { staticPub: string; kex?: "pq1" } | { absent: true } | { unread: true };

export type HubOptions = {
  keys: { static: Keypair; room: string };
  peerInfo: () => PeerInfo;
  staticKeyOf: (deviceKey: string) => Promise<StaticKey | string | null | undefined>;
  strictPq?: boolean;
  pinPq?: (deviceKey: string) => Promise<void>;
  pair?: (proof: string | undefined, staticPub: string, deviceKey: string, now: number, path: Path) => Promise<boolean>;
  refused?: (deviceKey: string) => void;
  directHints?: () => DirectHints | undefined;
  authHealth?: () => AuthHealth | undefined;
  onPeer?: (request: Request) => Promise<void>;
  claim?: (message: Message, deviceKey: string) => Claim | Promise<Claim>;
  report?: (deviceKey: string) => Promise<Event[]>;
  reported?: (messageIds: string[]) => void;
  onMessage: (message: Message, reply: Request["reply"]) => void;
  dispatch: (request: Request) => Promise<boolean>;
  log?: Log;
};

const withoutReason = (event: Event): Event => {
  if (event.kind !== "error" || (!("reason" in event.data) && !("provider" in event.data))) return event;
  const { reason: _reason, provider: _provider, ...data } = event.data;
  return { kind: "error", data };
};

export function downgrade(event: Event, peer: PeerInfo): Event {
  const authLogin = peer.capabilities.includes(AUTH_LOGIN);
  if (event.kind === "auth_health") return { kind: "auth_health", data: authHealthForPeer(event.data, authLogin) };
  if (!authLogin && event.kind === "reply" && event.data.signIn) {
    const { signIn: _, ...data } = event.data;
    event = { kind: "reply", data };
  }
  if (!peer.capabilities.includes(FAILURE_REASONS)) event = withoutReason(event);
  if (!peer.capabilities.includes(REPLIES)) {
    if (event.kind === "reply" && event.data.replyTo) {
      const { replyTo: _, ...reply } = event.data;
      event = { kind: "reply", data: reply };
    } else if (event.kind === "history" && "items" in event.data) {
      const items = event.data.items.map((item) => ("replyTo" in item ? { ...item, replyTo: undefined } : item));
      event = { kind: "history", data: { ...event.data, items } };
    }
  }
  if (!peer.capabilities.includes(REACTIONS) && event.kind === "history" && "items" in event.data) {
    const items = event.data.items.map((item) => ("reactions" in item ? { ...item, reactions: undefined } : item));
    event = { kind: "history", data: { ...event.data, items } };
  }
  if (!peer.capabilities.includes(PRESENTATION)) {
    if (event.kind === "reply" && event.data.presentation) {
      const { presentation: _, ...reply } = event.data;
      event = { kind: "reply", data: reply };
    } else if (event.kind === "history" && "items" in event.data && event.data.items.some((item) => "presentation" in item)) {
      const items = event.data.items.map((item) => {
        if (!("presentation" in item)) return item;
        const { presentation: _, ...rest } = item;
        return rest;
      });
      event = { kind: "history", data: { ...event.data, items } };
    }
  }
  if (peer.capabilities.includes(ATTACHMENTS) || event.kind !== "reply" || !event.data.attachments) return event;
  const { attachments, ...reply } = event.data;
  const lines = attachments.map((a) => `(Attachment: ${a.name}; update Yorozu to open it.)`);
  return { kind: "reply", data: { ...reply, text: [reply.text, ...lines].filter(Boolean).join("\n\n") } };
}

const seal = (session: Session, event: Event): string => session.seal(encodeEvent(event));

export class Hub {
  readonly served = new Map<string, DeviceSession>();
  private readonly bySid = new Map<string, string>();
  private readonly answered = new Map<string, number>();
  private readonly taken = new Map<string, number>();
  private readonly opts: HubOptions;

  constructor(opts: HubOptions) {
    this.opts = opts;
  }

  private drop(reason: string): null {
    this.opts.log?.info(`yorozu: handshake dropped (${reason})`);
    return null;
  }

  end(deviceKey: string, close?: { code: number; reason: string }): void {
    const old = this.served.get(deviceKey);
    if (!old) return;
    this.bySid.delete(b64u(old.session.sid));
    this.served.delete(deviceKey);
    if (close) old.link.close?.(close.code, close.reason);
  }

  revoke(deviceKey: string): void {
    this.end(deviceKey, { code: CLOSE.unauthorized, reason: "revoked" });
  }

  detach(link: Link): void {
    for (const [key, entry] of this.served) if (entry.link === link) this.end(key);
  }

  async handshake(payload: string, sig: string, link: Link): Promise<string | null> {
    const now = Date.now();
    const { keys } = this.opts;
    const accepted = acceptHandshake({ host: keys.static, room: keys.room, payload, sig, now });
    if (!accepted) return this.drop("invalid or stale");
    const classical = accepted.kex !== "pq1";
    if (classical && this.opts.strictPq) return this.drop("classical refused (strict)");
    const deviceKey = b64u(accepted.deviceSigningKey);
    const staticPub = b64u(accepted.deviceStatic);
    for (const [sid, until] of this.answered) if (until < now) this.answered.delete(sid);
    if (this.answered.has(accepted.sid)) return this.drop("replayed");
    const found = await this.opts.staticKeyOf(deviceKey).catch((): StaticKey => ({ unread: true }));
    const listed: StaticKey = typeof found === "string" ? { staticPub: found } : found ?? { absent: true };
    if ("unread" in listed) return this.drop("device allowlist unreadable");
    const pinned = "kex" in listed && listed.kex === "pq1";
    if (classical && pinned) return this.drop("classical refused (pinned)");
    const known = "staticPub" in listed && listed.staticPub === staticPub;
    const paired = !known && (await this.opts.pair?.(accepted.payload.proof, staticPub, deviceKey, now, link.path));
    if (!known && !paired) {
      if (link.path === "relay") this.opts.refused?.(deviceKey);
      return this.drop("device not allowlisted");
    }
    if (this.answered.has(accepted.sid)) return this.drop("replayed");
    this.answered.set(accepted.sid, accepted.payload.ts + HANDSHAKE_MAX_AGE_MS);
    const old = this.served.get(deviceKey);
    this.end(deviceKey, old && old.link !== link ? { code: CLOSE.replaced, reason: "replaced" } : undefined);
    this.served.set(deviceKey, { phase: "awaitingPeer", session: accepted.session, link });
    this.bySid.set(accepted.sid, deviceKey);
    link.send([accepted.response, seal(accepted.session, { kind: "peer_info", data: this.opts.peerInfo() })]);
    this.opts.log?.info(`yorozu: session open over ${link.path} (${this.served.size} device${this.served.size === 1 ? "" : "s"})`);
    if (!classical && (!pinned || !known)) await this.pin(deviceKey);
    return deviceKey;
  }

  private async pin(deviceKey: string): Promise<void> {
    try {
      await this.opts.pinPq?.(deviceKey);
    } catch (error) {
      this.opts.log?.warn(`yorozu: pq1 pin not recorded: ${String(error)}`);
    }
  }

  open(frame: Frame, link: Link): Opened | null {
    const deviceKey = frame.type === "box" ? this.bySid.get(b64u(frame.sid)) : undefined;
    const entry = deviceKey ? this.served.get(deviceKey) : undefined;
    const plain = entry?.link === link ? entry.session.open(frame) : null;
    if (!deviceKey || !entry || !plain) {
      this.opts.log?.info(`yorozu: dropped a frame no open session can read (${deviceKey ? "undecryptable" : "unknown session"})`);
      return null;
    }
    return { deviceKey, entry, plain };
  }

  async handle({ deviceKey, entry, plain }: Opened): Promise<void> {
    const { log } = this.opts;
    const event = parseEvent(plain);
    if (this.served.get(deviceKey) !== entry) return;
    const refuse = (data: ErrorInfo) => {
      log?.warn(`yorozu: refused a device event: ${data.code}: ${data.message}`);
      const now = this.served.get(deviceKey);
      if (now) now.link.send([seal(now.session, { kind: "error", data })]);
    };
    if (entry.phase === "live" && (event === null || event.kind === "invalid" || event.kind === "unknown")) {
      return refuse(rejection(event));
    }
    if (event === null || event.kind === "invalid" || event.kind === "unknown") {
      return refuse({ code: "bad_request", message: "the session must start with peer_info" });
    }
    const reply = (events: Event[]): boolean => {
      const now = this.served.get(deviceKey);
      if (now?.phase !== "live") return false;
      const allowed = events.map((answer) => downgrade(answer, now.peer));
      if (allowed.length) now.link.send(allowed.map((answer) => seal(now.session, answer)));
      for (const answer of allowed) {
        if (answer.kind === "auth_health") now.authHealthKey = JSON.stringify(answer.data);
      }
      return true;
    };
    const request: Request = { deviceKey, event, reply, refuse };
    if (entry.phase === "awaitingPeer") {
      if (event.kind !== "peer_info") return refuse({ code: "bad_request", message: "the session must start with peer_info" });
      const hostPeer = this.opts.peerInfo();
      if (negotiate(hostPeer, event.data) === null) {
        entry.link.send([seal(entry.session, { kind: "error", data: { code: "update_required", message: "no common protocol version" } })]);
        this.end(deviceKey);
        return log?.info("yorozu: session closed (update required)");
      }
      if (this.served.get(deviceKey) !== entry) return;
      const peer = hostPeer.capabilities.includes(AUTH_LOGIN) ? event.data : {
        ...event.data, capabilities: event.data.capabilities.filter((capability) => capability !== AUTH_LOGIN),
      };
      this.served.set(deviceKey, { phase: "live", session: entry.session, link: entry.link, peer });
      const hints = this.opts.directHints?.();
      if (hints && event.data.capabilities.includes(DIRECT)) reply([{ kind: "direct_hints", data: hints }]);
      const health = this.opts.authHealth?.();
      if (health && event.data.capabilities.includes(AUTH_HEALTH)) reply([{ kind: "auth_health", data: health }]);
      await this.opts.onPeer?.(request);
      if (event.data.capabilities.includes(SESSION_REPORT)) {
        const owed = await this.opts.report?.(deviceKey).catch((error: unknown) => {
          log?.warn(`yorozu: session report failed: ${String(error)}`);
          return [];
        });
        try {
          if (owed?.length && reply(owed)) {
            this.opts.reported?.(owed.flatMap((answer) => answer.kind === "error" && answer.data.messageId ? [answer.data.messageId] : []));
          }
        } catch (error) {
          log?.warn(`yorozu: session report send failed: ${String(error)}`);
        }
      }
      return log?.info(`yorozu: peer_info received (protocol ${PROTOCOL_VERSION})`);
    }
    if (event.kind === "message") {
      const { convId, messageId } = event.data;
      const claimed = this.opts.claim?.(event.data, deviceKey);
      const claim = claimed instanceof Promise ? await claimed : claimed;
      this.broadcast([{ kind: "delivered", data: { convId, messageId } }]);
      if (claim) {
        if (claim === "unavailable") return refuse({ code: "run_failed", message: "Sign-in could not be recorded. Try again.", convId, messageId });
        if (claim === "fresh") this.opts.onMessage(event.data, reply);
        return;
      }
      const now = Date.now();
      if (this.taken.has(messageId)) return;
      for (const [id, at] of this.taken) {
        if (at > now - TAKEN_MS && this.taken.size < TAKEN_MAX) break;
        this.taken.delete(id);
      }
      this.taken.set(messageId, now);
      return this.opts.onMessage(event.data, reply);
    }
    if (event.kind === "foreground") {
      if (this.served.get(deviceKey) !== entry) return;
      entry.foreground = event.data.convId ?? undefined;
      entry.active = event.data.active === true;
      return;
    }
    if (event.kind === "peer_info") return log?.info("yorozu: peer_info repeated; the first one stands");
    if (event.kind === "push_preview_key" && entry.session.kex !== "pq1") {
      return refuse({ code: "unsupported", message: "a preview key needs a pq1 session" });
    }
    if (!(await this.opts.dispatch(request))) refuse({ code: "unsupported", message: `a device cannot send "${event.kind}"` });
  }

  broadcast(events: Event[]): number {
    const live = [...this.served.values()].filter((entry) => entry.phase === "live");
    const takes = (event: Event, peer: PeerInfo) =>
      event.kind === "direct_hints" ? !!this.opts.directHints?.() && peer.capabilities.includes(DIRECT) :
        event.kind === "auth_health" ? peer.capabilities.includes(AUTH_HEALTH) :
        event.kind !== "reaction" || peer.capabilities.includes(REACTIONS);
    const out = new Map<Link, string[]>();
    for (const event of events) {
      for (const entry of live) {
        if (!takes(event, entry.peer)) continue;
        const payloads = out.get(entry.link) ?? [];
        const answer = downgrade(event, entry.peer);
        if (answer.kind === "auth_health") {
          const key = JSON.stringify(answer.data);
          if (key === entry.authHealthKey) continue;
          entry.authHealthKey = key;
        }
        payloads.push(seal(entry.session, answer));
        out.set(entry.link, payloads);
      }
    }
    for (const [link, payloads] of out) link.send(payloads);
    return live.length;
  }

  watching(convId: string): Set<string> {
    return new Set(
      [...this.served].filter(([, entry]) => entry.phase === "live" && (entry.active || entry.foreground === convId)).map(([key]) => key),
    );
  }

  direct(): Set<string> {
    return new Set([...this.served].filter(([, entry]) => entry.link.path === "direct").map(([key]) => key));
  }

  relayGone(): void {
    for (const entry of this.served.values()) {
      if (entry.phase !== "live" || entry.link.path !== "relay") continue;
      entry.foreground = undefined;
      entry.active = undefined;
    }
  }
}
