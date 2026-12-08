import { CONVERSATION_GENERATION, HISTORY_REQUEST_ID, type Event, type PeerInfo } from "./envelope.js";

export const supportsGeneration = (peer: PeerInfo) =>
  peer.capabilities.includes(CONVERSATION_GENERATION) && peer.capabilities.includes(HISTORY_REQUEST_ID);

const strip = <T extends object>(data: T, fields: readonly string[]): T =>
  fields.some(field => Object.hasOwn(data, field)) ?
    Object.fromEntries(Object.entries(data).filter(([field]) => !fields.includes(field))) as T : data;

const version = ["generation", "state", "metadataRev", "transcriptRev"];
const turn = ["generation", "turnId", "finalAnswer", "transcriptRev"];
const extensions = [...version, ...turn, "journal", "journalAfter", "journalThrough", "journalNext", "lowestScannedSeq"];
const extended = (data: object) => extensions.some(key => Object.hasOwn(data, key));

export function legacyConversation(event: Event): Event {
  if (!extended(event.data) &&
      !(event.kind === "history" && "items" in event.data && event.data.items.some(extended)) &&
      !(event.kind === "conv_list" && event.data.conversations?.some(extended))) return event;
  switch (event.kind) {
    case "conv_list": {
      const data = strip(event.data, ["journal", "journalAfter", "journalThrough", "journalNext"]);
      return { kind: event.kind, data: data.conversations ? {
        ...data, conversations: data.conversations.map(row => strip(row, version)),
      } : data };
    }
    case "history": {
      if (!("items" in event.data)) return { kind: event.kind, data: strip(event.data, ["generation"]) };
      return { kind: event.kind, data: {
        ...strip(event.data, [...version, "lowestScannedSeq"]), items: event.data.items.map(row => strip(row, turn)),
      } };
    }
    case "conv_update": return { kind: event.kind, data: strip(event.data, version) };
    case "message": return { kind: event.kind, data: strip(event.data, turn) };
    case "delivered": case "run_started": return { kind: event.kind, data: strip(event.data, turn) };
    case "input_state": return { kind: event.kind, data: strip(event.data, turn) };

    case "error": return { kind: event.kind, data: strip(event.data, turn) };
    case "tool": return { kind: event.kind, data: strip(event.data, turn) };
    case "typing": return { kind: event.kind, data: strip(event.data, turn) };
    case "reply": return { kind: event.kind, data: strip(event.data, turn) };
    default: return event;
  }
}
