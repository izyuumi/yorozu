import {
  answering,
  ATTACHMENTS,
  CONVERSATION_GENERATION,
  DIRECT,
  type DirectHints,
  encodeEvent,
  FAILURE_REASONS,
  HISTORY_REPAIR,
  HOST_STATE,
  type HostState,
  INPUT_MODES,
  isInputMode,
  negotiate,
  parseEvent,
  PRESENTATION,
  PQ_KEX,
  SESSION_REPORT,
  PROTOCOL_VERSION,
  REACTIONS,
  REMOTE_CONTROL,
  REPLIES,
  rejection,
  type ErrorInfo,
  type Event,
  type Message,
  type PeerInfo,
} from "./envelope.js";
import { legacyConversation, supportsGeneration } from "./generation-wire.js";
import { AUTH_HEALTH, AUTH_LOGIN, authHealthForPeer, type AuthHealth } from "./authhealth.js";
import type { Claim } from "./ledger.js";
import { acceptHandshake, b64u, HANDSHAKE_MAX_AGE_MS, type AcceptedHandshake, type Frame, type Keypair, type Session } from "./wire.js";

const TAKEN_MS = 24 * 60 * 60 * 1000;
const TAKEN_MAX = 10_000;
const TYPING_REPEAT_MS = 10_000;
const TYPING_SHOWN_MS = 30_000;

const untagged = <T extends { requestId?: string }>(data: T): T => ({ ...data, requestId: undefined });

export const CLOSE = { unauthorized: 4101, replaced: 4102, tooLarge: 4103 } as const;

export type Log = { info: (message: string) => void; warn: (message: string) => void };
export type Path = "relay" | "direct";
export type Link = { path: Path; noPhones?: boolean; send: (payloads: string[]) => void; close?: (code: number, reason: string) => void };
export type DeviceSession = { browser?: true } & (
  | { phase: "awaitingPeer"; offeredGeneration?: boolean; session: Session; link: Link }
  | { phase: "live"; session: Session; link: Link; peer: PeerInfo; unreachable?: boolean; foreground?: string; active?: boolean; authHealthKey?: string });
export type Opened = { deviceKey: string; entry: DeviceSession; plain: Buffer };
export type Request = {
  generation: boolean;
  deviceKey: string;
  event: Event;
  reply: (events: Event[]) => void;
  refuse: (data: ErrorInfo) => void;
};

export type StaticKey = (({ browser: true } | { staticPub: string }) & { kex?: "pq1" }) | { absent: true } | { unread: true };

export type HubOptions = {
  keys: { static: Keypair; room: string };
  peerInfo: () => PeerInfo;
  staticKeyOf: (deviceKey: string) => Promise<StaticKey | string | null | undefined>;
  strictPq?: boolean;
  pinPq?: (deviceKey: string) => Promise<void>;
  pair?: (proof: string | undefined, staticPub: string, deviceKey: string, now: number, path: Path) => Promise<boolean>;
  browser?: {
    canPair: (accepted: AcceptedHandshake, now: number) => boolean;
    authorize: (accepted: AcceptedHandshake, wasKnown: boolean, stillPending: () => boolean) => Promise<boolean>;
  };
  refused?: (deviceKey: string) => void;
  gone?: (deviceKey: string) => void;
  directHints?: () => DirectHints | undefined;
  authHealth?: () => AuthHealth | undefined;
  hostState?: () => HostState;
  checkPluginUpdate?: (minimum: string) => Promise<void>;
  onPeer?: (request: Request) => Promise<void>;
  claim?: (message: Message, deviceKey: string) => Claim | Promise<Claim>;
  bind?: (message: Message, deviceKey: string) => Promise<boolean>;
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
  if (!supportsGeneration(peer)) event = legacyConversation(event);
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

type BrowserChallenge = { deviceKey: string; entry: DeviceSession; accepted: AcceptedHandshake; known: boolean; expires: number; confirming?: boolean };

const seal = (session: Session, event: Event): string => session.seal(encodeEvent(event));

export function browserOutput(event: Event): Event[] {
  event = legacyConversation(event);
  if (event.kind === "error") return [withoutReason(event)];
  if (event.kind === "reply") {
    const {convId, messageId, text, ts} = event.data;
    return [{kind: "reply", data: {convId, messageId, text, ts}}];
  }
  if (event.kind === "history" && "items" in event.data) {
    const items = event.data.items.flatMap((item) => item.kind === "user" || item.kind === "agent"
      ? [{kind: item.kind, id: item.id, seq: item.seq, ts: item.ts, text: item.text}] : []);
    return [{kind: "history", data: {...event.data, items, browserOldest: event.data.items[0]?.seq}}];
  }
  return ["conv_list", "conv_update", "delivered", "run_started", "typing", "error"].includes(event.kind) ? [event] : [];
}

export class Hub {
  readonly served = new Map<string, DeviceSession>();
  private readonly bySid = new Map<string, string>();
  private readonly answered = new Map<string, number>();
  private readonly browserChallenges = new Map<string, BrowserChallenge>();
  private readonly taken = new Map<string, number>();
  private readonly typing = new Map<string, { event: Extract<Event, { kind: "typing" }>; at: number }>();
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
    this.opts.gone?.(deviceKey);
  }

  revoke(deviceKey: string): void {
    for (const [sid, challenge] of this.browserChallenges) if (challenge.deviceKey === deviceKey) this.browserChallenges.delete(sid);
    this.end(deviceKey, { code: CLOSE.unauthorized, reason: "revoked" });
  }

  detach(link: Link): void {
    for (const [sid, value] of this.browserChallenges) if (value.entry.link === link) this.browserChallenges.delete(sid);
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
    if (accepted.browser) {
      const browser = this.opts.browser;
      if (!browser || link.path !== "relay") return this.drop("browser mode unavailable");
      const known = "browser" in listed;
      if (!known && (!("absent" in listed) || !browser.canPair(accepted, now))) return this.drop("browser not authorized");
      for (const [sid, challenge] of this.browserChallenges) if (challenge.expires <= now) this.browserChallenges.delete(sid);
      if (this.answered.has(accepted.sid) || this.bySid.has(accepted.sid) || this.browserChallenges.has(accepted.sid) ||
          this.browserChallenges.size >= 32 || this.answered.size >= 4096) return this.drop("browser init replayed or at capacity");
      this.answered.set(accepted.sid, now + 2 * HANDSHAKE_MAX_AGE_MS);
      const entry: DeviceSession = { phase: "awaitingPeer", session: accepted.session, link, browser: true };
      this.browserChallenges.set(accepted.sid, { deviceKey, entry, accepted, known, expires: now + 15_000 });
      link.send([accepted.response]);
      return deviceKey;
    }
    if ("browser" in listed) return this.drop("mode mismatch");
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
    const offered = this.opts.peerInfo();
    this.served.set(deviceKey, { phase: "awaitingPeer", offeredGeneration: supportsGeneration(offered), session: accepted.session, link });
    this.bySid.set(accepted.sid, deviceKey);
    link.send([accepted.response, seal(accepted.session, { kind: "peer_info", data: offered })]);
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
    const pending = frame.type === "box" ? this.browserChallenges.get(b64u(frame.sid)) : undefined;
    if (pending?.entry.link === link && !pending.confirming && pending.expires > Date.now()) {
      const plain = pending.entry.session.open(frame);
      return plain ? { deviceKey: pending.deviceKey, entry: pending.entry, plain } : null;
    }
    const deviceKey = frame.type === "box" ? this.bySid.get(b64u(frame.sid)) : undefined;
    const entry = deviceKey ? this.served.get(deviceKey) : undefined;
    const plain = entry?.link === link ? entry.session.open(frame) : null;
    if (!deviceKey || !entry || !plain) {
      this.opts.log?.info(`yorozu: dropped a frame no open session can read (${deviceKey ? "undecryptable" : "unknown session"})`);
      return null;
    }
    if (entry.phase === "live" && !link.noPhones) entry.unreachable = false;
    return { deviceKey, entry, plain };
  }

  async handle({ deviceKey, entry, plain }: Opened): Promise<void> {
    const { log } = this.opts;
    let event = parseEvent(plain);
    const sid = entry.browser ? b64u(entry.session.sid) : undefined;
    const challenge = sid ? this.browserChallenges.get(sid) : undefined;
    if (sid && challenge?.entry === entry) {
      if (challenge.confirming) return;
      if (event?.kind !== "peer_info" || negotiate(this.opts.peerInfo(), event.data) === null ||
          !event.data.capabilities.includes("browser-ephemeral-v1")) { this.browserChallenges.delete(sid); return; }
      challenge.confirming = true;
      const stillPending = () => this.browserChallenges.get(sid) === challenge && challenge.expires > Date.now();
      if (!stillPending() || !(await this.opts.browser?.authorize(challenge.accepted, challenge.known, stillPending)) || !stillPending()) {
        this.browserChallenges.delete(sid);
        return;
      }
      this.browserChallenges.delete(sid);
      const old = this.served.get(deviceKey);
      this.end(deviceKey, old && old.link !== entry.link ? { code: CLOSE.replaced, reason: "replaced" } : undefined);
      this.served.set(deviceKey, entry);
      this.bySid.set(sid, deviceKey);
      const hostPeer = this.opts.peerInfo();
      entry.link.send([seal(entry.session, { kind: "peer_info", data: {
        ...hostPeer, capabilities: ["browser-ephemeral-v1", PQ_KEX],
      } })]);
      if (challenge.accepted.kex === "pq1") await this.pin(deviceKey);
    }
    if (this.served.get(deviceKey) !== entry) return;
    const generation = entry.phase === "live" && !entry.browser && supportsGeneration(entry.peer);
    const taggedHistory = event?.kind === "history" && event.data.requestId !== undefined;
    const repair = taggedHistory && entry.phase === "live" && entry.peer.capabilities.includes(HISTORY_REPAIR);
    const refuse = (data: ErrorInfo) => {
      log?.warn(`yorozu: refused a device event: ${data.code}: ${data.message}`);
      const now = this.served.get(deviceKey);
      if (!now || (now.session !== entry.session && (taggedHistory || generation || (now.phase === "live" && supportsGeneration(now.peer))))) return;
      const error: Event = { kind: "error", data };
      now.link.send([seal(now.session, generation ? error : legacyConversation(error))]);
    };
    if (entry.phase === "live" && (event === null || event.kind === "invalid" || event.kind === "unknown")) {
      return refuse(rejection(event));
    }
    if (event === null || event.kind === "invalid" || event.kind === "unknown") {
      return refuse({ code: "bad_request", message: "the session must start with peer_info" });
    }
    if (generation) {
      const number = (value: unknown) => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
      const invalid = event.kind === "conv_list" ? !number(event.data.journalAfter) || !number(event.data.journalThrough)
        : event.kind === "history" ? !number(event.data.generation)
        : event.kind === "message" && (!number(event.data.generation) || typeof event.data.turnId !== "string" || !event.data.turnId);
      if (invalid) return refuse({ code: "bad_request", message: "invalid conversation generation request", ...answering(event),
        ...("convId" in event.data && { convId: event.data.convId ?? undefined }) });
    }
    const reply = (events: Event[]): boolean => {
      const now = this.served.get(deviceKey);
      if (now?.phase !== "live" || (now.session !== entry.session && (repair || generation || supportsGeneration(now.peer)))) return false;
      const answers = now.session === entry.session ? events : events.flatMap((answer): Event[] => {
        if (answer.kind === "error" && taggedHistory) return [];
        if (answer.kind === "history") return [{ kind: "history", data: untagged(answer.data) }];
        return [answer];
      });
      const current = answers.flatMap((answer) => answer.kind === "history" && "items" in answer.data && answer.data.before === undefined
        ? [answer, ...this.working(answer.data.convId)] : [answer]);
      const allowed = now.browser ? current.flatMap(browserOutput) : current.map((answer) => downgrade(answer, now.peer));
      if (allowed.length) now.link.send(allowed.map((answer) => seal(now.session, answer)));
      for (const answer of allowed) {
        if (answer.kind === "auth_health") now.authHealthKey = JSON.stringify(answer.data);
      }
      return true;
    };
    if (!generation) {
      if (event.kind === "message") event = legacyConversation(event);
      if (event.kind === "history") {
        const { generation: _, ...data } = event.data;
        event = { kind: "history", data };
      }
      if (event.kind === "conv_list") {
        const { journalAfter: _, journalThrough: __, ...data } = event.data;
        event = { kind: "conv_list", data };
      }
    }
    const request: Request = { deviceKey, event, reply, refuse, generation };
    if (entry.phase === "awaitingPeer") {
      if (event.kind !== "peer_info") return refuse({ code: "bad_request", message: "the session must start with peer_info" });
      if (!entry.browser && event.data.min_plugin_version) {
        const warn = (error: unknown) => log?.warn(`yorozu: plugin update check failed: ${error instanceof Error ? error.message : "unknown error"}`);
        try {
          void this.opts.checkPluginUpdate?.(event.data.min_plugin_version).catch(warn);
        } catch (error) {
          warn(error);
        }
      }
      const hostPeer = this.opts.peerInfo();
      if (negotiate(hostPeer, event.data) === null) {
        entry.link.send([seal(entry.session, { kind: "error", data: { code: "update_required", message: "no common protocol version" } })]);
        this.end(deviceKey);
        return log?.info("yorozu: session closed (update required)");
      }
      if (this.served.get(deviceKey) !== entry) return;
      const peer = { ...event.data, capabilities: event.data.capabilities.filter(capability =>
        (capability !== AUTH_LOGIN || hostPeer.capabilities.includes(AUTH_LOGIN)) &&
        (capability !== CONVERSATION_GENERATION || (!entry.browser && entry.offeredGeneration))
      ) };
      this.served.set(deviceKey, { phase: "live", session: entry.session, link: entry.link, peer, ...(entry.browser && { browser: true }) });
      const hints = entry.browser ? undefined : this.opts.directHints?.();
      if (hints && event.data.capabilities.includes(DIRECT)) reply([{ kind: "direct_hints", data: hints }]);
      const health = entry.browser ? undefined : this.opts.authHealth?.();
      if (health && event.data.capabilities.includes(AUTH_HEALTH)) reply([{ kind: "auth_health", data: health }]);
      if (!entry.browser && this.opts.hostState && event.data.capabilities.includes(HOST_STATE)) {
        reply([{ kind: "host_state", data: this.opts.hostState() }]);
      }
      await this.opts.onPeer?.(request);
      if (!entry.browser && event.data.capabilities.includes(SESSION_REPORT)) {
        const report = await this.opts.report?.(deviceKey).catch((error: unknown) => {
          log?.warn(`yorozu: session report failed: ${String(error)}`);
          return [];
        });
        try {
          const owed = report?.filter(event => event.kind !== "input_state" || peer.capabilities.includes(INPUT_MODES));
          if (owed?.length && reply(owed)) {
            this.opts.reported?.(owed.flatMap((answer) => answer.kind === "error" && answer.data.messageId ? [answer.data.messageId] : []));
          }
        } catch (error) {
          log?.warn(`yorozu: session report send failed: ${String(error)}`);
        }
      }
      const typing = this.recentTyping();
      if (typing.length) reply(typing);
      return log?.info(`yorozu: peer_info received (protocol ${PROTOCOL_VERSION})`);
    }
    if (entry.browser && !["message", "history", "conv_list", "foreground", "peer_info"].includes(event.kind)) {
      return refuse({ code: "unsupported", message: "browser devices can only chat" });
    }
    if (event.kind === "message") {
      if (entry.browser && (Object.keys(event.data).length !== 3 || !event.data.text.trim() || event.data.text.length > 60_000)) {
        return refuse({ code: "unsupported", message: "browser messages accept only text", convId: event.data.convId, messageId: event.data.messageId });
      }
      const { convId, messageId } = event.data;
      if (!(entry.phase === "live" && entry.peer.capabilities.includes(INPUT_MODES) && isInputMode(event.data.mode))) delete event.data.mode;
      if (this.opts.bind) {
        try {
          if (!await this.opts.bind(event.data, deviceKey)) return refuse({
            code: "bad_request", message: "conversation generation changed", convId, messageId,
            generation: event.data.generation, turnId: event.data.turnId,
          });
        } catch {
          return refuse({ code: "internal", message: "conversation could not be recorded", convId, messageId,
            generation: event.data.generation, turnId: event.data.turnId });
        }
      }
      const claimed = this.opts.claim?.(event.data, deviceKey);
      const claim = claimed instanceof Promise ? await claimed : claimed;
      this.broadcast([{ kind: "delivered", data: { convId, messageId,
        ...(event.data.generation !== undefined && { generation: event.data.generation }),
        ...(event.data.turnId && { turnId: event.data.turnId }),
      } }]);
      if (claim) {
        if (claim === "unavailable") return refuse({ code: "run_failed", message: "Sign-in could not be recorded. Try again.", convId, messageId,
          generation: event.data.generation, turnId: event.data.turnId });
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
    if (event.kind === "input_stop" && !(entry.phase === "live" && entry.peer.capabilities.includes(INPUT_MODES) && Object.keys(event.data).length === 1)) {
      return refuse({ code: "unsupported", message: "input_stop takes only convId, from a device listing input-modes-1", convId: event.data.convId });
    }
    if (event.kind === "push_preview_key" && entry.session.kex !== "pq1") {
      return refuse({ code: "unsupported", message: "a preview key needs a pq1 session" });
    }
    if (!(await this.opts.dispatch(request))) refuse({ code: "unsupported", message: `a device cannot send "${event.kind}"`, ...answering(event) });
  }

  private pruneTyping() {
    const now = Date.now();
    for (const [turn, { at }] of this.typing) if (now - at >= TYPING_SHOWN_MS) this.typing.delete(turn);
  }

  private recentTyping(): Event[] {
    this.pruneTyping();
    const recent = [...this.typing.values()].map(({ event }) => event);
    return [...new Set(recent.map((event) => event.data.convId))].flatMap((convId) => {
      const working = this.working(convId);
      return working.length ? working : recent.filter(({ data }) => data.convId === convId && !data.active).slice(-1);
    });
  }

  private working(convId: string): Event[] {
    const now = Date.now();
    return [...this.typing.values()]
      .filter(({ event: { data }, at }) => data.convId === convId && data.active && now - at < TYPING_REPEAT_MS)
      .map(({ event }) => event).slice(-1);
  }

  private noteTyping(event: Extract<Event, { kind: "typing" }>): boolean {
    this.pruneTyping();
    const { convId, generation, turnId, active } = event.data;
    if (generation !== undefined) {
      for (const [turn, { event: { data } }] of this.typing) {
        if (data.convId !== convId || data.generation === undefined) continue;
        if (data.generation > generation) return !active && !this.working(convId).length;
        if (data.generation < generation) this.typing.delete(turn);
      }
    }
    const key = JSON.stringify([convId, generation, turnId]);
    this.typing.delete(key);
    this.typing.set(key, { event, at: Date.now() });
    return active || !this.working(convId).length;
  }

  broadcast(events: Event[], generationOnly = false, interim = false): number {
    events = events.filter((event) => event.kind !== "typing" || this.noteTyping(event));
    const last = events.at(-1);
    if (interim && last?.kind === "reply") events = [...events, ...this.working(last.data.convId)];
    const live = [...this.served.values()].filter((entry) => entry.phase === "live");
    const takes = (event: Event, peer: PeerInfo, browser?: true) =>
      generationOnly && (browser || !supportsGeneration(peer)) ? false :
      event.kind === "direct_hints" ? !browser && !!this.opts.directHints?.() && peer.capabilities.includes(DIRECT) :
        event.kind === "auth_health" ? !browser && peer.capabilities.includes(AUTH_HEALTH) :
        event.kind === "input_state" ? peer.capabilities.includes(INPUT_MODES) :
        event.kind === "remote_session" ? !browser && peer.capabilities.includes(REMOTE_CONTROL) :
        event.kind === "remote_signal" ? false :
        event.kind === "host_state" ? !browser && peer.capabilities.includes(HOST_STATE) :
        event.kind !== "reaction" || peer.capabilities.includes(REACTIONS);
    const out = new Map<Link, string[]>();
    for (const event of events) {
      for (const entry of live) {
        if (!takes(event, entry.peer, entry.browser)) continue;
        const payloads = out.get(entry.link) ?? [];
        const allowed = entry.browser ? browserOutput(event) : [downgrade(event, entry.peer)];
        if (allowed[0]?.kind === "auth_health") {
          const key = JSON.stringify(allowed[0].data);
          if (key === entry.authHealthKey) continue;
          entry.authHealthKey = key;
        }
        if (!allowed.length) continue;
        payloads.push(...allowed.map((answer) => seal(entry.session, answer)));
        out.set(entry.link, payloads);
      }
    }
    for (const [link, payloads] of out) link.send(payloads);
    return live.length;
  }

  sendTo(deviceKey: string, events: Event[]): boolean {
    const entry = this.served.get(deviceKey);
    if (entry?.phase !== "live" || entry.browser) return false;
    entry.link.send(events.map((event) => seal(entry.session, downgrade(event, entry.peer))));
    return true;
  }

  peers(capability: string, reachableOnly = false): string[] {
    return [...this.served].filter(([, entry]) => entry.phase === "live" && !entry.browser && (!reachableOnly || (!entry.unreachable && !entry.link.noPhones)) && entry.peer.capabilities.includes(capability))
      .map(([key]) => key);
  }

  watching(convId: string): Set<string> {
    return new Set(
      [...this.served].filter(([, entry]) => entry.phase === "live" && (entry.active || entry.foreground === convId)).map(([key]) => key),
    );
  }

  direct(): Set<string> {
    return new Set([...this.served].filter(([, entry]) => entry.link.path === "direct").map(([key]) => key));
  }

  browserRelayDown(link: Link): void {
    for (const [sid, value] of this.browserChallenges) if (value.entry.link === link) this.browserChallenges.delete(sid);
    for (const [key, entry] of this.served) if (entry.browser && entry.link === link) this.end(key);
  }

  relayGone(closed?: Link): void {
    for (const [key, entry] of this.served) {
      if (closed ? entry.link !== closed : entry.link.path !== "relay" || entry.phase !== "live") continue;
      if (entry.phase === "live") {
        entry.unreachable = true;
        if (!closed) {
          entry.foreground = undefined;
          entry.active = undefined;
        }
      }
      this.opts.gone?.(key);
    }
  }
}
