import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ReceiverCode } from "./components/shared/PairingQr";
export type PairingView =
  | { state: "unpaired" | "pairing" | "paired" }
  | { state: "confirming"; fingerprint: string; relayHost: string }
  | { state: "removed"; reason: "revoked" | "unreadable" };
export type Mark = { state: "queued" | "sent" | "delivered" | "read" } | { state: "failed"; reason: string };
export type Item = { id: string; kind: "user" | "agent" | "tools" | "reset"; text: string; tools: {callId:string;name:string;status:string}[]; mark: Mark | null; runFailed: boolean };
export type OpenConv = { convId: string; title: string; items: Item[]; olderMore: boolean; typing: boolean };
export type DeviceInfo = { id: string; name?: string; pairedAt: number; push: boolean; current: boolean };
export type Invite = { link?: string; webLink?: string; fingerprint?: string; expiresAt?: number; error?: string };
export type DevicesView = { available: boolean; inviteAvailable: boolean; ready: boolean; roster: number; answered: number; complete: boolean; devices: DeviceInfo[] | null; error: string | null; invite: Invite | null; invitePending: boolean; inviteAsked: number; revoke: "pending" | "failed" | null; unconfirmed: string[] };
export type Snapshot = {
  pairing: PairingView;
  deviceCode?: ReceiverCode | null;
  status: string | null;
  lastClose?: string;
  updateRequired?: boolean;
  notice: { seq: number; text: string } | null;
  list: { convId: string; title: string }[];
  open: OpenConv | null;
  devices?: DevicesView;
  version: string;
  build: string;
};
export const fetchSnapshot = () => invoke<Snapshot>("snapshot");
export type Command = "submit_link" | "confirm_pairing" | "cancel_pairing" | "forget_pairing" | "pair_again" | "retry_connection" | "open_conversation" | "new_conversation" | "load_older" | "send_message" | "retry_message" | "start_device_code" | "stop_device_code" | "refresh_devices" | "remove_device" | "request_invite" | "revoke_this_device";
export const command = (name: Command, args?: { link?: string; convId?: string | null; text?: string; messageId?: string; id?: string }) => invoke<void>(name, args);
export function onChanged(callback: () => void): () => void {
  let active = true;
  const unlisten = listen("changed", callback).then(stop => { if (active) callback(); return stop; });
  return () => { active = false; void unlisten.then(stop => stop()); };
}
