import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
let stateDir;
export const resolveStateDir = () => stateDir ??= mkdtempSync(path.join(os.tmpdir(), "yorozu-host-"));
process.once("exit", () => { if (stateDir) rmSync(stateDir, { recursive: true, force: true }); });
export const acquireFileLock = async () => ({ release: async () => {} });

export const host = {
  sessions: new Map(),
  transcripts: new Map(),
  stores: new Map(),
  sent: [],
  notifications: [],
  reactions: new Map(),
  cap: undefined,
  run: undefined,
  queued: false,
  dispatched: true,
  stage: undefined,
  register: undefined,
  entries: undefined,
  calls: undefined,
  loads: undefined,
  lookup: undefined,
  delete: undefined,
  batches: [],
  batchStatus: undefined,
  batchHold: undefined,
  mirrors: [],
  mirror: undefined,
  relay: undefined,
  rerun: undefined,
  chatCommands: undefined,
  skillCommands: undefined,
  pluginMatch: undefined,
  claimThrows: false,
  runStart: undefined,
  skillCalls: [],
  skillPrepare: undefined,
  files: undefined,
  typingCap: false,
  runtimeScope: undefined,
  broadcast: undefined,
};

const openKeyedStore = ({ namespace, maxEntries, retention }) => {
  const rows = host.stores.get(namespace) ?? host.stores.set(namespace, new Map()).get(namespace);
  return {
    register: async (key, value, opts) => {
      if (retention === "retained" && opts?.ttlMs !== undefined) throw new Error("Retained plugin state does not accept a TTL.");
      if (typeof host.register === "function") await host.register(namespace, key, value);
      if (host.register === "reject") throw new Error("store down");
      if (host.register === "hang") await new Promise(() => {});
      if (host.register === "slow") await new Promise((resolve) => setImmediate(resolve));
      opts?.assertCurrent?.();
      rows.delete(key);
      rows.set(key, value);
      const cap = host.cap ?? maxEntries;
      if (cap !== undefined) {
        for (const old of rows.keys()) {
          if (rows.size <= cap) break;
          rows.delete(old);
        }
      }
      host.calls?.push({ kind: "write", namespace, key, value });
    },
    lookup: async (key) => {
      if (typeof host.lookup === "function") await host.lookup(namespace, key);
      if (host.lookup === "reject") throw new Error("store down");
      if (host.lookup === "hang" || (host.lookup === "cards-hang" && namespace === "presentations")) await new Promise(() => {});
      return rows.get(key);
    },
    delete: async (key, opts) => {
      if (typeof host.delete === "function") await host.delete(namespace, key);
      opts?.assertCurrent?.();
      return rows.delete(key);
    },
    entries: async () => {
      if (typeof host.entries === "function") await host.entries(namespace);
      if (host.entries === "reject") throw new Error("store down");
      return [...rows].map(([key, value]) => ({ key, value }));
    },
  };
};

export const resolveTextChunkLimit = (cfg, _channel, _account, { fallbackLimit }) => cfg.limit ?? fallbackLimit;
export const chunkMarkdownText = (text, limit) => text.match(new RegExp(`[\\s\\S]{1,${limit}}`, "g")) ?? [];
export const resolveChunkMode = (cfg) => cfg.chunkMode ?? "length";
export const chunkMarkdownTextWithMode = (text, limit) => text.split("\n\n").flatMap((part) => chunkMarkdownText(part, limit));
export const resolveAgentRoute = ({ defaultAgentId, accountId }) => ({
  agentId: defaultAgentId, accountId: accountId ?? "default", sessionKey: `agent:${defaultAgentId}:yorozu:direct:owner`,
});
export const resolveThreadSessionKeys = ({ baseSessionKey, threadId }) => ({ sessionKey: `${baseSessionKey}:thread:${threadId}` });
export const getSessionEntry = ({ sessionKey }) => host.sessions.get(sessionKey);
export const listSessionEntries = () => [...host.sessions].map(([sessionKey, entry]) => ({ sessionKey, entry }));
export const loadTranscriptEventsSync = ({ sessionId }) => {
  host.loads?.push(sessionId);
  return host.transcripts.get(sessionId) ?? [];
};
export const patchSessionEntry = async ({ sessionKey, update }) => {
  const entry = host.sessions.get(sessionKey);
  const patch = entry && update(entry);
  if (patch) host.sessions.set(sessionKey, { ...entry, ...patch });
};
export const getSessionEntryAsync = async (params) => {
  const entry = getSessionEntry(params);
  await host.beforeSessionRead?.(params.sessionKey);
  return entry;
};
export const listSessionEntriesAsync = async (params) => listSessionEntries(params);
export const loadTranscriptEvents = async (params) => loadTranscriptEventsSync(params);
export const readTranscriptStatsAsync = async ({ sessionId }) => ({ maxSeq: (host.transcripts.get(sessionId) ?? []).length, sizeBytes: Buffer.byteLength(JSON.stringify(host.transcripts.get(sessionId) ?? [])) });
export const prepareSessionEntryPatch = ({ prepare, ...params }) => patchSessionEntry({ ...params, update: prepare });
export const deleteSessionEntry = async ({ sessionKey }) => void host.sessions.delete(sessionKey);
export const generateConversationLabel = async () => null;
export const buildChannelInboundEventContext = (context) => context;
const authorizeCommands = async ({ ctx, cfg }) => {
  const lists = cfg.commands?.allowFrom;
  const list = lists?.[ctx.Provider] ?? lists?.["*"];
  return { isAuthorizedSender: !Array.isArray(list) || list.includes("*") || list.includes(ctx.SenderId) };
};
export let resolveCommandAuthorizationAsync = authorizeCommands;
export const offerCommandAuthorization = (offered) => {
  resolveCommandAuthorizationAsync = offered ? authorizeCommands : undefined;
};
export const toInboundMediaFactsWithMetadata = async (files) => (host.files ? files : []);
export const getAgentScopedMediaLocalRoots = () => [];
export const createTypingCallbacks = ({ start, stop, maxDurationMs }) => {
  let cap;
  const end = () => {
    clearTimeout(cap);
    cap = undefined;
    return stop();
  };
  return {
    onReplyStart: () => {
      if (host.typingCap && maxDurationMs) cap ??= setTimeout(end, maxDurationMs);
      return start();
    },
    onIdle: end,
    onCleanup: end,
  };
};
export const runChannelInboundEvent = async ({ adapter }) => {
  if (!host.dispatched) return { dispatched: false };
  const turn = adapter.resolveTurn();
  host.calls?.push({ kind: "dispatch", messageId: turn.ctxPayload.messageId });
  const options = turn.replyOptions ?? {};
  const prepared = () => options.onPreparedAgentRunStart?.({ runId: "run", transcriptStart: null });
  const legacy = () => options.onAgentRunStart?.("run");
  const contract = host.runStart ?? (options.onPreparedAgentRunStart ? "prepared" : "legacy");
  const start = () => {
    if (contract !== "legacy") prepared();
    if (contract !== "prepared") legacy();
  };
  if (!host.queued) start();
  const dispatchResult = await host.run?.(turn.delivery.deliver, start, turn.ctxPayload, turn);
  return { dispatched: true, dispatchResult };
};

export const DEFAULT_ACCOUNT_ID = "default";
export const createChatChannelPlugin = (plugin) => plugin;
export const defineChannelPluginEntry = (entry) => entry;
export const ErrorCodes = { UNAVAILABLE: "UNAVAILABLE" };
export const errorShape = (code, message) => ({ code, message });
export const beginPairing = async () => {};
export const unpairDevice = async () => false;
export const buildThreadAwareOutboundSessionRoute = ({ route }) => route;
export const normalizeMessagePresentation = (raw) => raw;
export const renderMessagePresentationTableFallbackText = (b) => `${b.caption}`;
export const renderMessagePresentationChartFallbackText = (b) => `${b.title}`;
export const channelReadyPatch = () => ({});
export const channelStoppedPatch = () => ({});

export const loadHostKeys = async () => ({ room: "room", static: { publicKey: Buffer.alloc(32) } });
export const listCronJobs = async () => [];
export const checkPluginUpdate = async () => {};
export const setPluginUpdateRoot = () => {};
export const announceGatewayState = async () => {};
export const runRelayHost = async (options) => {
  host.relay = { ...options, onMessage: async (message, reply) => {
    if (!options.bind || await options.bind(message)) options.onMessage(message, reply);
  } };
  if (host.holdRelay) await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }));
};
export const runParked = (_signal, run, prepare) => {
  host.rerun = async (message, attempt) => {
    if (!prepare || await prepare(message)) run(message, attempt);
  };
};
let batchId = 0;
export const sendDurableMessageBatch = async (params) => {
  host.batches.push(params);
  if (typeof host.batchHold === "function") await host.batchHold(params);
  return { status: host.batchStatus ?? "sent", results: [{ messageId: `batch-${++batchId}` }] };
};
export const appendSessionTranscriptMessageByIdentity = async (params) => {
  host.mirrors.push(params);
  if (host.mirror === "reject") throw new Error("mirror down");
  if (host.mirror === "hang") await new Promise(() => {});
  return { appended: true, message: params.message, messageId: params.message?.__openclaw?.transport?.messageId };
};
const claimCheck = () => {
  if (host.claimThrows) throw Object.assign(new Error("claim check down"), { code: "CLAIM_DOWN" });
};
export const listSkillCommandsForAgents = () => {
  host.skillCalls.push("list");
  claimCheck();
  return host.skillCommands ?? [];
};
const prepareSkillCommands = async () => {
  host.skillCalls.push("prepare");
  if (host.skillPrepare === "hang") await new Promise(() => {});
  claimCheck();
  return host.skillCommands ?? [];
};
export let prepareSkillCommandsForAgents = prepareSkillCommands;
export const offerPrepareSkillCommands = (offered) => {
  prepareSkillCommandsForAgents = offered ? prepareSkillCommands : undefined;
};
export const listChatCommands = ({ skillCommands = [] } = {}) => {
  claimCheck();
  return [
    ...(host.chatCommands ?? [{ key: "steer", textAliases: ["/steer", "/tell"] }, { key: "followup", textAliases: ["/followup"] }]),
    ...skillCommands.map((spec) => ({ key: `skill:${spec.skillName}`, nativeName: spec.name, textAliases: [`/${spec.name}`] })),
  ];
};
export const matchPluginCommand = () => {
  claimCheck();
  return host.pluginMatch ?? null;
};
export const loadAttachmentIndex = async () => {};
export const mediaMaxBytes = () => 1;
export const loadMessageTimes = async () => {};
export const loadReactions = async () => {};
export const reactionActions = {};
export const userReaction = () => {};
const inRuntimeScope = () => {
  if (host.runtimeScope && !host.runtimeScope.getStore()) throw new Error("Yorozu runtime not initialised");
};
export const yorozuRuntime = { getRuntime: () => inRuntimeScope() ?? ({ state: { openKeyedStore }, channel: { reply: {} }, gateway: { subscribeSessionChanges: (listener) => { host.sessionChange = listener; return () => { delete host.sessionChange; }; } } }) };
export const broadcast = (events, ...rest) => host.broadcast ? host.broadcast(events, ...rest) : host.sent.push(...events);
export const activityTurn = (convId, change) => host.calls?.push({ kind: "activity", convId, change });
export const requestAuthHealthCheck = () => {};
export const modelCallEnded = () => {};
export const remoteAvailable = (agent) => agent === "main" && !!host.stall;
export const remoteStall = (convId) => host.stall(convId);
export const notifyReply = async (...args) => { host.notifications.push(args); };
export const noteFirstMessage = async () => {};
export const isTemporary = () => false;
export const park = async () => false;
export const requeue = (message) => openKeyedStore({ namespace: "retry" }).register(message.messageId, { message, attempt: 1, due: Date.now() });
export const messageTime = async (_convId, _rev, read, fallback) => (await read()) ?? fallback;
export const revOf = async (_agent, _sessionKey, sessionId) => {
  await host.beforeRevision?.(sessionId);
  return (host.transcripts.get(sessionId) ?? []).length;
};
export const stageOutbound = async (urls) => host.stage?.(urls) ?? { attachments: [], failures: [] };
export const uploadedFiles = async () => host.files ?? [];
export const attachmentAt = () => undefined;
export const attachmentsOf = () => [];
export const reactionsOf = (messageId) => host.reactions.get(messageId);
export const forgetCursor = async () => {};
