import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import {
  buildThreadAwareOutboundSessionRoute,
  createChatChannelPlugin,
  type ChannelPlugin,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/channel-core";
import {
  normalizeMessagePresentation,
  renderMessagePresentationChartFallbackText,
  renderMessagePresentationTableFallbackText,
} from "openclaw/plugin-sdk/interactive-runtime";
import { chunkMarkdownText } from "openclaw/plugin-sdk/reply-runtime";
import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { channelReadyPatch, channelStoppedPatch } from "openclaw/plugin-sdk/gateway-runtime";
import { loadAttachmentIndex, mediaMaxBytes } from "./attachments.js";
import { officialAuthSource, prepareAuthHealth, type OfficialAuthSdk } from "./authhealth.js";
import { hermesKeys, hermesSection, openHermesState, resolveHermesBackend, warnBackendClaims } from "./backends.js";
import { channelCard, MESSAGE_TOOL_HINTS, PRESENTATION_CAPABILITIES, renderedPayload } from "./cards.js";
import {
  DEFAULT_CHUNK_LIMIT,
  dropTurn,
  handleMessage,
  hostModes,
  liveTurn,
  loadInputStates,
  mediaUrls,
  outboundTurn,
  replyTarget,
  resolveOwnerRoute,
  sendConversationMedia,
  sendConversationPayload,
  sendConversationText,
  signInIsRunning,
} from "./conversation.js";
import type { PresentationSdk } from "./presentation.js";
import { inputModes, isId } from "./envelope.js";
import { answerRequest } from "./history.js";
import { GenerationHost } from "./generation-host.js";
import { listCronJobs } from "./cron.js";
import { deletesLoaded, fencedNow, keepReopenable, resumeDeletes } from "./deleted.js";
import { DIRECT_PORT } from "./direct.js";
import { hermesClients, routedRerun, routeMessage, type HermesDeps } from "./hermes-turn.js";
import { loadHostKeys } from "./keys.js";
import { isSignIn } from "./ledger.js";
import { notifyReply, requestAuthHealthCheck, runRelayHost } from "./relay.js";
import { loadMessageTimes } from "./activity.js";
import { loadReactions, reactionActions, userReaction } from "./reactions.js";
import { loadReplies } from "./replies.js";
import { park, runParked } from "./retry.js";
import { openLedger } from "./runs.js";
import { yorozuRuntime } from "./runtime.js";
import { applyPatch, setThreadBase, watchSessions } from "./sessions.js";
import { hostSignInConversationId, isSignInStop } from "./signin.js";
import { currentConversation, looksLikeOwner, PEER } from "./target.js";
import { stopTurn } from "./turns.js";
import { announceGatewayState, checkPluginUpdate } from "./updates.js";
import { b64u } from "./wire.js";

export const CHANNEL_ID = "yorozu";
const DEFAULT_RELAY_URL = "wss://relay.yumi.to";

type YorozuConfig = {
  enabled?: boolean;
  agent?: string;
  relayUrl?: string;
  mediaMaxMb?: number;
  textChunkLimit?: number;
  direct?: { enabled?: boolean; port?: number; bonjour?: boolean };
  strictPq?: boolean;
};

export type YorozuAccount = {
  accountId: string;
  enabled: boolean;
  configured: boolean;
  agent: string;
  relayUrl: string;
  directPort: number | null;
  directBonjour: boolean;
  strictPq: boolean;
};

const port = (value: unknown): number =>
  Number.isInteger(value) && (value as number) >= 1024 && (value as number) <= 65535 ? (value as number) : DIRECT_PORT;

function resolveAccount(cfg: OpenClawConfig): YorozuAccount {
  const section = ((cfg.channels as Record<string, unknown> | undefined)?.[CHANNEL_ID] ??
    {}) as YorozuConfig;
  return {
    accountId: DEFAULT_ACCOUNT_ID,
    enabled: section.enabled !== false,
    configured: true,
    agent: section.agent?.trim() || "main",
    relayUrl: section.relayUrl?.trim() || DEFAULT_RELAY_URL,
    directBonjour: section.direct?.bonjour !== false,
    directPort: section.direct?.enabled === false ? null : port(section.direct?.port),
    strictPq: section.strictPq === true,
  };
}

const presentationSdk: PresentationSdk = {
  normalize: normalizeMessagePresentation,
  tableAlt: renderMessagePresentationTableFallbackText,
  chartAlt: renderMessagePresentationChartFallbackText,
};

let outboundLog: ChannelGatewayContext["log"];

const deliveryReplyTo = (cfg: OpenClawConfig, threadId?: string | number | null, replyToId?: string | null) =>
  replyTarget(cfg, resolveOwnerRoute(cfg, resolveAccount(cfg).agent).agentId, String(threadId ?? "").toLowerCase(), replyToId);

async function startAccount(ctx: ChannelGatewayContext<YorozuAccount>): Promise<void> {
  const { account } = ctx;
  outboundLog = ctx.log;
  const route = resolveOwnerRoute(ctx.cfg, account.agent, account.accountId);
  const agent = route.agentId;
  setThreadBase(agent, route.sessionKey);
  await deletesLoaded();
  const generations = await GenerationHost.open(agent);
  try {
    await serveAccount(ctx, route, agent, generations);
  } finally {
    await generations.close();
  }
}

async function serveAccount(ctx: ChannelGatewayContext<YorozuAccount>, route: ReturnType<typeof resolveOwnerRoute>, agent: string, generations: GenerationHost) {
  const { account, abortSignal } = ctx;
  const keys = await loadHostKeys();
  const signInConvId = hostSignInConversationId(b64u(keys.static.publicKey));
  keepReopenable(signInConvId);
  await resumeDeletes(ctx.log);
  const { sessionKey: signInSessionKey } = resolveThreadSessionKeys({ baseSessionKey: route.sessionKey, threadId: signInConvId });
  await loadAttachmentIndex().catch((error: unknown) => ctx.log?.warn?.(`yorozu: attachment index failed: ${String(error)}`));
  await loadMessageTimes().catch((error: unknown) => ctx.log?.warn?.(`yorozu: message times failed: ${String(error)}`));
  await loadReplies().catch((error: unknown) => ctx.log?.warn?.(`yorozu: replies failed: ${String(error)}`));
  await loadInputStates().catch((error: unknown) => ctx.log?.warn?.(`yorozu: input states failed: ${String(error)}`));
  await loadReactions().catch((error: unknown) => ctx.log?.warn?.(`yorozu: reactions failed: ${String(error)}`));
  const { claim, report, reported } = await openLedger({ cfg: ctx.cfg, agent, log: ctx.log });
  const maxBytes = mediaMaxBytes(ctx.cfg, account.accountId);
  ctx.log?.info?.(`[${account.accountId}] yorozu started (agent ${agent}, room ${keys.room})`);
  ctx.setStatus({ accountId: account.accountId, running: true, connected: false, lifecycle: "starting" });
  await watchSessions(agent, abortSignal, ctx.log);
  const turn = { cfg: ctx.cfg, accountId: account.accountId, log: ctx.log, agent, mediaMaxBytes: maxBytes, presentationSdk, checkAuthHealth: requestAuthHealthCheck, generations };
  const hermesCfg = hermesSection(ctx.cfg);
  const hermes = resolveHermesBackend(ctx.cfg, ctx.log);
  if (hermesCfg) void warnBackendClaims(ctx.cfg, ctx.log, abortSignal);
  const hermesKeyStore = hermesCfg ? hermesKeys() : undefined;
  const state = hermes && (await openHermesState(ctx.log));
  const deps: HermesDeps | undefined = hermes && hermesKeyStore && state
    ? { client: hermesClients.create(hermes), apiKey: hermes.key, state, keys: hermesKeyStore, turn, park, log: ctx.log }
    : undefined;
  runParked(abortSignal, (message, attempt) => outboundTurn.run({ host: generations, message }, () =>
    new Promise<void>((handed) => void (hermesKeyStore
      ? routedRerun({ keys: hermesKeyStore, turn, deps, log: ctx.log }, message, attempt, handed)
      : handleMessage(turn, message, attempt, undefined, handed)).then(handed, handed))), dropTurn, message => generations.bind(message));
  void announceGatewayState(turn, agent).catch((error: unknown) => ctx.log?.warn?.(`yorozu: gateway notice failed: ${String(error)}`));
  const runtime = yorozuRuntime.getRuntime();
  const authHealth = await prepareAuthHealth({
    hostVersion: runtime.version,
    importSdk: async () => ({
      agentRuntime: await import("openclaw/plugin-sdk/agent-runtime"),
      providerAuth: await import("openclaw/plugin-sdk/provider-auth"),
    }) as unknown as OfficialAuthSdk<OpenClawConfig, unknown>,
    source: (sdk) => officialAuthSource(sdk, () => (runtime.config?.current?.() as OpenClawConfig | undefined) ?? ctx.cfg, agent),
  });
  if (!authHealth) ctx.log?.info?.("yorozu: sign-in health unavailable on this OpenClaw");
  const modes = await hostModes(ctx.cfg, account.accountId);
  try {
    await runRelayHost({
      relayUrl: account.relayUrl,
      keys,
      signal: abortSignal,
      log: ctx.log,
      mediaMaxBytes: maxBytes,
      agent,
      hostVersion: runtime.version,
      checkPluginUpdate: (minimum) => checkPluginUpdate(turn, agent, minimum),
      ...(authHealth && { authHealth }),
      ownerAllowFrom: ctx.cfg.commands?.ownerAllowFrom,
      signInSessionKey,
      ...(account.directPort !== null && { directPort: account.directPort }),
      directBonjour: account.directBonjour,
      strictPq: account.strictPq,
      claim,
      bind: message => generations.bind(message),
      report: async deviceKey => {
        const events = await report(deviceKey);
        return generations.serial(async () => {
          const current = [];
          for (const event of events) {
            if ((event.kind === "error" || event.kind === "input_state") && event.data.convId) {
              if (fencedNow(event.data.convId)) continue;
              if (event.data.generation === undefined) {
                current.push(event);
                continue;
              }
              const row = await generations.refresh(event.data.convId);
              if (row?.state !== "live" || row.generation !== event.data.generation) {
                if (event.kind === "error" && event.data.messageId) reported([event.data.messageId]);
                continue;
              }
            }
            current.push(event);
          }
          return current;
        });
      },
      reported,
      onMessage: (message, reply) => outboundTurn.run({ host: generations, message }, () => new Promise<void>((handed) => {
        const native = () => handleMessage(turn, message, 0, reply, handed);
        if (!deps || isSignIn(message.text)) return void native().then(handed, handed);
        const routed = () => routeMessage(deps, message, handed);
        if (!isSignInStop(message.text)) return void routed().then(handed, handed);
        if (message.convId === signInConvId) return void native().then(handed, handed);
        void signInIsRunning(turn, message.convId).then((running) => running ? native() : routed()).then(handed, handed);
      })),
      liveTurn,
      ...(modes.length > 0 && { inputModes: inputModes(modes, !!deps) }),
      onStop: stopTurn,
      onReaction: (reaction) => {
        const { sessionKey } = resolveThreadSessionKeys({ baseSessionKey: route.sessionKey, threadId: reaction.convId });
        userReaction(reaction, { agentId: route.agentId, sessionKey });
      },
      onRequest: async (event, reply, versioned) => {
        if (event.kind === "conv_list" || event.kind === "history") {
          return answerRequest(ctx.cfg, agent, event, ctx.log, reply, generations, versioned);
        }
        if (event.kind === "conv_patch") return applyPatch(agent, event.data, ctx.log);
        if (event.kind !== "cron_list") return undefined;
        try {
          return { kind: "cron_list", data: { jobs: await listCronJobs(ctx.cfg, agent) } };
        } catch (error) {
          ctx.log?.warn?.(`yorozu: cron list failed: ${String(error)}`);
          return { kind: "cron_list", data: { jobs: [], error: String(error).slice(0, 500) } };
        }
      },
      onStatus: ({ connected, error }) =>
        ctx.setStatus(
          connected
            ? { accountId: account.accountId, ...channelReadyPatch() }
            : { accountId: account.accountId, connected: false, lifecycle: "recovering", lastError: error ?? null },
        ),
    });
  } finally {
    ctx.setStatus({ accountId: account.accountId, ...channelStoppedPatch() });
    ctx.log?.info?.(`[${account.accountId}] yorozu stopped`);
  }
}

export const yorozuPlugin: ChannelPlugin<YorozuAccount> = createChatChannelPlugin({
  base: {
    id: CHANNEL_ID,
    meta: {
      id: CHANNEL_ID,
      label: "Yorozu",
      selectionLabel: "Yorozu",
      docsPath: "/channels/yorozu",
      blurb: "Yorozu apps for iPhone, iPad and Mac, over an end-to-end-encrypted relay.",
    },
    reload: { configPrefixes: [`channels.${CHANNEL_ID}`] },
    config: {
      listAccountIds: () => [DEFAULT_ACCOUNT_ID],
      defaultAccountId: () => DEFAULT_ACCOUNT_ID,
      resolveAccount,
      inspectAccount: (cfg) => {
        const { enabled, configured } = resolveAccount(cfg);
        return { enabled, configured };
      },
    },
    capabilities: { chatTypes: ["direct"], media: true, reply: true, reactions: true, reactionSlots: "single" },
    gateway: { startAccount },
    actions: reactionActions,
    agentPrompt: { messageToolHints: () => [...MESSAGE_TOOL_HINTS] },
    messaging: {
      normalizeTarget: () => PEER,
      targetResolver: { looksLikeId: looksLikeOwner, hint: PEER },
      resolveOutboundSessionRoute: ({ cfg, agentId, accountId, threadId, currentSessionKey }) => {
        const route = resolveOwnerRoute(cfg, agentId, accountId);
        return buildThreadAwareOutboundSessionRoute({
          route: {
            sessionKey: route.sessionKey,
            baseSessionKey: route.sessionKey,
            peer: { kind: "direct", id: PEER },
            chatType: "direct",
            from: `${CHANNEL_ID}:${PEER}`,
            to: PEER,
          },
          threadId: typeof threadId === "string" ? threadId.toLowerCase() : threadId,
          currentSessionKey,
          precedence: ["threadId", "currentSession"],
        });
      },
    },
  },
  threading: {
    resolveReplyToMode: () => "off",
    resolveAutoThreadId: currentConversation,
  },
  outbound: {
    deliveryMode: "direct",
    chunker: chunkMarkdownText,
    chunkerMode: "markdown",
    textChunkLimit: DEFAULT_CHUNK_LIMIT,
    sendText: async ({ cfg, accountId, threadId, text, replyToId }) => ({
      channel: CHANNEL_ID,
      messageId: await sendConversationText({
        cfg,
        accountId,
        agent: resolveAccount(cfg).agent,
        threadId,
        text,
        replyTo: await deliveryReplyTo(cfg, threadId, replyToId),
        log: outboundLog,
      }),
    }),
    sendMedia: async ({ cfg, accountId, threadId, text, mediaUrl, mediaAccess, mediaLocalRoots, mediaReadFile, replyToId }) => ({
      channel: CHANNEL_ID,
      messageId: await sendConversationMedia({
        cfg,
        accountId,
        agent: resolveAccount(cfg).agent,
        threadId,
        text,
        mediaUrl,
        maxBytes: mediaMaxBytes(cfg, accountId),
        access: { mediaAccess, localRoots: mediaLocalRoots, readFile: mediaReadFile },
        replyTo: await deliveryReplyTo(cfg, threadId, replyToId),
        log: outboundLog,
      }),
    }),
    presentationCapabilities: PRESENTATION_CAPABILITIES,
    renderPresentation: ({ payload, presentation }) => renderedPayload(payload, presentation, presentationSdk, outboundLog),
    sendPayload: async ({ cfg, accountId, threadId, payload, mediaAccess, mediaLocalRoots, mediaReadFile, replyToId }) => ({
      channel: CHANNEL_ID,
      messageId: await sendConversationPayload({
        cfg,
        accountId,
        agent: resolveAccount(cfg).agent,
        threadId,
        text: payload.text,
        mediaUrls: mediaUrls(payload.mediaUrl, ...(payload.mediaUrls ?? [])),
        presentation: channelCard(payload),
        sdk: presentationSdk,
        log: outboundLog,
        maxBytes: mediaMaxBytes(cfg, accountId),
        access: { mediaAccess, localRoots: mediaLocalRoots, readFile: mediaReadFile },
        replyTo: await deliveryReplyTo(cfg, threadId, replyToId),
      }),
    }),
    afterDeliverPayload: async ({ target, payload, results }) => {
      const convId = String(target.threadId ?? "").toLowerCase();
      const messageId = results[0]?.messageId;
      if (isId(convId) && messageId && payload.text?.trim()) {
        const origin = outboundTurn.getStore();
        const notify = () => notifyReply(convId, messageId, payload.text!);
        if (origin?.message.convId === convId) await origin.host.effect(origin.message, notify);
        else await notify();
      }
    },
  },
});
