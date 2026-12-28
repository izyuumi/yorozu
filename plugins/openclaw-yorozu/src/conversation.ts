import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  buildChannelInboundEventContext,
  runChannelInboundEvent,
  toInboundMediaFactsWithMetadata,
} from "openclaw/plugin-sdk/channel-inbound";
import * as commandAuth from "openclaw/plugin-sdk/command-auth-native";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { createTypingCallbacks } from "openclaw/plugin-sdk/channel-outbound";
import { chunkMarkdownText, chunkMarkdownTextWithMode, resolveChunkMode, resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-runtime";
import { resolveAgentRoute, resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { stageOutbound, uploadedFiles, type MediaAccess } from "./attachments.js";
import { CARD_GUIDANCE, cardFor, cardKey, DROPPED, errorTag, mediaCards, replyChunks, turnCardKey, withCard } from "./cards.js";
import { isId, type Attachment, type Event, type InputMode, type InputState, type Message, type ReplyTo, type ToolStatus } from "./envelope.js";
import { DEFAULT_CHUNK_LIMIT, itemText, liveReplyIds, liveSessionId } from "./history.js";
import { generationHost, type GenerationHost } from "./generation-host.js";
import { isSignIn } from "./ledger.js";
import type { Presentation, PresentationSdk } from "./presentation.js";
import { storeCard, storeCardText } from "./presentations.js";
import { noteReply } from "./replies.js";
import { noteFirstMessage } from "./push.js";
import { activityTurn, broadcast, notifyReply } from "./relay.js";
import { failureReason, runFailed } from "./failures.js";
import { isTemporary, park } from "./retry.js";
import { currentLedger } from "./runs.js";
import { yorozuRuntime } from "./runtime.js";
import { maybeTitle } from "./sessions.js";
import { isSignInStop, loginHeading, redactLoginCompletion, rewriteLoginHeading, SIGN_IN_BUSY, signIns, type SignInAnswer, type SignInClaim, type SignInRecord } from "./signin.js";
import { PEER } from "./target.js";
import { dispatchTurn, execution, registerTurn, removeTurn, runningTurn, type TurnEnd } from "./turns.js";

export { liveTurn } from "./turns.js";

const CHANNEL_ID = "yorozu";
export { DEFAULT_CHUNK_LIMIT };
const TYPING_KEEPALIVE_MS = 8_000;
const TYPING_MAX_MS = 30 * 60 * 1000;
const NATIVE_MODE = { steer: "steer", queue: "followup" } as const;
const EXPLICIT_FOLLOWUP = /^\s*\/followup(?:\s|$)/i;
const authSdk: Partial<typeof commandAuth> = commandAuth;

export async function commandsAllowed(cfg: OpenClawConfig, accountId?: string | null): Promise<boolean> {
  try {
    const authorize = authSdk.resolveCommandAuthorizationAsync;
    if (!authorize) return false;
    const { isAuthorizedSender } = await authorize({
      ctx: {
        Provider: CHANNEL_ID, Surface: CHANNEL_ID, AccountId: accountId ?? undefined, ChatType: "direct",
        From: `${CHANNEL_ID}:${PEER}`, SenderId: PEER, To: PEER, CommandAuthorized: true,
      },
      cfg,
      commandAuthorized: true,
    });
    return isAuthorizedSender;
  } catch {
    return false;
  }
}

function queueOverride(): boolean {
  try {
    return !!authSdk.listChatCommands?.().some((command) => command.key === "followup");
  } catch {
    return false;
  }
}

export async function hostModes(cfg: OpenClawConfig, accountId?: string | null): Promise<InputMode[]> {
  if (!authSdk.resolveCommandAuthorizationAsync) return ["steer"];
  if (!(await commandsAllowed(cfg, accountId))) return [];
  return queueOverride() ? ["steer", "queue"] : ["steer"];
}

const TOO_LARGE_TEXT =
  "Earlier attachments in this conversation exceeded the model's request limit. If the Yorozu attachment budget hook is not enabled, send /new to reset this conversation.";

const OTHER_CAUSE = /exceed the model's context window before chat history|message exceeds the model's context window on its own/i;

function tooLarge(error: unknown): boolean {
  try {
    if (OTHER_CAUSE.test(String(error))) return false;
    const { reason } = failureReason(error);
    return reason === "context_overflow" || reason === "request_too_large";
  } catch {
    return false;
  }
}

const failText = (error: unknown, detail: string) => (tooLarge(error) ? `${TOO_LARGE_TEXT} ${detail}` : detail).slice(0, 500);

const errorReplyText = (text: string | undefined, isError: boolean | undefined) =>
  isError === true && text && tooLarge(text) ? `${text}\n\n${TOO_LARGE_TEXT}` : text;

const survivesCommand = (text: string) => !!text && text === text.trim() && !/^[/!:]/.test(text) && !text.includes("\\n");

type Outcome = Pick<InputState, "state"> & ReportExtra;
const outcomeStore = () => yorozuRuntime.getRuntime().state.openKeyedStore<Outcome>({
  namespace: "input-states", maxEntries: 10_000, overflowPolicy: "evict-oldest",
});
const outcomes = new Map<string, Outcome>();
const reporting = new Map<string, Promise<void>>();

export async function loadInputStates(): Promise<void> {
  const saved = await outcomeStore().entries();
  outcomes.clear();
  for (const { key, value } of saved) outcomes.set(key, value);
}

type ReportExtra = Pick<InputState, "reason" | "backend">;

export function reportInput(message: Message, state: InputState["state"], extra: ReportExtra = {}, log?: { warn(line: string): void },
  generations = outboundTurn.getStore()?.host): Promise<void> {
  const { messageId } = message;
  if (!message.mode) return Promise.resolve();
  const next = (reporting.get(messageId) ?? Promise.resolve()).then(() => {
    const saveAndSend = () => report(message, state, extra, log);
    return generations ? generations.effect(message, saveAndSend).catch((error: unknown) =>
      log?.warn(`yorozu: input state failed: ${errorTag(error)}`)) : saveAndSend();
  });
  reporting.set(messageId, next);
  const forget = () => void (reporting.get(messageId) === next && reporting.delete(messageId));
  void next.then(forget, forget);
  return next;
}

async function report(message: Message, state: InputState["state"], extra: ReportExtra, log?: { warn(line: string): void }): Promise<void> {
  const { convId, messageId, mode } = message;
  const earlier = outcomes.get(messageId);
  const open = earlier?.state === "queued" || earlier?.state === "accepted";
  const outcome = earlier && !(open && state === "dropped") ? earlier : { state, ...(extra.reason && { reason: extra.reason }), ...(extra.backend && { backend: extra.backend }) };
  if (outcome !== earlier) {
    try {
      await outcomeStore().register(messageId, outcome);
    } catch (error) {
      log?.warn(`yorozu: input state ${outcome.state} not saved (${errorTag(error)}); not sent`);
      return;
    }
    outcomes.set(messageId, outcome);
  }
  broadcast([{ kind: "input_state", data: { convId, messageId, mode: mode!, ...outcome } }]);
}

export function resolveOwnerRoute(cfg: OpenClawConfig, agentId: string, accountId?: string | null) {
  return resolveAgentRoute({
    cfg,
    channel: CHANNEL_ID,
    accountId,
    defaultAgentId: agentId,
    peer: { kind: "direct", id: PEER },
    dmScope: "per-channel-peer",
  });
}

export function replyEvents(
  cfg: OpenClawConfig,
  convId: string,
  text: string,
  accountId?: string | null,
  ids?: { id: (chunk: number) => string; ts: number },
  attachments: Attachment[] = [],
  replyTo?: ReplyTo,
  presentation?: Presentation,
): Event[] {
  const limit = resolveTextChunkLimit(cfg, CHANNEL_ID, accountId, { fallbackLimit: DEFAULT_CHUNK_LIMIT });
  const chunks = chunkMarkdownText(text, limit).filter((chunk) => chunk.trim());
  if ((attachments.length || presentation) && !chunks.length) chunks.push("");
  const events = chunks.map((chunk, k): Event => {
    const messageId = ids?.id(k) ?? randomUUID();
    return {
      kind: "reply",
      data: {
        convId,
        messageId,
        text: chunk,
        ts: ids?.ts ?? Date.now(),
        ...(attachments.length && k === chunks.length - 1 ? { attachments } : {}),
        ...(replyTo && k === 0 ? { replyTo: noteReply(messageId, replyTo) } : {}),
      },
    };
  });
  return withCard(events, presentation);
}

function payloadCard(payload: { text?: string; presentation?: unknown }, sdk: PresentationSdk, log?: ChannelGatewayContext["log"]) {
  const card = cardFor(payload.presentation, payload.text, sdk);
  if (card.dropped) log?.warn(DROPPED);
  return card;
}

const NOT_KEPT = "yorozu: a card went out without being stored; history will not show it";

export async function replyTarget(
  cfg: OpenClawConfig,
  agent: string,
  convId: string,
  id?: string | null,
  current?: Message,
): Promise<ReplyTo | undefined> {
  const messageId = id?.trim().toLowerCase();
  if (!isId(messageId)) return undefined;
  const text = messageId === current?.messageId ? current.text : await itemText(cfg, agent, convId, messageId);
  return { messageId, ...(text ? { text } : {}) };
}

export function mediaUrls(...urls: (string | null | undefined)[]): string[] {
  return [...new Set(urls.map((url) => url?.trim()).filter((url): url is string => !!url))];
}

export type ConversationContext = Pick<ChannelGatewayContext, "cfg" | "accountId" | "log"> & {
  agent: string;
  mediaMaxBytes: number;
  presentationSdk: PresentationSdk;
  checkAuthHealth?: () => void;
  generations?: GenerationHost;
};

export const outboundTurn = new AsyncLocalStorage<{ host: GenerationHost; message: Message }>();

function deliveryOrigin(convId: string) {
  const origin = outboundTurn.getStore();
  return origin?.message.convId === convId ? origin : undefined;
}

const broadcastInterim = (events: Event[]) => broadcast(events, false, true);

async function sendDelivery(convId: string, events: Event[]) {
  const origin = deliveryOrigin(convId);
  if (!origin) { broadcastInterim(events); return; }
  if (!await origin.host.emit(origin.message, events, false, broadcastInterim)) throw new Error("conversation generation changed");
}

function saveDeliveryCard(convId: string, key: string, card: Parameters<typeof storeCard>[2], keepText = false, log?: ChannelGatewayContext["log"]) {
  const origin = deliveryOrigin(convId);
  const put = () => saveCard(convId, key, card, keepText, log);
  return origin ? origin.host.effect(origin.message, put) : put();
}

async function saveCard(convId: string, key: string, card: Parameters<typeof storeCard>[2], keepText: boolean, log?: ChannelGatewayContext["log"]) {
  if (!keepText || !card.reply?.some(chunk => chunk.text.trim())) return storeCard(convId, key, card);
  const [rich] = await Promise.allSettled([
    storeCard(convId, key, card),
    storeCardText(convId, key, card.reply).catch((error: unknown) =>
      log?.warn(`yorozu: card fallback text was not stored (${errorTag(error)})`)),
  ]);
  if (rich.status === "rejected") throw rich.reason;
}

function turnEmitter(ctx: ConversationContext, message: Message) {
  return (events: Event[], final = false, send: (events: Event[]) => void = broadcast) => {
    if (!ctx.generations) { send(events); return Promise.resolve(); }
    return ctx.generations.emit(message, events, final, send).catch((error: unknown) =>
      ctx.log?.warn(`yorozu: turn event failed: ${errorTag(error)}`));
  };
}

const signInsByChannel = new WeakMap<ConversationContext, ReturnType<typeof signIns>>();
const signInStore = () => yorozuRuntime.getRuntime().state.openKeyedStore<SignInRecord>({
  namespace: "sign-in", retention: "retained",
});

export async function signInIsRunning(ctx: ConversationContext, convId: string): Promise<boolean> {
  if (signInsByChannel.get(ctx)?.running(convId)) return true;
  try {
    const saved = await signInStore().lookup(convId);
    return !!saved && saved.expiresAt > Date.now();
  } catch {
    return false;
  }
}

export async function handleMessage(
  ctx: ConversationContext, message: Message, attempt = 0, answer: (events: Event[]) => void = broadcast,
): Promise<void> {
  const login = isSignIn(message.text);
  const ledger = login ? undefined : currentLedger();
  const { convId, messageId } = message;
  const current = () => !ctx.generations || ctx.generations.current(message);
  if (!current()) return;
  const emit = turnEmitter(ctx, message);
  const send = (...events: Event[]) => void emit(events);
  let typing = false;
  let typingAt = 0;
  const setTyping = (active: boolean) => {
    if (!active && !typing) return;
    if (active && typing && Date.now() - typingAt < TYPING_KEEPALIVE_MS / 2) return;
    typing = active;
    typingAt = Date.now();
    send({ kind: "typing", data: { convId, active } });
  };
  const turn = dispatchTurn(message, ledger, attempt, (kind) => {
    setTyping(false);
    if (kind !== "retrying" && current()) activityTurn(convId, { kind });
  });
  let ended: TurnEnd = "settled";
  let deferred: "followup" | "steer" | undefined;
  let full = false;
  let firstReply: { messageId: string; text: string } | undefined;
  const signInState = login || isSignInStop(message.text) ? signInsByChannel.get(ctx) ?? signIns(signInStore, ctx.log) : undefined;
  if (signInState) signInsByChannel.set(ctx, signInState);
  let signInClaim: SignInClaim | undefined;
  let signInDispatched = false;
  const answerLogin = async (data: SignInAnswer) => {
    await emit([{ kind: "reply", data: { convId, messageId: randomUUID(), ts: Date.now(), ...data } }], false, answer);
  };
  const errorMessage = (error: unknown) => login ? "Sign-in failed." : String(error);
  try {
    const { cfg, accountId, log } = ctx;
    const { text, mode } = message;
    const control = /^\s*[/!]/.test(text);
    const native = mode && !control ? NATIVE_MODE[mode] : undefined;
    const wrapped = native && survivesCommand(text) && (native === "steer" || queueOverride()) && (await commandsAllowed(cfg, accountId))
      ? `/${native} ${text}` : undefined;
    const explicitFollowup = native === "followup" ? !!wrapped : !!mode && EXPLICIT_FOLLOWUP.test(text);
    const stop = new AbortController();
    let dropped = false as boolean;
    let startNoticed = false;
    const queueNotice = (payload: { isStatusNotice?: boolean; isError?: boolean }, kind: "block" | "final"): boolean => {
      if (!mode) return false;
      if (dropped && !turn.started) return true;
      if (!explicitFollowup || !payload.isStatusNotice || payload.isError) return false;
      if (kind === "final") return !startNoticed;
      if (!turn.started || startNoticed) return false;
      startNoticed = true;
      return true;
    };
    if (signInState) {
      if (login) {
        const result = await signInState.begin(convId, () => !!runningTurn(convId));
        if (!("record" in result)) return answerLogin(result);
        signInClaim = result;
      } else void signInState.clear(convId);
    }
    const route = resolveOwnerRoute(cfg, ctx.agent, accountId);
    const { sessionKey } = resolveThreadSessionKeys({ baseSessionKey: route.sessionKey, threadId: convId });
    const files = await uploadedFiles(message.attachments);
    const held = new Set(files.map((file) => file.id));
    const missing = (message.attachments ?? []).filter((a) => !held.has(a.id)).map((a) => a.name);
    if (missing.length) {
      log?.warn(`yorozu: a message names ${missing.length} attachment(s) this host does not hold`);
      if (attempt === 0) {
        send({
          kind: "error",
          data: { code: "attachment_missing", message: `not on the host, so the agent did not get them: ${missing.join(", ")}`, convId, messageId },
        });
      }
    }
    const media = await toInboundMediaFactsWithMetadata(
      files.map((file) => ({ path: file.path, contentType: file.mime, fileName: file.name, messageId })),
    );
    const access: MediaAccess = { localRoots: getAgentScopedMediaLocalRoots(cfg, route.agentId) };
    if (!login) await noteFirstMessage(convId, text).catch((error: unknown) => log?.warn(`yorozu: push title failed: ${String(error)}`));
    const quote = message.replyTo;
    if (quote) noteReply(messageId, quote);

    const usedReplies = new Set<string>();
    let toolRan = false;
    let started = false;
    const runStarted = () => {
      if (started) return;
      started = true;
      send({ kind: "run_started", data: { convId, messageId } });
    };
    let wantsTyping = false;
    const typingCallbacks = createTypingCallbacks({
      start: async () => {
        wantsTyping = true;
        if (!turn.canType()) return;
        if (!mode || turn.started) runStarted();
        setTyping(true);
      },
      stop: async () => {
        wantsTyping = false;
        if (turn.started && turn.canType()) setTyping(false);
      },
      onStartError: (error) => log?.warn(`yorozu: typing failed: ${errorMessage(error)}`),
      keepaliveIntervalMs: TYPING_KEEPALIVE_MS,
      maxDurationMs: TYPING_MAX_MS,
    });
    const calls = new Set<string>();
    const tool = (callId: string | undefined, name: string | undefined, status: ToolStatus) => {
      const n = name?.trim();
      if (!current() || !callId || !n) return;
      toolRan = true;
      send({ kind: "tool", data: { convId, messageId, callId: callId.slice(0, 128), name: n.slice(0, 128), status } });
      if (calls.has(callId)) return;
      calls.add(callId);
      turn.step(calls.size);
      activityTurn(convId, { kind: "step", steps: calls.size });
    };

    const ctxPayload = buildChannelInboundEventContext({
      channel: CHANNEL_ID,
      accountId: route.accountId,
      messageId,
      messageIdFull: messageId,
      timestamp: Date.now(),
      from: `${CHANNEL_ID}:${PEER}`,
      sender: { id: PEER },
      conversation: { kind: "direct", id: PEER, threadId: convId },
      route: {
        agentId: route.agentId,
        dmScope: "per-channel-peer",
        accountId: route.accountId,
        routeSessionKey: sessionKey,
        dispatchSessionKey: sessionKey,
      },
      reply: { to: PEER, originatingTo: PEER, messageThreadId: convId },
      message: { body: text, bodyForAgent: text, rawBody: text, commandBody: wrapped ?? text },
      ...(wrapped && { command: { kind: "text-slash" as const, body: wrapped } }),
      media,
      supplemental: {
        groupSystemPrompt: CARD_GUIDANCE,
        ...(quote && { quote: { id: quote.messageId, fullId: quote.messageId, body: quote.text, senderAllowed: true } }),
      },
      access: { commands: { authorized: true } },
    });

    let headingSent: string | undefined;
    const onRunStart = () => {
      if (!current()) {
        turn.startedElsewhere();
        return;
      }
      turn.start({ messageId, agentId: route.agentId, sessionKey }, () => {
        stop.abort();
        return true;
      });
      if (turn.started) {
        runStarted();
        if (wantsTyping && turn.canType()) setTyping(true);
      }
      return undefined;
    };
    try {
      if (ledger) await ledger.handing(messageId, convId);
      if (signInClaim && signInState) {
        if (!signInState.owns(convId, signInClaim)) return;
        if (runningTurn(convId)) {
          return answerLogin({ text: SIGN_IN_BUSY });
        }
        signInDispatched = true;
      }
      if (!current()) return;
      const result = await runChannelInboundEvent({
        channel: CHANNEL_ID,
        accountId: route.accountId,
        raw: message,
        adapter: {
          ingest: () => ({ id: messageId, timestamp: Date.now(), rawText: text, raw: message }),
          resolveTurn: () => ({
            cfg,
            channel: CHANNEL_ID,
            accountId: route.accountId,
            route: { agentId: route.agentId, dmScope: "per-channel-peer", sessionKey },
            ctxPayload,
            dispatchReplyFromConfig: yorozuRuntime.getRuntime().channel.reply.dispatchReplyFromConfig,
            record: { onRecordError: (error) => log?.warn(`yorozu: session record failed: ${errorMessage(error)}`) },
            dispatcherOptions: { typingCallbacks },
            delivery: {
              deliver: async (payload, info) => {
                if (!current()) return;
                const urls = mediaUrls(payload.mediaUrl, ...(payload.mediaUrls ?? []));
                if (info.kind === "tool") return;
                if (queueNotice(payload, info.kind)) return;
                const heading = login ? loginHeading(payload, headingSent) : undefined;
                if (heading && headingSent === heading) return;
                if (heading) headingSent = heading;
                const replyText = heading ?? (login && payload.text
                  ? rewriteLoginHeading(redactLoginCompletion(payload.text))
                  : info.kind === "final" ? errorReplyText(payload.text, payload.isError) : payload.text);
                const codeForReply = signInClaim && replyText ? signInState?.remember(convId, signInClaim, replyText) : undefined;
                const card = payloadCard({ text: replyText, presentation: heading || codeForReply ? undefined : payload.presentation }, ctx.presentationSdk, log);
                if (!card.text.trim() && !urls.length && !card.presentation) return;
                if (!mode || turn.started) runStarted();
                const ids = !card.presentation
                  ? payload.text?.trim() || urls.length ? await liveReplyIds(route.agentId, sessionKey, messageId, usedReplies) : undefined
                  : payload.text?.trim() ? await liveReplyIds(route.agentId, sessionKey, messageId, usedReplies, payload.text) : undefined;
                const { attachments, failures } = await stageOutbound(urls, ctx.mediaMaxBytes, access, ids?.id(0));
                const body = [card.text, ...failures].filter((line) => line.trim()).join("\n\n");
                const replyTo = await replyTarget(cfg, ctx.agent, convId, payload.replyToId, message);
                const replies = replyEvents(cfg, convId, body, route.accountId, ids, attachments, replyTo, card.presentation);
                const first = replies[0];
                if (!firstReply && first?.kind === "reply") firstReply = { messageId: first.data.messageId, text: body || "📎" };
                const carrier = replies.at(-1);
                const signIn = codeForReply?.();
                if (signIn && carrier?.kind === "reply") carrier.data.signIn = signIn;
                await (info.kind === "final" ? emit(replies, true) : emit(replies, false, broadcastInterim));
                if (!current()) return;
                if (card.presentation && carrier?.kind === "reply") {
                  const { presentation } = card;
                  const sessionId = ids?.sessionId ?? (await liveSessionId(route.agentId, sessionKey));
                  const key = ids ? cardKey(ids.sessionId, ids.eventId) : sessionId && turnCardKey(sessionId, messageId, carrier.data.messageId);
                  if (!key) log?.warn(NOT_KEPT);
                  else {
                    const store = () => saveCard(convId, key, ids ? { presentation } : {
                      presentation, reply: replyChunks(replies), ...(failures.length && { mirrorText: card.text }),
                    }, !replyText?.trim(), log);
                    const saved = ctx.generations ? ctx.generations.effect(message, store) : store();
                    void saved.catch(
                      (error: unknown) => log?.warn(`yorozu: a card was not stored (${errorTag(error)}); history will not show it`),
                    );
                  }
                }
              },
              onError: (error, info) => log?.warn(`yorozu: ${info.kind} reply failed: ${errorMessage(error)}`),
            },
            replyOptions: {
              disableBlockStreaming: true,
              allowToolLifecycleWhenProgressHidden: true,
              suppressDefaultToolProgressMessages: true,
              onPreparedAgentRunStart: onRunStart,
              onAgentRunStart: onRunStart,
              onAgentRunTerminalOutcome: turn.terminal,
              onQueuedFollowupAdmitted: turn.queuedFollowupAdmitted,
              onQueuedFollowupSettled: turn.queuedFollowupSettled,
              abortSignal: stop.signal,
              ...(mode && {
                onFollowupQueueDisposition: () => {
                  dropped = true;
                  void turn.dropped()?.then(async (durable) => {
                    if (durable) await reportInput(message, "dropped", { reason: "queue-evicted" }, ctx.log, ctx.generations);
                  });
                },
              }),
              ...(native && { queueModeOverride: native }),
              onToolStart: ({ toolCallId, name, phase }) => {
                if (!phase || phase === "start") tool(toolCallId, name, "running");
              },
              onItemEvent: ({ toolCallId, name, phase, status }) => {
                if (phase === "end") tool(toolCallId, name, !status || status === "completed" ? "done" : "failed");
              },
            },
          }),
        },
      });
      deferred = result?.dispatched ? result.dispatchResult?.deferredToActiveRun : undefined;
      ledger?.dispatchReturned(messageId, deferred, turn.started);
      ended = "gone";
      full = dropped && !turn.started;
      if (!full) await reportInput(message, deferred === "steer" ? "steered" : turn.started ? "started" : deferred === "followup" ? "queued" : "accepted", {}, ctx.log, ctx.generations);
    } catch (error) {
      const stopped = stop.signal.aborted;
      const retrying = !stopped && !login && !firstReply && !toolRan && isTemporary(error) && (await park(message, attempt, current).catch(() => false));
      const detail = errorMessage(error);
      log?.warn(`yorozu: run ${stopped ? "stopped" : "failed"}${retrying ? ` (retry ${attempt + 1} queued)` : ""}: ${detail}`);
      if (!retrying && !stopped) send(runFailed(login ? detail : error, failText(login ? detail : error, detail), convId, messageId));
      ended = retrying ? "retrying" : stopped ? "gone" : "failed";
    }
    if (!login && current()) void maybeTitle(cfg, route.agentId, convId, log);
  } catch (error) {
    const detail = errorMessage(error);
    ctx.log?.warn(`yorozu: run failed before start: ${detail}`);
    ended = "failed";
    send(runFailed(login ? detail : error, failText(login ? detail : error, detail), convId, messageId));
  } finally {
    if (deferred && !runningTurn(convId)) setTyping(false);
    const settled = turn.dispatchReturned(deferred, firstReply ? "done" : ended);
    if (full) {
      void (settled ?? Promise.resolve(true)).then((durable) =>
        durable ? reportInput(message, "dropped", { reason: "queue-full" }, ctx.log, ctx.generations) : reportInput(message, "accepted", {}, ctx.log, ctx.generations));
    }
    if (firstReply && !login && current()) {
      const { messageId: replyId, text } = firstReply;
      const notify = () => notifyReply(convId, replyId, text);
      await (ctx.generations ? ctx.generations.effect(message, notify) : notify()).catch((error: unknown) =>
        ctx.log?.warn(`yorozu: notify failed: ${String(error)}`),
      );
    }
    if (signInDispatched) ctx.checkAuthHealth?.();
    if (signInClaim) await signInState?.clear(convId, signInClaim);
  }
}

export type ExternalTurn = {
  handing(): Promise<void>;
  started(stop?: () => Promise<boolean>): void;
  tool(callId: string, name: string, status: ToolStatus): void;
  fail(text: string): boolean;
  parked(): void;
  done(): boolean;
  release(): void;
};

export function externalTurn(ctx: ConversationContext, message: Message, attempt: number): ExternalTurn {
  const ledger = currentLedger();
  const owner = registerTurn(message);
  const { convId, messageId } = message;
  const release = execution(convId);
  const emit = turnEmitter(ctx, message);
  const send = (...events: Event[]) => void emit(events);
  const current = () => !ctx.generations || ctx.generations.current(message);
  const calls = new Set<string>();
  let ended = false;
  let started = false;
  let typing = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let cap: ReturnType<typeof setTimeout> | undefined;
  const typingOff = () => {
    if (keepalive) clearInterval(keepalive);
    if (cap) clearTimeout(cap);
    keepalive = cap = undefined;
    if (!typing) return;
    typing = false;
    send({ kind: "typing", data: { convId, active: false } });
  };
  const finish = (kind: "done" | "failed") => {
    ended = true;
    delete owner.stop;
    typingOff();
    release();
    removeTurn(message, owner);
    if (current()) activityTurn(convId, { kind });
    ledger?.turnEnded(messageId, convId, { parked: false, queued: false });
  };
  return {
    handing: async () => {
      if (ledger) await ledger.handing(messageId, convId);
    },
    started(stop) {
      if (ended || started || !current()) return;
      started = true;
      if (stop) owner.stop = stop;
      send({ kind: "run_started", data: { convId, messageId } });
      void reportInput(message, "started", { backend: "hermes" }, ctx.log, ctx.generations);
      typing = true;
      send({ kind: "typing", data: { convId, active: true } });
      keepalive = setInterval(() => current() ? send({ kind: "typing", data: { convId, active: true } }) : typingOff(), TYPING_KEEPALIVE_MS);
      cap = setTimeout(() => {
        cap = undefined;
        typingOff();
      }, TYPING_MAX_MS);
      ledger?.runStarted(messageId, attempt, false);
    },
    tool(callId, name, status) {
      const n = name.trim();
      if (ended || !current() || !callId || !n) return;
      send({ kind: "tool", data: { convId, messageId, callId: callId.slice(0, 128), name: n.slice(0, 128), status } });
      if (calls.has(callId)) return;
      calls.add(callId);
      owner.steps = calls.size;
      activityTurn(convId, { kind: "step", steps: calls.size });
    },
    fail(text) {
      if (ended) return false;
      send(runFailed(text, text, convId, messageId));
      finish("failed");
      return true;
    },
    parked() {
      if (ended) return;
      ended = true;
      delete owner.stop;
      typingOff();
      release();
      ledger?.turnEnded(messageId, convId, { parked: true, queued: false });
    },
    done() {
      if (ended) return false;
      finish("done");
      return true;
    },
    release,
  };
}

export const NO_CONVERSATION = "yorozu: no conversation reference found; a delivery needs the conversation id as threadId";

const deliveryConv = (threadId: string | number | null | undefined): string => {
  const convId = String(threadId ?? "").toLowerCase();
  if (!isId(convId)) throw new Error(NO_CONVERSATION);
  return convId;
};

const quoted = (messageId: string, replyTo?: ReplyTo) => (replyTo ? { replyTo: noteReply(messageId, replyTo) } : {});

type Delivery = {
  cfg?: OpenClawConfig;
  accountId?: string | null;
  agent?: string;
  log?: ChannelGatewayContext["log"];
};

async function deliveryKey(
  params: Delivery,
  convId: string,
  messageId: string,
  turn: ReturnType<typeof runningTurn>,
  outsideTurn: boolean,
): Promise<string | undefined> {
  if (turn) {
    const sessionId = await liveSessionId(turn.agentId, turn.sessionKey);
    return sessionId && turnCardKey(sessionId, turn.messageId, messageId);
  }
  if (!outsideTurn) return undefined;
  const route = resolveOwnerRoute(params.cfg ?? {}, params.agent ?? "main", params.accountId);
  const { sessionKey } = resolveThreadSessionKeys({ baseSessionKey: route.sessionKey, threadId: convId });
  const sessionId = await liveSessionId(route.agentId, sessionKey);
  return sessionId && mediaCards(sessionId) + messageId;
}

export async function sendConversationText(params: Delivery & { threadId?: string | number | null; text: string; replyTo?: ReplyTo }): Promise<string> {
  const convId = deliveryConv(params.threadId);
  const messageId = randomUUID();
  const reply: Event = { kind: "reply", data: { convId, messageId, text: params.text, ts: Date.now(), ...quoted(messageId, params.replyTo) } };
  const card = { reply: replyChunks([reply]), mirrorText: params.text };
  const warn = (error: unknown) => params.log?.warn(`yorozu: a text reply was not stored (${errorTag(error)}); history will not show it`);
  const route = resolveOwnerRoute(params.cfg ?? {}, params.agent ?? "main", params.accountId);
  const host = generationHost(route.agentId);
  if (host && !deliveryOrigin(convId)) {
    return host.serial(async () => {
      const row = await host.refresh(convId);
      const sessionId = host.journal.observed(convId)?.sessionId;
      if (row?.state !== "live" || !sessionId) throw new Error("conversation is not live");
      await storeCard(convId, mediaCards(sessionId) + messageId, card).catch(warn);
      await host.refresh(convId);
      const stamp = host.journal.stamp(convId, row.generation, [{ id: messageId }]);
      if (!stamp) throw new Error("conversation generation changed");
      broadcastInterim([{ kind: "reply", data: { ...reply.data, generation: stamp.generation, transcriptRev: stamp.transcriptRev } }]);
      return messageId;
    });
  }
  await sendDelivery(convId, [reply]);
  try {
    const key = await deliveryKey(params, convId, messageId, runningTurn(convId), true);
    if (key) await saveDeliveryCard(convId, key, card);
  } catch (error) {
    warn(error);
  }
  return messageId;
}

function extractFileNameFromMediaUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.split(/[?#]/u, 1)[0] ?? trimmed;
  const parsed = URL.parse(cleaned);
  if (!parsed) {
    const base = path.basename(cleaned);
    return base && base !== "/" && base !== "." ? base : null;
  }
  const base = parsed.protocol === "data:" ? "" : path.basename(parsed.pathname);
  if (!base) return null;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function mediaMirror(text: string | undefined, urls: string[]) {
  const caption = text?.trim() ?? "";
  if (!urls.length) return { mirrorText: caption };
  const names = urls.map(extractFileNameFromMediaUrl).filter((name) => name && name.trim());
  const mediaText = names.join(", ") || "media";
  return { mirrorText: caption ? `${caption}\n${mediaText}` : mediaText, ...(!names.length && { unnamedMedia: true as const }) };
}

export async function sendConversationMedia(params: {
  cfg?: OpenClawConfig;
  accountId?: string | null;
  agent?: string;
  threadId?: string | number | null;
  text?: string;
  mediaUrl?: string;
  maxBytes: number;
  access: MediaAccess;
  replyTo?: ReplyTo;
  log?: ChannelGatewayContext["log"];
}): Promise<string> {
  const convId = deliveryConv(params.threadId);
  const turn = runningTurn(convId);
  const urls = mediaUrls(params.mediaUrl);
  const mirror = mediaMirror(params.text, urls);
  const { attachments, failures } = await stageOutbound(urls, params.maxBytes, params.access);
  const text = [params.text ?? "", ...failures].filter((line) => line.trim()).join("\n\n");
  const messageId = randomUUID();
  const reply: Event = {
    kind: "reply",
    data: { convId, messageId, text, ts: Date.now(), ...(attachments.length ? { attachments } : {}), ...quoted(messageId, params.replyTo) },
  };
  await sendDelivery(convId, [reply]);
  const key = await deliveryKey(params, convId, messageId, turn, urls.length > 0);
  if (key) {
    void saveDeliveryCard(convId, key, {
      reply: replyChunks([reply]), attachments, ...mirror,
    }).catch((error: unknown) => params.log?.warn(`yorozu: a media reply was not stored (${errorTag(error)}); history will not show it`));
  }
  return messageId;
}

export async function sendConversationPayload(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  agent?: string;
  threadId?: string | number | null;
  text?: string;
  mediaUrls: string[];
  presentation?: unknown;
  sdk: PresentationSdk;
  maxBytes: number;
  access: MediaAccess;
  replyTo?: ReplyTo;
  log?: ChannelGatewayContext["log"];
}): Promise<string> {
  const convId = deliveryConv(params.threadId);
  const card = payloadCard(params, params.sdk, params.log);
  const { threadId, replyTo } = params;
  if (!card.presentation) {
    const text = params.text ?? "";
    const sent: string[] = [];
    for (const [k, mediaUrl] of params.mediaUrls.entries()) {
      sent.push(await sendConversationMedia({ ...params, text: k === 0 ? text : "", mediaUrl }));
    }
    if (!params.mediaUrls.length) {
      const limit = resolveTextChunkLimit(params.cfg, CHANNEL_ID, params.accountId, { fallbackLimit: DEFAULT_CHUNK_LIMIT });
      const blocks = resolveChunkMode(params.cfg, CHANNEL_ID, params.accountId) === "newline" ? chunkMarkdownTextWithMode(text, limit, "newline") : [text];
      if (!blocks.length && text) blocks.push(text);
      for (const block of blocks) {
        const chunks = chunkMarkdownText(block, limit);
        for (const chunk of chunks.length || !block ? chunks : [block]) sent.push(await sendConversationText({ ...params, threadId, text: chunk, replyTo }));
      }
    }
    return sent[0] ?? "";
  }
  const turn = runningTurn(convId);
  const { attachments, failures } = await stageOutbound(params.mediaUrls, params.maxBytes, params.access);
  const text = [card.text, ...failures].filter((line) => line.trim()).join("\n\n");
  const replies = replyEvents(params.cfg, convId, text, params.accountId, undefined, attachments, replyTo, card.presentation);
  await sendDelivery(convId, replies);
  const sessionId = turn && (await liveSessionId(turn.agentId, turn.sessionKey));
  const carrier = replies.at(-1);
  if (turn && sessionId && carrier?.kind === "reply") {
    void saveDeliveryCard(convId, turnCardKey(sessionId, turn.messageId, carrier.data.messageId), {
      presentation: card.presentation, reply: replyChunks(replies), ...(failures.length && { mirrorText: card.text }),
    }, !params.text?.trim(), params.log).catch((error: unknown) => params.log?.warn(`yorozu: a card was not stored (${errorTag(error)}); history will not show it`));
  } else params.log?.warn(NOT_KEPT);
  const first = replies[0];
  return first?.kind === "reply" ? first.data.messageId : "";
}
