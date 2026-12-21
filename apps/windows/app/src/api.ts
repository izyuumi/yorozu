import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ReceiverCode } from "./components/shared/PairingQr";
import type { Presentation } from "./components/Card";
import type { Erased } from "./screens/erased";
import type { LocalNetworkView, Route } from "./screens/localNetworkLogic";
export type PairingView =
  | { state: "unpaired" | "importOffer" | "importing" | "pairing" | "paired" }
  | { state: "confirming"; fingerprint: string; relayHost: string }
  | { state: "removed"; reason: "revoked" | "unreadable" };
export type Mark = { state: "queued" | "sent" | "delivered" | "read" } | { state: "failed"; reason: string };
export type FailedRowView = {
  originalMessageId: string;
  errorCode: string;
  reason?: string;
  command?: string;
  rawMessage?: string;
  resent: boolean;
  offersResend: boolean;
  canResend: boolean;
};
export type Attachment = { id: string; name: string; mime: string; size: number };
export type TransferDirection = "upload" | "download";
export type TransferStatus = { state: "queued" | "transferring" | "paused" | "completed" } | { state: "failed"; reason: string };
export type TransferView = {
  attachmentId: string; name: string; mime: string; size: number; direction: TransferDirection; convId?: string; status: TransferStatus;
  doneChunks: number; totalChunks: number; progress: number; localPath?: string;
};
export type StagedAttachment = { id: string; name: string; mime: string; size: number; isImage: boolean; previewUrl?: string };
export type StageBatchResult = { staged: StagedAttachment[]; errors: string[] };
export type AttachmentPreview = { local: boolean; dataUrl?: string };
export type SaveResult = "saved" | "downloading" | "cancelled";
export type AttachmentDragEvent = { type: "enter" | "over" | "leave" | "drop"; dropId?: string; x?: number; y?: number };
export type Item = { id: string; kind: "user" | "agent" | "tools" | "reset" | "error"; text: string; tools: {callId:string;name:string;status:string}[]; attachments?: Attachment[]; mark: Mark | null; runFailed: boolean; presentation?: Presentation; reactions?: Reactions; reactionPending?: boolean; notice?: string; failure?: FailedRowView; senderDeviceId?: string; senderDeviceName?: string };
export type Reactions = { user?: string; agent?: string };
export type OpenConv = { convId: string; title: string; items: Item[]; olderMore: boolean; typing: boolean; fresh?: boolean; openingRefreshUnavailable?: boolean; retry?: boolean; awaiting?: boolean; stalled?: boolean };
export type DeviceInfo = { id: string; name?: string; pairedAt: number; push: boolean; current: boolean };
export type Invite = { link?: string; webLink?: string; fingerprint?: string; expiresAt?: number; error?: string };
export type DevicesView = { available: boolean; inviteAvailable: boolean; ready: boolean; roster: number; answered: number; complete: boolean; devices: DeviceInfo[] | null; error: string | null; invite: Invite | null; invitePending: boolean; inviteAsked: number; revoke: "pending" | "failed" | null; unconfirmed: string[] };
export type SearchHit = { convId: string; messageId: string | null; ts: number; snippet: string; highlights: [number, number][] };
export type SearchResults = { query: string; truncated: boolean; groups: { convId: string; title: string; archived: boolean; hits: SearchHit[] }[] };
export type CronUnit = "day" | "hour" | "minute" | "second";
export type CronSchedule = ({ kind: "once" | "onExit" | "stream" }
  | { kind: "every"; n: number; unit: CronUnit }
  | { kind: "hourly"; minute: number }
  | { kind: "daily" | "weekdays"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "monthly"; day: number; hour: number; minute: number }) & { timeZone?: string };
export type CronJob = {
  id: string; name: string; enabled: boolean; schedule: CronSchedule | null; scheduleText: string;
  nextRunAt: number | null; lastRunAt: number | null; lastStatus: string | null; lastError: string | null; convId: string | null;
};
export type Crons = { jobs: CronJob[] | null; error: string | null };
export type Snapshot = {
  pairing: PairingView;
  deviceCode?: ReceiverCode | null;
  status: string | null;
  lastClose?: string;
  updateRequired?: boolean;
  replaced?: boolean;
  canImportMacPairing?: boolean;
  canPairWithThisMac?: boolean;
  findingLocalHost?: boolean;
  importedPairing?: boolean;
  notice: { seq: number; text: string } | null;
  list: { convId: string; section?: string; originDeviceId?: string; originDeviceName?: string; title: string; name?: string; renamable?: boolean; needsAttention?: boolean }[];
  erased?: Erased[];
  open: OpenConv | null;
  transfers?: TransferView[];
  attachmentsAvailable?: boolean;
  mediaMaxBytes?: number;
  devices?: DevicesView;
  reactions?: boolean;
  crons?: Crons;
  canPatch?: boolean;
  canOrganize?: boolean;
  search?: SearchResults;
  version: string;
  build: string;
  host?: HostView;
  localNetwork?: LocalNetworkView;
  route?: Route;
};
export type SignInProvider = { id: string; status: "expired" };
export type HostView = { name?: string; agent?: string; hostVersion?: string; app?: string; capabilities?: string[]; connected: boolean; relay: string; fingerprint: string; pairedAt?: number; signIn?: SignInProvider[]; signInHiddenUntil?: number };
export const fetchSnapshot = () => invoke<Snapshot>("snapshot");
export type Command = "submit_link" | "confirm_pairing" | "cancel_pairing" | "forget_pairing" | "pair_again" | "import_pairing" | "skip_import" | "pair_with_this_mac" |"retry_connection" | "retry_upload" | "open_conversation" | "new_conversation" | "load_older" | "send_message" | "retry_message" | "resend_message" | "dismiss_sign_in" | "start_device_code" | "stop_device_code" | "refresh_crons" | "ack_erased" | "erase_conversation" | "rename_conversation" | "set_section" | "rename_device" | "search_conversations" | "open_settings" | "refresh_devices" | "remove_device" | "request_invite" | "revoke_this_device" | "react" | "set_local_network" | "explain_local_network" | "open_local_network_settings";
export const command = (name: Command, args?: { link?: string; convId?: string | null; text?: string; messageId?: string; id?: string; ids?: string[]; seq?: number; emoji?: string; title?: string; name?: string; section?: string; query?: string; originalMessageId?: string; itemId?: string; allowed?: boolean }) => invoke<void>(name, args);
export function onChanged(callback: () => void): () => void {
  let active = true;
  const unlisten = listen("changed", callback).then(stop => { if (active) callback(); return stop; });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
export function onNotificationOpen(callback: () => void): () => void {
  let active = true;
  const unlisten = listen("notification-open", () => { if (active) callback(); }, { target: "main" });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
export const pickAttachments = (remaining: number) => invoke<StageBatchResult>("pick_attachments", { remaining });
export const stageDroppedAttachments = (dropId: string, remaining: number) => invoke<StageBatchResult>("stage_dropped_attachments", { dropId, remaining });
type PasteSource = { kind: "clipboard"; remaining: number } | { kind: "file"; name: string; mime: string; dataBase64: string };
export const stagePastedAttachments = (source: PasteSource) => invoke<StageBatchResult>("stage_pasted_attachment", { source });
export const discardStagedAttachment = (id: string) => invoke<void>("discard_staged_attachment", { id });
export const sendAttachments = (convId: string, text: string, stagedIds: string[]) => invoke<void>("send_attachments", { convId, text, stagedIds });
export const fetchAttachment = (attachment: Attachment) => invoke<void>("fetch_attachment", { attachment });
export const readAttachmentPreview = (attachment: Attachment, includeData: boolean) => invoke<AttachmentPreview>("read_attachment_preview", { attachment, includeData });
export const openAttachment = (attachment: Attachment) => invoke<boolean>("open_attachment", { attachment });
export const saveAttachmentAs = (attachment: Attachment) => invoke<SaveResult>("save_attachment_as", { attachment });
export const revealAttachment = (attachment: Attachment) => invoke<void>("reveal_attachment", { attachment });
export const startAttachmentDrag = (attachment: Attachment) => invoke<void>("start_attachment_drag", { attachment });
export type DownloadView = {
  attachmentId: string; filename: string; mimeType: string; sizeBytes: number; downloadedAtMs: number;
  conversationId: string; conversationTitle: string; messageId: string; senderKind: "agent" | "user";
  localPath: string; savedAsPath?: string; existsOnDisk: boolean;
};
export const listDownloads = () => invoke<DownloadView[]>("list_downloads");
export const removeDownloads = (attachmentIds: string[]) => invoke<void>("remove_downloads", { attachmentIds });
export function onDownloadsChanged(callback: () => void): () => void {
  let active = true;
  const unlisten = listen("downloads-changed", () => { if (active) callback(); }).then(stop => { if (active) callback(); return stop; });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
export function onAttachmentDrag(callback: (event: AttachmentDragEvent) => void): () => void {
  let active = true;
  const unlisten = listen<AttachmentDragEvent>("attachments-drag", event => { if (active) callback(event.payload); });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
