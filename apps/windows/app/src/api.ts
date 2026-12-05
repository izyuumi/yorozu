import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ReceiverCode } from "./components/shared/PairingQr";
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
export type Item = {
  id: string;
  kind: "user" | "agent" | "tools" | "reset" | "error";
  text: string;
  tools: {callId:string;name:string;status:string}[];
  mark: Mark | null;
  runFailed: boolean;
  notice?: string;
  failure?: FailedRowView;
};
export type OpenConv = { convId: string; title: string; items: Item[]; olderMore: boolean; typing: boolean; awaiting?: boolean; stalled?: boolean };
export type Snapshot = {
  pairing: PairingView;
  deviceCode?: ReceiverCode | null;
  status: string | null;
  lastClose?: string;
  updateRequired?: boolean;
  notice: { seq: number; text: string } | null;
  list: { convId: string; title: string; needsAttention?: boolean }[];
  open: OpenConv | null;
  version: string;
  build: string;
};
export const fetchSnapshot = () => invoke<Snapshot>("snapshot");
export type Command = "submit_link" | "confirm_pairing" | "cancel_pairing" | "forget_pairing" | "pair_again" | "retry_connection" | "open_conversation" | "new_conversation" | "load_older" | "send_message" | "retry_message" | "resend_message" | "start_device_code" | "stop_device_code";
export const command = (name: Command, args?: { link?: string; convId?: string | null; text?: string; messageId?: string; originalMessageId?: string; itemId?: string }) => invoke<void>(name, args);
export function onChanged(callback: () => void): () => void {
  let active = true;
  const unlisten = listen("changed", callback).then(stop => { if (active) callback(); return stop; });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
