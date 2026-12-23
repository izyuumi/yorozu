import { isPluginVersion } from "./plugin-version.js";
import { validReport, type ActivityReport } from "./liveactivity.js";
import type { AuthHealth } from "./authhealth.js";
import type { Presentation } from "./presentation.js";
import type { SignIn } from "./signin.js";

export const PROTOCOL_VERSION = 3;

export type PeerInfo = {
  protocolMin: number;
  protocolMax: number;
  app: string;
  name?: string;
  capabilities: string[];
  mediaMaxBytes?: number;
  agent?: string;
  hostVersion?: string;
  inputModes?: Record<string, InputMode[]>;
  min_plugin_version?: string;
};
export const ATTACHMENTS = "attachments";
export const DEVICES = "devices";
export const INVITE = "invite";
export const BROWSER_INVITE = "pair-browser-invite";
export const REPLIES = "replies";
export const REACTIONS = "reactions";
export const LIVE_ACTIVITY_PUSH = "liveActivityPush";
export const LIVE_ACTIVITY_HOST_WRITER = "liveActivityHostWriter";
export const RESUME = "resume";
export const DIRECT = "direct";
export const PUSH_PROXY = "push-proxy";
export const UNVERSIONED_WIRE = "unversioned-wire";
export const PRESENTATION = "presentation";
export const FAILURE_REASONS = "failure-reasons";
export const SESSION_REPORT = "session-report";
export const PQ_KEX = "pq-kex-1";
export const PQ_PUSH = "pq-push-1";
export const CONVERSATION_GENERATION = "conversation-generation";
export const INPUT_MODES = "input-modes-1";
export const HISTORY_REQUEST_ID = "history-request-id";
export const HISTORY_REPAIR = "history-repair";
export const REMOTE_CONTROL = "remote-control";
export const HOST_STATE = "host-state";

export const PEER_INFO: PeerInfo = {
  protocolMin: PROTOCOL_VERSION,
  protocolMax: PROTOCOL_VERSION,
  app: "0.1.0",
  capabilities: [ATTACHMENTS, DEVICES, "thread-sections", INVITE, REPLIES, REACTIONS, RESUME, UNVERSIONED_WIRE, PRESENTATION, FAILURE_REASONS, SESSION_REPORT, PQ_KEX, PQ_PUSH, INPUT_MODES, HISTORY_REQUEST_ID, HISTORY_REPAIR, CONVERSATION_GENERATION, HOST_STATE],
};

export const CHUNK_BYTES = 160 * 1024;
export type Attachment = { id: string; name: string; mime: string; size: number };
export type ReplyTo = { messageId: string; text?: string };
export type TurnStamp = { generation?: number; turnId?: string };
export type InputMode = "steer" | "queue";
export const isInputMode = (value: unknown): value is InputMode => value === "steer" || value === "queue";
export const inputModes = (openclaw: InputMode[], hermes: boolean): Record<string, InputMode[]> =>
  ({ openclaw, ...(hermes && { hermes: ["steer"] }) });
export type Message = TurnStamp & { convId: string; messageId: string; text: string; attachments?: Attachment[]; replyTo?: ReplyTo; mode?: InputMode };
export type InputState = TurnStamp & {
  convId: string;
  messageId: string;
  mode: InputMode;
  state: "steered" | "queued" | "accepted" | "started" | "dropped" | "handled";
  reason?: "queue-full" | "queue-evicted";
  backend?: "hermes";
};
export type InputStop = { convId: string; ok?: boolean };
export type Reaction = { convId: string; messageId: string; emoji: string; remove?: boolean; by?: "user" | "agent" };
export type Reactions = { user?: string; agent?: string };
export type MessageRef = TurnStamp & { convId: string; messageId: string };
export type Typing = TurnStamp & { convId: string; active: boolean };
export type Reply = TurnStamp & { transcriptRev?: number; finalAnswer?: true; convId: string; messageId: string; text: string; ts: number; attachments?: Attachment[]; replyTo?: ReplyTo; presentation?: Presentation; signIn?: SignIn };
export type ErrorInfo = TurnStamp & { code: string; message: string; convId?: string; messageId?: string; attachmentId?: string; reason?: string; provider?: string; requestId?: string };
export type Upload = {
  attachmentId: string;
  name: string;
  mime: string;
  size: number;
  index: number;
  count: number;
  data: string;
  sha256?: string;
};
export type UploadStatus = { attachmentId: string; size: number; count: number; sha256: string };
export type UploadState = { attachmentId: string; done: boolean; have: [number, number][] };
export type UploadAck = { attachmentId: string; index: number; done: boolean };
export type Download = { attachmentId: string; index: number };
export type Chunk = { attachmentId: string; index: number; count: number; data: string };
export type Tool = TurnStamp & { convId: string; messageId: string; callId: string; name: string; status: ToolStatus };
export type ToolStatus = "running" | "done" | "failed";
export type ConversationVersion = { generation: number; state: "live" | "erased"; metadataRev: number; transcriptRev: number };
export type JournalRow = ConversationVersion & { seq: number; convId: string } & Partial<Omit<ConvSummary, "convId">>;
export type ConvList = { conversations: (ConvSummary & Partial<ConversationVersion>)[]; journalAfter?: number; journalThrough?: number; journalNext?: number; journal?: JournalRow[] };
type ThreadMetadata = { section?: string; originDeviceId?: string; originDeviceName?: string };
export type ConvSummary = ThreadMetadata & { convId: string; updatedAt: number; rev: number; title?: string; archived?: true; pinnedAt?: number };
export type ConvPatch = { section?: string | null; convId: string; title?: string; archived?: boolean; pinned?: boolean; deleted?: boolean };
export type ConvUpdate = ThreadMetadata & Partial<ConversationVersion> & { convId: string; title?: string; archived?: true; pinnedAt?: number; deleted?: true };
export type HistoryRequest = { generation?: number; convId: string; before?: number; after?: number; requestId?: string };
export type History = HistoryRequest & Partial<ConversationVersion> & { items: HistoryItem[]; more: boolean; rev: number; lowestScannedSeq?: number; browserOldest?: number };
export type HistoryTool = { callId: string; name: string; status: ToolStatus };
export type HistoryItem = { turnId?: string; finalAnswer?: true } & (
  | { kind: "user" | "agent"; senderDeviceId?: string; senderDeviceName?: string; id: string; seq: number; ts: number; text: string; attachments?: Attachment[]; replyTo?: ReplyTo; reactions?: Reactions; presentation?: Presentation }
  | { kind: "tools"; id: string; seq: number; ts: number; tools: HistoryTool[] }
  | { kind: "reset"; id: string; seq: number; ts: number });
export type ReadCursor = { convId: string; messageId: string; ts: number; unread: boolean };
export type Foreground = { convId?: string | null; active?: boolean };
export type DeviceInfo = { id: string; name?: string; pairedAt: number; push: boolean; current: boolean; kex?: "pq1" | "classical" };
export type DeviceList = { devices?: DeviceInfo[]; error?: string };
export type DevicePatch = { name?: string; id: string; push?: boolean; removed?: boolean };
export type PairInvite = { target?: "browser"; requestId?: string; link?: string; webLink?: string; fingerprint?: string; expiresAt?: number; error?: string };
export type CronJob = {
  id: string;
  name: string;
  enabled: boolean;
  schedule: Record<string, unknown>;
  scheduleText: string;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: "ok" | "error" | "skipped";
  lastError?: string;
  delivery?: { channel: "yorozu"; threadId: string };
};
export type CronList = { jobs?: CronJob[]; error?: string };
export type PushToken = { token: string };
export type PushPreviewKey = { key: string };

export type RemoteState = "pending" | "live" | "ended" | "failed" | "locked";
export type RemoteSession = {
  convId: string;
  sessionId: string;
  state?: RemoteState;
  action?: "start" | "end";
  token?: string;
  expiresAt?: number;
  thumbnail?: string;
  width?: number;
  height?: number;
  reason?: string;
};
export type RemoteSignal = { sessionId: string; type: "offer" | "answer" | "ice"; sdp?: string; candidate?: string; sdpMid?: string; sdpMLineIndex?: number };
export type RemoteStatus = "pending" | "connecting" | "live";
export type HostState = { turns: string[]; remote?: RemoteStatus };


export type DirectHints = { port: number; lan: { address: string; prefix: number }[]; tailscale: { address: string }[]; magicDNS?: string };

export type Event =
  | { kind: "direct_hints"; data: DirectHints }
  | { kind: "auth_health"; data: AuthHealth }
  | { kind: "peer_info"; data: PeerInfo }
  | { kind: "message"; data: Message }
  | { kind: "delivered"; data: MessageRef }
  | { kind: "run_started"; data: MessageRef }
  | { kind: "input_state"; data: InputState }
  | { kind: "input_stop"; data: InputStop }
  | { kind: "typing"; data: Typing }
  | { kind: "reply"; data: Reply }
  | { kind: "reaction"; data: Reaction }
  | { kind: "error"; data: ErrorInfo }
  | { kind: "tool"; data: Tool }
  | { kind: "conv_list"; data: Partial<ConvList> }
  | { kind: "history"; data: HistoryRequest | History }
  | { kind: "read_cursor"; data: ReadCursor }
  | { kind: "foreground"; data: Foreground }
  | { kind: "cron_list"; data: CronList }
  | { kind: "device_list"; data: DeviceList }
  | { kind: "device_patch"; data: DevicePatch }
  | { kind: "pair_invite"; data: PairInvite }
  | { kind: "conv_patch"; data: ConvPatch }
  | { kind: "conv_update"; data: ConvUpdate }
  | { kind: "upload"; data: Upload }
  | { kind: "upload_ack"; data: UploadAck }
  | { kind: "upload_status"; data: UploadStatus }
  | { kind: "upload_state"; data: UploadState }
  | { kind: "download"; data: Download }
  | { kind: "chunk"; data: Chunk }
  | { kind: "live_activity"; data: ActivityReport }
  | { kind: "push_token"; data: PushToken }
  | { kind: "push_preview_key"; data: PushPreviewKey }
  | { kind: "remote_session"; data: RemoteSession }
  | { kind: "remote_signal"; data: RemoteSignal }
  | { kind: "host_state"; data: HostState };

export type Invalid = { kind: "invalid"; name: string; convId?: string; messageId?: string; attachmentId?: string; requestId?: string };
export type Received = Event | Invalid | { kind: "unknown"; name: string };

const THUMBNAIL_MAX = 512 * 1024;
const SIGNAL_MAX = 64 * 1024;
const REMOTE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const isRemoteToken = (value: unknown): value is string => typeof value === "string" && REMOTE_TOKEN.test(value);
const remoteState = (value: unknown): value is RemoteState =>
  value === "pending" || value === "live" || value === "ended" || value === "failed" || value === "locked";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/;
export const isRequestId = (value: unknown): value is string => typeof value === "string" && REQUEST_ID.test(value);
export const answering = (event: Event): { requestId?: string } =>
  event.kind === "history" && event.data.requestId !== undefined ? { requestId: event.data.requestId } : {};

export function negotiate(mine: PeerInfo, theirs: PeerInfo): number | null {
  const version = Math.min(mine.protocolMax, theirs.protocolMax);
  return version >= Math.max(mine.protocolMin, theirs.protocolMin) ? version : null;
}

export const encodeEvent = (event: Event): Buffer => Buffer.from(JSON.stringify(event), "utf8");

type Fields = Record<string, unknown>;
const str = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): boolean => v === undefined || typeof v === "string";
const optBool = (v: unknown): boolean => v === undefined || typeof v === "boolean";
const int = (v: unknown): v is number => Number.isSafeInteger(v);
const optInt = (v: unknown): boolean => v === undefined || int(v);
const ref = (d: Fields): boolean => isId(d.convId) && isId(d.messageId);
const nat = (v: unknown): v is number => int(v) && v >= 0;
const sha256 = (v: unknown): boolean => str(v) && /^[0-9a-f]{64}$/.test(v);
const label = (v: unknown, max: number): boolean => str(v) && v.length > 0 && v.length <= max;
const attachment = (a: unknown): boolean => {
  if (typeof a !== "object" || a === null) return false;
  const d = a as Fields;
  return isId(d.id) && label(d.name, 255) && label(d.mime, 255) && nat(d.size);
};
const attachments = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.length <= 32 && v.every(attachment));
const part = (d: Fields): boolean => isId(d.attachmentId) && nat(d.index);
const replyTo = (v: unknown): boolean =>
  v === undefined || (typeof v === "object" && v !== null && isId((v as Fields).messageId) && optStr((v as Fields).text));

const valid: Record<Event["kind"], (d: Fields) => boolean> = {
  auth_health: (d) => Array.isArray(d.providers),
  direct_hints: (d) => int(d.port) && d.port > 0 && d.port <= 65535 && optStr(d.magicDNS) &&
    Array.isArray(d.lan) && d.lan.every((i) => i && str(i.address) && nat(i.prefix) && i.prefix <= 128) &&
    Array.isArray(d.tailscale) && d.tailscale.every((i) => i && str(i.address)),
  peer_info: (d) =>
    int(d.protocolMin) &&
    int(d.protocolMax) &&
    str(d.app) &&
    optStr(d.name) &&
    Array.isArray(d.capabilities) &&
    d.capabilities.every(str) &&
    (d.mediaMaxBytes === undefined || nat(d.mediaMaxBytes)),
  message: (d) => ref(d) && str(d.text) && attachments(d.attachments) && replyTo(d.replyTo),
  delivered: ref,
  run_started: ref,
  input_state: (d) => ref(d) && isInputMode(d.mode) && str(d.state) && optStr(d.reason) && optStr(d.backend),
  input_stop: (d) => isId(d.convId) && optBool(d.ok),
  typing: (d) => isId(d.convId) && typeof d.active === "boolean",
  reply: (d) => ref(d) && str(d.text) && int(d.ts) && attachments(d.attachments) && replyTo(d.replyTo),
  reaction: (d) =>
    ref(d) && label(d.emoji, 32) && optBool(d.remove) && optStr(d.by),
  error: (d) => str(d.code) && str(d.message) && optStr(d.convId) && optStr(d.messageId) && optStr(d.attachmentId) && optStr(d.reason) && optStr(d.provider),
  tool: (d) =>
    ref(d) && str(d.callId) && str(d.name) && str(d.status),
  conv_list: (d) => d.conversations === undefined || Array.isArray(d.conversations),
  history: (d) => isId(d.convId) && optInt(d.before) && optInt(d.after) && (d.requestId === undefined || isRequestId(d.requestId)) && (d.items === undefined || Array.isArray(d.items)),
  read_cursor: (d) => ref(d) && int(d.ts) && typeof d.unread === "boolean",
  foreground: (d) =>
    (d.convId === undefined || d.convId === null || isId(d.convId)) && (d.active === undefined || typeof d.active === "boolean"),
  cron_list: (d) => (d.jobs === undefined || Array.isArray(d.jobs)) && optStr(d.error),
  device_list: (d) => (d.devices === undefined || Array.isArray(d.devices)) && optStr(d.error),
  pair_invite: (d) => (d.target === undefined || d.target === "browser") &&
    (d.requestId === undefined || (d.target === "browser" && isRequestId(d.requestId))) && optStr(d.link) && optStr(d.webLink) && optStr(d.fingerprint) && optInt(d.expiresAt) && optStr(d.error),
  device_patch: (d) =>
    label(d.id, 64) && (d.name === undefined || (str(d.name) && label(d.name.trim(), 64))) && optBool(d.push) && optBool(d.removed),
  upload: (d) =>
    part(d) && label(d.name, 255) && label(d.mime, 255) && nat(d.size) && int(d.count) && d.count >= 1 &&
    (d.index as number) < d.count && str(d.data) && (d.sha256 === undefined || sha256(d.sha256)),
  upload_ack: (d) => part(d) && typeof d.done === "boolean",
  upload_status: (d) => isId(d.attachmentId) && nat(d.size) && int(d.count) && d.count >= 1 && sha256(d.sha256),
  upload_state: (d) =>
    isId(d.attachmentId) &&
    typeof d.done === "boolean" &&
    Array.isArray(d.have) &&
    d.have.every((r) => Array.isArray(r) && r.length === 2 && r.every(nat)),
  download: part,
  chunk: (d) => part(d) && int(d.count) && d.count >= 1 && (d.index as number) < d.count && str(d.data),
  conv_patch: (d) =>
    isId(d.convId) &&
    (d.section === null || d.section === undefined || (str(d.section) && d.section.trim().length <= 64)) && optStr(d.title) &&
    (d.archived === undefined || typeof d.archived === "boolean") &&
    (d.pinned === undefined || typeof d.pinned === "boolean") &&
    optBool(d.deleted),
  conv_update: (d) => isId(d.convId),
  live_activity: validReport,
  push_token: (d) => str(d.token) && d.token.length > 0 && d.token.length <= 1024 && /^(?:[0-9a-f]{2})+$/i.test(d.token),
  push_preview_key: (d) => str(d.key) && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(d.key),
  remote_session: (d) => isId(d.convId) && isId(d.sessionId) &&
    (d.action === "start" || d.action === "end" ? d.state === undefined : remoteState(d.state) && d.action === undefined) &&
    (d.token === undefined || isRemoteToken(d.token)) && (d.thumbnail === undefined || (str(d.thumbnail) && d.thumbnail.length <= THUMBNAIL_MAX)) &&
    optInt(d.expiresAt) && optInt(d.width) && optInt(d.height) && (d.reason === undefined || label(d.reason, 64)),
  remote_signal: (d) => isId(d.sessionId) &&
    (d.type === "ice" ? label(d.candidate, SIGNAL_MAX) && (d.sdpMid === undefined || label(d.sdpMid, 64)) && optInt(d.sdpMLineIndex)
      : (d.type === "offer" || d.type === "answer") && label(d.sdp, SIGNAL_MAX)),
  host_state: (d) => Array.isArray(d.turns) && d.turns.every(isId) &&
    (d.remote === undefined || d.remote === "pending" || d.remote === "connecting" || d.remote === "live"),
};

export const LIMITS = "at most 32 attachments; names and types of 1 to 255 characters; device ids up to 64 characters; emoji up to 32";

export function rejection(received: Invalid | { kind: "unknown"; name: string } | null): ErrorInfo {
  if (!received) return { code: "bad_request", message: "the host could not read this event" };
  if (received.kind === "unknown") return { code: "unsupported", message: `this host does not handle "${received.name}"` };
  const { kind: _kind, name, ...ids } = received;
  return { code: "bad_request", message: `"${name}" was refused: it breaks the protocol's limits (${LIMITS})`, ...ids };
}

export function parseEvent(bytes: Uint8Array): Received | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { kind, data } = value as Fields;
  if (!str(kind)) return null;
  const check = Object.hasOwn(valid, kind) ? valid[kind as Event["kind"]] : undefined;
  const fields = typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Fields) : undefined;
  if (kind === "direct_hints" || kind === "auth_health" || kind === "host_state" || !check) return { kind: "unknown", name: kind };
  if (fields && check(fields)) {
    if (kind === "peer_info" && !isPluginVersion(fields.min_plugin_version)) delete fields.min_plugin_version;
    return { kind, data } as Event;
  }
  const { convId, messageId, attachmentId, requestId } = fields ?? {};
  const invalid: Invalid = { kind: "invalid", name: kind };
  if (isId(convId)) invalid.convId = convId;
  if (isId(messageId)) invalid.messageId = messageId;
  if (isId(attachmentId)) invalid.attachmentId = attachmentId;
  if (kind === "history" && isRequestId(requestId)) invalid.requestId = requestId;
  return invalid;
}
