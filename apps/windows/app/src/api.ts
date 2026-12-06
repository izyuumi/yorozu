import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ReceiverCode } from "./components/shared/PairingQr";
import type { Presentation } from "./components/Card";
import type { Erased } from "./screens/erased";
export type PairingView =
  | { state: "unpaired" | "pairing" | "paired" }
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
export type Item = { id: string; kind: "user" | "agent" | "tools" | "reset" | "error"; text: string; tools: {callId:string;name:string;status:string}[]; mark: Mark | null; runFailed: boolean; presentation?: Presentation; reactions?: Reactions; reactionPending?: boolean; notice?: string; failure?: FailedRowView };
export type Reactions = { user?: string; agent?: string };
export type OpenConv = { convId: string; title: string; items: Item[]; olderMore: boolean; typing: boolean; fresh?: boolean; awaiting?: boolean; stalled?: boolean };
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
  notice: { seq: number; text: string } | null;
  list: { convId: string; title: string; name?: string; renamable?: boolean; needsAttention?: boolean }[];
  erased?: Erased[];
  open: OpenConv | null;
  devices?: DevicesView;
  reactions?: boolean;
  crons?: Crons;
  canPatch?: boolean;
  search?: SearchResults;
  version: string;
  build: string;
  host?: HostView;
};
export type SignInProvider = { id: string; status: "expired" };
export type HostView = { name?: string; agent?: string; hostVersion?: string; app?: string; capabilities?: string[]; connected: boolean; relay: string; fingerprint: string; pairedAt?: number; signIn?: SignInProvider[]; signInHiddenUntil?: number };
export const fetchSnapshot = () => invoke<Snapshot>("snapshot");
export type Command = "submit_link" | "confirm_pairing" | "cancel_pairing" | "forget_pairing" | "pair_again" | "retry_connection" | "open_conversation" | "new_conversation" | "load_older" | "send_message" | "retry_message" | "resend_message" | "dismiss_sign_in" | "start_device_code" | "stop_device_code" | "refresh_crons" | "ack_erased" | "rename_conversation" | "search_conversations" | "open_settings" | "refresh_devices" | "remove_device" | "request_invite" | "revoke_this_device" | "react";
export const command = (name: Command, args?: { link?: string; convId?: string | null; text?: string; messageId?: string; id?: string; ids?: string[]; seq?: number; emoji?: string; title?: string; query?: string; originalMessageId?: string; itemId?: string }) => invoke<void>(name, args);
export function onChanged(callback: () => void): () => void {
  let active = true;
  const unlisten = listen("changed", callback).then(stop => { if (active) callback(); return stop; });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
