import { createHash } from "node:crypto";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { chunkMarkdownText, resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-runtime";
import { messageTime, revOf } from "./activity.js";
import { attachmentAt, attachmentsOf } from "./attachments.js";
import { cardKey, errorTag, mediaCards, turnCards, type StoredCard } from "./cards.js";
import { redactLoginCompletion, rewriteLoginHeading } from "./signin.js";
import {
  answering,
  isId,
  type Attachment,
  type ConvList,
  type ConvSummary,
  type Event,
  type History,
  type HistoryItem,
  type HistoryRequest,
  type HistoryTool,
  type ToolStatus,
} from "./envelope.js";
import { deletedNow, deletesLoaded, exclusive, gone, settle } from "./deleted.js";
import { cardKeys, cardTextKeys, storedCard, storedCardText } from "./presentations.js";
import type { GenerationHost } from "./generation-host.js";
import { reactionsOf } from "./reactions.js";
import { replyOf } from "./replies.js";
import { sessionEntries, sessionEntry, transcriptEvents, transcriptStats, type SessionEntry } from "./session-store.js";
import type { Materialized } from "./generation.js";
import { prefix, titleOf } from "./sessions.js";

const CHANNEL_ID = "yorozu";
export const DEFAULT_CHUNK_LIMIT = 4000;
const PAGE_ITEMS = 60;
const PAGE_BYTES = 192 * 1024;
const ITEM_CHARS = 60_000;
const LIST_MAX = 2000;
const LIST_READS = 8;
const CACHE_MAX = 8;
const MEDIA_MIRROR_WINDOW_MS = 30_000;
type TranscriptReply = { eventId: string; seq: number; ts: number; chunks: number; text: string; key: string; deliveryMirror: boolean };
const MESSAGE_TOOL = "message";
const MESSAGE_CALL_WINDOW_MS = 10 * 60_000;
const MESSAGE_RESULT_SLACK_MS = 1_000;
type ReplyChunks = NonNullable<StoredCard["reply"]>;
type MessageCall = { seq: number; ts: number; turn?: string; resultSeq?: number; resultTs?: number };
type Built = {
  rawSequences: number[];
  items: HistoryItem[];
  cards: Map<string, string>;
  turns: Map<number, string>;
  replies: Map<string, TranscriptReply[]>;
  deliveryMirrors: TranscriptReply[];
  messageCalls: MessageCall[];
};
const cache = new Map<string, Built & { sessionId: string; rev: number }>();

export async function answerRequest(
  cfg: OpenClawConfig,
  agent: string,
  request: Event,
  log?: ChannelGatewayContext["log"],
  reply?: (events: Event[]) => void,
  generations?: GenerationHost,
  versioned = false,
): Promise<Event | Event[] | undefined> {
  const out = (...events: Event[]): Event | Event[] => {
    if (!reply) return events.length === 1 ? events[0]! : events;
    reply(events);
    return [];
  };
  try {
    if (request.kind === "conv_list") {
      if (versioned && generations) return out(await generations.read(cfg, request));
      const { conversations } = await listConversations(agent);
      return out({ kind: "conv_list", data: { conversations: conversations.filter(({ convId }) => !deletedNow(convId)) } });
    }
    if (request.kind === "history") {
      const { convId } = request.data;
      return await exclusive(convId, async () => {
        const state = await settle(convId);
        if (state !== "pending" && versioned && generations) return out(await generations.read(cfg, request));
        if (state === "deleted") return out({ kind: "history", data: emptyPage(request.data) }, gone(convId));
        if (state === "pending") return out({ kind: "error", data: { code: "internal", message: "the conversation is being deleted; try again", convId, ...answering(request) } });
        const page = () => historyPage(cfg, agent, request.data, log);
        return out({ kind: "history", data: await (generations ? generations.serial(page) : page()) });
      });
    }
  } catch (error) {
    log?.warn(`yorozu: ${request.kind} failed: ${String(error)}`);
    const convId = request.kind === "history" ? request.data.convId : undefined;
    return { kind: "error", data: { code: "internal", message: String(error).slice(0, 500), ...(convId ? { convId } : {}), ...answering(request) } };
  }
  return undefined;
}

export async function materializedConversation(agent: string, convId: string, entry?: SessionEntry,
  cached?: { sessionId?: string; sizeBytes?: number; row: { rev?: number; updatedAt?: number } }): Promise<Materialized | undefined> {
  const sessionKey = prefix(agent) + convId;
  entry ??= await sessionEntry({ agentId: agent, sessionKey });
  if (!entry?.sessionId) return undefined;
  const { sessionId } = entry;
  const { maxSeq: rev, sizeBytes } = await transcriptStats({ agentId: agent, sessionKey, sessionId });
  const title = titleOf(entry);
  const cachedTime = cached?.sessionId === sessionId && cached.sizeBytes === sizeBytes && cached.row.rev === rev
    ? cached.row.updatedAt : undefined;
  const updatedAt = cachedTime ?? await lastMessageTime(agent, sessionKey, sessionId) ?? entry.updatedAt ?? 0;
  return { sessionId, sizeBytes, summary: { convId, updatedAt, rev, ...(title && { title }),
    ...(entry.archivedAt !== undefined && { archived: true }), ...(entry.pinnedAt !== undefined && { pinnedAt: entry.pinnedAt }) } };
}

export async function materializedConversations(agent: string) {
  const rows: Materialized[] = [];
  const start = prefix(agent);
  for (const { sessionKey, entry } of await sessionEntries(agent)) {
    const convId = sessionKey.startsWith(start) ? sessionKey.slice(start.length) : "";
    if (!isId(convId) || !entry.sessionId || deletedNow(convId)) continue;
    const item = await materializedConversation(agent, convId, entry);
    if (item) rows.push(item);
  }
  return rows.filter(({ summary }) => !deletedNow(summary.convId));
}

export async function listConversations(agent: string): Promise<ConvList> {
  const start = prefix(agent);
  await deletesLoaded();
  const entries = (await sessionEntries(agent)).flatMap(({ sessionKey, entry }) => {
    const convId = sessionKey.startsWith(start) ? sessionKey.slice(start.length) : "";
    return isId(convId) && entry.sessionId && !deletedNow(convId) ? [{ convId, sessionKey, entry, sessionId: entry.sessionId }] : [];
  });
  const conversations = new Array<ConvSummary>(entries.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(LIST_READS, entries.length) }, async () => {
    while (next < entries.length) {
      const i = next++;
      const { convId, sessionKey, entry, sessionId } = entries[i]!;
      const title = titleOf(entry);
      const rev = await revOf(agent, sessionKey, sessionId);
      conversations[i] = {
        convId,
        updatedAt: await messageTime(convId, rev, () => lastMessageTime(agent, sessionKey, sessionId), entry.updatedAt ?? 0),
        rev,
        ...(title ? { title } : {}),
        ...(entry.archivedAt !== undefined ? { archived: true as const } : {}),
        ...(entry.pinnedAt !== undefined && { pinnedAt: entry.pinnedAt }),
      };
    }
  }));
  conversations.sort((a, b) => b.updatedAt - a.updatedAt);
  return { conversations: conversations.filter(({ convId }) => !deletedNow(convId)).slice(0, LIST_MAX) };
}

const emptyPage = ({ convId, before, after, requestId }: HistoryRequest): History =>
  ({ convId, items: [], more: false, rev: 0, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}), ...(requestId !== undefined ? { requestId } : {}) });

export async function historyPage(
  cfg: OpenClawConfig,
  agent: string,
  request: HistoryRequest,
  log?: ChannelGatewayContext["log"],
  generationSnapshot = false,
): Promise<History> {
  const { convId, before, after } = request;
  const empty = emptyPage(request);
  if (generationSnapshot && deletedNow(convId)) return empty;
  const built = await itemsOf(cfg, agent, convId, generationSnapshot);
  if (!built) return empty;
  const { rev } = built;
  const picked: HistoryItem[][] = [];
  let bytes = 0;
  let more = false;
  let storeDown = false;
  const read = async <T>(get: () => Promise<T>): Promise<T | undefined> => {
    if (storeDown) return undefined;
    try {
      return await get();
    } catch (error) {
      if (storeDown) return undefined;
      storeDown = true;
      log?.warn(`yorozu: the card store did not answer (${errorTag(error)}); this history page goes out without cards`);
      return undefined;
    }
  };
  let textStoreDown = false;
  const readText = async <T>(get: () => Promise<T>): Promise<T | undefined> => {
    if (textStoreDown) return undefined;
    try { return await get(); }
    catch { textStoreDown = true; return undefined; }
  };
  const [listed = [], textKeys = []] = await Promise.all([
    built.cards.size || built.turns.size || built.messageCalls.length ? read(() => cardKeys(convId)) : undefined,
    built.turns.size ? readText(() => cardTextKeys(convId)) : undefined,
  ]);
  const has = new Set(listed);
  const hasText = new Set(textKeys);
  const turnKeys = [...new Set([...listed, ...textKeys])];
  const replace = new Map<string, HistoryItem[]>();
  const anchorOf = (ts: number, turn?: string): number | undefined => {
    let found: MessageCall | undefined;
    for (const call of built.messageCalls) {
      if (call.ts > ts) continue;
      if (turn !== undefined && call.turn !== turn) continue;
      if (turn === undefined) {
        const during = call.resultTs ? ts <= call.resultTs + MESSAGE_RESULT_SLACK_MS : ts - call.ts <= MESSAGE_CALL_WINDOW_MS;
        if (!call.ts || !during) continue;
      }
      found = call;
    }
    return found && (found.resultSeq ?? found.seq);
  };
  type Restored = { seq: number; items: HistoryItem[] };
  const restoreCards = async (prefix: string, replies: TranscriptReply[], turnEnd?: number): Promise<Restored[]> => {
    const extra: Restored[] = [];
    const distanceFrom = (reply: TranscriptReply, ts: number) => reply.ts ? Math.abs(reply.ts - ts) : Infinity;
    const findMirror = (matches: TranscriptReply[], liveTs?: number, except?: TranscriptReply) => {
      let nearest: TranscriptReply | undefined;
      let distance = Infinity;
      for (const reply of matches) {
        if (reply === except || has.has(reply.key) || replace.has(chunkId(built.sessionId, reply.eventId, 0))) continue;
        const delta = liveTs === undefined ? 0 : distanceFrom(reply, liveTs);
        if (liveTs !== undefined && turnEnd === undefined && delta > MEDIA_MIRROR_WINDOW_MS) continue;
        if (nearest && delta >= distance) continue;
        if (!delta) return reply;
        nearest = reply;
        distance = delta;
      }
      return nearest;
    };
    const restoreItems = (card: StoredCard, chunks: ReplyChunks, seq: number): HistoryItem[] =>
      chunks.map(({ messageId, ts, text }, k) => {
        const replyTo = replyOf(messageId);
        const reactions = reactionsOf(messageId);
        return {
          kind: "agent", id: messageId, seq, ts, text: cut(text), ...(replyTo && { replyTo }), ...(reactions && { reactions }),
          ...(k === chunks.length - 1 && card.presentation && { presentation: card.presentation }),
          ...(k === chunks.length - 1 && card.attachments?.length && { attachments: card.attachments }),
        };
      });
    const replaceMirror = (mirrored: TranscriptReply, restored: HistoryItem[]) => {
      for (let k = 0; k < mirrored.chunks; k++) replace.set(chunkId(built.sessionId, mirrored.eventId, k), k === 0 ? restored : []);
    };
    const records: ({ card: StoredCard; chunks: ReplyChunks; ts: number; textOnly: boolean } | undefined)[] = [];
    for (const key of (turnEnd === undefined ? listed : turnKeys).filter((key) => key.startsWith(prefix))) {
      const rich = has.has(key) ? await read(() => storedCard(key)) : undefined;
      const textOnly = !rich && hasText.has(key);
      const card = rich ?? (textOnly ? await readText(() => storedCardText(key)) : undefined);
      const chunks = chunksOf(card?.reply);
      records.push(card && chunks ? { card, chunks, ts: chunks.at(-1)!.ts, textOnly } : undefined);
    }
    const mirrorTexts = (reply: TranscriptReply) => new Set([textKey(reply.text), textKey(reply.text.replace(ATTACHMENT_FAILURE_LINE, ""))]);
    const mediaMirrors = new Map<string, TranscriptReply[]>();
    for (const reply of replies) {
      if (!reply.deliveryMirror) continue;
      for (const text of mirrorTexts(reply)) {
        if (!text) continue;
        if (!mediaMirrors.has(text)) mediaMirrors.set(text, []);
        mediaMirrors.get(text)!.push(reply);
      }
    }
    type MediaCandidate = { start: number; end: number; ts: number; text: string };
    const candidatesByText = new Map<string, MediaCandidate[]>();
    const candidatesByRecord = mediaMirrors.size ? records.map((record, start) => {
      if (!record) return [];
      const parts: string[] = [];
      const candidates: MediaCandidate[] = [];
      let caption = "";
      for (let j = start; j < records.length; j++) {
        const next = records[j];
        if (!next) break;
        const { card } = next;
        if (card.presentation || typeof card.mirrorText !== "string" || !card.mirrorText) break;
        if (turnEnd === undefined && Math.abs(next.ts - record.ts) > MEDIA_MIRROR_WINDOW_MS) break;
        if (card.unnamedMedia) {
          const beforeName = card.mirrorText.slice(0, -"media".length).trimEnd();
          if (j === start) caption = beforeName;
          else if (beforeName) break;
        } else parts.push(card.mirrorText);
        const names = parts.join(", ") || "media";
        const text = textKey(caption ? `${caption}\n${names}` : names);
        if (!mediaMirrors.has(text)) continue;
        const candidate = { start, end: j + 1, ts: next.ts, text };
        candidates.push(candidate);
        if (!candidatesByText.has(text)) candidatesByText.set(text, []);
        candidatesByText.get(text)!.push(candidate);
      }
      return candidates.reverse();
    }) : [];
    const claimed = new Set<number>();
    const canRestore = ({ start, end }: MediaCandidate, mirror: TranscriptReply) => {
      for (let i = start; i < end; i++) {
        if (claimed.has(i)) return false;
        const { card, ts } = records[i]!;
        if (end > start + 1 && card.unnamedMedia && findMirror(mediaMirrors.get(textKey(card.mirrorText!)) ?? [], ts, mirror)) return false;
      }
      return true;
    };
    for (let matched = true; matched;) {
      matched = false;
      for (const candidates of candidatesByRecord) {
        for (const candidate of candidates) {
          const { start, end, ts, text } = candidate;
          if (claimed.has(start)) break;
          const mirror = findMirror(mediaMirrors.get(text)!, ts);
          if (!mirror || !canRestore(candidate, mirror)) continue;
          const distance = distanceFrom(mirror, ts);
          const closer = [...mirrorTexts(mirror)].some((key) => candidatesByText.get(key)?.some((other) => {
            if (other.start === start) return false;
            const delta = distanceFrom(mirror, other.ts);
            return (delta < distance || (delta === distance && other.start < start)) && canRestore(other, mirror);
          }));
          if (closer) continue;
          const restored = records.slice(start, end).flatMap((part) => restoreItems(part!.card, part!.chunks, mirror.seq));
          for (let i = start; i < end; i++) claimed.add(i);
          replaceMirror(mirror, restored);
          matched = true;
          break;
        }
      }
    }
    for (const [i, record] of records.entries()) {
      if (!record || claimed.has(i)) continue;
      const { card, chunks, ts } = record;
      if (turnEnd === undefined) {
        const seq = anchorOf(ts);
        if (seq !== undefined) extra.push({ seq, items: restoreItems(card, chunks, seq) });
        continue;
      }
      const text = typeof card.mirrorText === "string" ? card.mirrorText : chunks.map((chunk) => chunk.text).join("");
      const matching = !record.textOnly && (card.presentation || typeof card.mirrorText !== "string")
        ? findMirror(replies.filter((reply) => sameText(reply.text, text))) : undefined;
      const seq = matching?.seq ?? anchorOf(ts) ?? anchorOf(ts, prefix) ?? turnEnd;
      const restored = restoreItems(card, chunks, seq);
      if (matching) replaceMirror(matching, restored);
      else extra.push({ seq, items: restored });
    }
    return extra;
  };
  const restored: Restored[] = [];
  const mediaPrefix = mediaCards(built.sessionId);
  if ((built.deliveryMirrors.length || built.messageCalls.length) && listed.some((key) => key.startsWith(mediaPrefix))) {
    restored.push(...await restoreCards(mediaPrefix, built.deliveryMirrors));
  }
  for (const [turnEnd, turn] of built.turns) {
    if (turnKeys.some((key) => key.startsWith(turn))) restored.push(...await restoreCards(turn, built.replies.get(turn) ?? [], turnEnd));
  }
  const groups: HistoryItem[][] = [];
  for (const raw of built.items) {
    const said = raw.kind === "user" || raw.kind === "agent";
    const replyTo = said ? replyOf(raw.id) : undefined;
    const reactions = said ? reactionsOf(raw.id) : undefined;
    const item = replyTo || reactions ? { ...raw, ...(replyTo && { replyTo }), ...(reactions && { reactions }) } : raw;
    const last = groups.at(-1);
    if (last && last[0]!.seq === item.seq) last.push(item);
    else groups.push([item]);
  }
  for (const { seq, items } of restored.sort((a, b) => a.seq - b.seq || (a.items[0]?.ts ?? 0) - (b.items[0]?.ts ?? 0))) {
    const at = groups.findIndex((group) => group[0]!.seq >= seq);
    if (at < 0) groups.push([...items]);
    else if (groups[at]![0]!.seq === seq) groups[at]!.push(...items);
    else groups.splice(at, 0, [...items]);
  }
  const take = async (bare: HistoryItem[]) => {
    let group = bare;
    if (listed.length) {
      group = (await Promise.all(bare.map(async (item) => {
        const key = built.cards.get(item.id);
        const replacement = replace.get(item.id);
        if (replacement) return replacement;
        const presentation = key && has.has(key) ? (await read(() => storedCard(key)))?.presentation : undefined;
        return [presentation && item.kind === "agent" ? { ...item, presentation } : item];
      }))).flat();
    }
    const size = group.reduce((n, item) => n + Buffer.byteLength(JSON.stringify(item)), 0);
    const count = picked.reduce((n, g) => n + g.length, 0);
    if (picked.length && (count + group.length > PAGE_ITEMS || bytes + size > PAGE_BYTES)) return undefined;
    bytes += size;
    return group;
  };
  let lowestScannedSeq: number | undefined;
  if (after !== undefined) {
    for (const bare of groups) {
      if (bare[0]!.seq <= after) continue;
      const group = await take(bare);
      if (!group) { more = true; break; }
      picked.push(group);
    }
  } else if (generationSnapshot) {
    const bySequence = new Map(groups.map(group => [group[0]!.seq, group]));
    let scanned = 0;
    for (let i = built.rawSequences.length - 1; i >= 0; i--) {
      const seq = built.rawSequences[i]!;
      if (before !== undefined && seq >= before) continue;
      if (scanned === PAGE_ITEMS) { more = true; break; }
      const bare = bySequence.get(seq);
      if (bare) {
        const group = await take(bare);
        if (!group) { more = true; break; }
        picked.unshift(group);
      }
      lowestScannedSeq = seq;
      scanned++;
    }
  } else {
    for (let i = groups.length - 1; i >= 0; i--) {
      const bare = groups[i]!;
      if (before !== undefined && bare[0]!.seq >= before) continue;
      const group = await take(bare);
      if (!group) { more = true; break; }
      picked.unshift(group);
    }
  }
  const page = picked.flat().map((item) => {
    if (!storeDown || item.kind !== "agent" || !item.presentation) return item;
    const { presentation: _, ...plain } = item;
    return plain;
  });
  return { ...empty, items: page, more, rev, ...(lowestScannedSeq !== undefined && { lowestScannedSeq }) };
}

async function transcriptScope(agent: string, convId: string) {
  const sessionKey = prefix(agent) + convId;
  const sessionId = (await sessionEntry({ agentId: agent, sessionKey }))?.sessionId;
  return sessionId ? { agentId: agent, sessionKey, sessionId } : undefined;
}

async function itemsOf(cfg: OpenClawConfig, agent: string, convId: string, snapshot = false) {
  const scope = await transcriptScope(agent, convId);
  if (!scope) return undefined;
  const { sessionKey, sessionId } = scope;
  const rev = snapshot ? (await transcriptStats(scope)).maxSeq : await revOf(agent, sessionKey, sessionId);
  let built = cache.get(sessionKey);
  if (snapshot || !built || built.sessionId !== sessionId || built.rev !== rev) {
    const events = await transcriptEvents(scope);
    built = { sessionId, rev, ...buildItems(cfg, sessionId, events) };
    cache.delete(sessionKey);
    cache.set(sessionKey, built);
    for (const key of cache.keys()) if (cache.size > CACHE_MAX) cache.delete(key);
  }
  return built;
}

type Turns = { sent: Set<string>; replied: Map<string, number> };
const turnsCache = new Map<string, Turns & { sessionId: string; rev: number }>();

async function turnsOf(agent: string, convId: string): Promise<Turns | undefined> {
  const scope = await transcriptScope(agent, convId);
  if (!scope) return undefined;
  const { sessionKey, sessionId } = scope;
  const rev = await revOf(agent, sessionKey, sessionId);
  const kept = turnsCache.get(sessionKey);
  if (kept && kept.sessionId === sessionId && kept.rev === rev && rev > 0) return kept;
  const sent = new Set<string>();
  const replied = new Map<string, number>();
  let turn: string | undefined;
  for (const raw of await transcriptEvents(scope)) {
    const event = obj(raw);
    const message = obj(event?.message);
    if (event?.type !== "message" || !message) continue;
    if (message.role === "user") {
      turn = transportMessageId(message);
      if (turn && externalUser(message)) sent.add(turn);
    } else if (turn && message.role === "assistant" && textOf(message.content).trim()) {
      replied.set(turn, Math.max(replied.get(turn) ?? -Infinity, timeOf(event, message)));
    }
  }
  const built = { sessionId, rev, sent, replied };
  turnsCache.delete(sessionKey);
  turnsCache.set(sessionKey, built);
  for (const key of turnsCache.keys()) if (turnsCache.size > CACHE_MAX) turnsCache.delete(key);
  return built;
}

export async function findUserMessage(
  _cfg: OpenClawConfig,
  agent: string,
  convId: string,
  messageId: string,
): Promise<"found" | "missing" | "unreadable"> {
  try {
    return (await turnsOf(agent, convId))?.sent.has(messageId) ? "found" : "missing";
  } catch {
    return "unreadable";
  }
}

export async function turnStatus(agent: string, convId: string, messageId: string, since: number): Promise<"gone" | "replied" | "open"> {
  const turns = await turnsOf(agent, convId);
  if (!turns) return "gone";
  return (turns.replied.get(messageId) ?? -Infinity) >= since ? "replied" : "open";
}

export async function itemText(cfg: OpenClawConfig, agent: string, convId: string, id: string): Promise<string | undefined> {
  try {
    const item = (await itemsOf(cfg, agent, convId))?.items.find((item) => item.id === id);
    return item && "text" in item ? item.text : undefined;
  } catch {
    return undefined;
  }
}

const chunkId = (sessionId: string, eventId: string, k: number) =>
  k === 0 && isId(eventId) ? eventId : derivedId(sessionId, eventId, `${k}`);

export async function liveReplyIds(
  agent: string,
  sessionKey: string,
  messageId: string,
  used: Set<string>,
  text?: string,
): Promise<{ id: (chunk: number) => string; ts: number; sessionId: string; eventId: string } | undefined> {
  try {
    const sessionId = (await sessionEntry({ agentId: agent, sessionKey }))?.sessionId;
    if (!sessionId) return undefined;
    const events = await transcriptEvents({ agentId: agent, sessionId, sessionKey });
    let inTurn = false;
    for (const raw of events) {
      const event = obj(raw);
      const message = obj(event?.message);
      if (event?.type !== "message" || !message || typeof event.id !== "string") continue;
      if (message.role === "user") inTurn = obj(obj(message.__openclaw)?.transport)?.messageId === messageId;
      else if (
        inTurn && message.role === "assistant" && textOf(message.content).trim() && !used.has(event.id) &&
        (text === undefined || sameText(textOf(message.content), text))
      ) {
        used.add(event.id);
        const eventId = event.id;
        return { id: (k) => chunkId(sessionId, eventId, k), ts: timeOf(event, message) || Date.now(), sessionId, eventId };
      }
    }
  } catch {
  }
  return undefined;
}

export async function liveSessionId(agent: string, sessionKey: string): Promise<string | undefined> {
  try {
    return (await sessionEntry({ agentId: agent, sessionKey }))?.sessionId || undefined;
  } catch {
    return undefined;
  }
}

type Fields = Record<string, unknown>;
const obj = (v: unknown): Fields | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : undefined);

function derivedId(...parts: string[]): string {
  const h = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (obj(part)?.type === "text" && typeof obj(part)?.text === "string" ? (obj(part)!.text as string) : "")).filter(Boolean).join("\n\n")
      : "";

const FILE_BLOCK = /\n*<file name="[^"]*"[^>]*>[\s\S]*?<\/file>/g;
const MEDIA_LINE = /^[ \t]*MEDIA:[ \t]*`?([^\n`]+)`?[ \t]*$/gm;
const ATTACHMENT_FAILURE_LINE = /^[ \t]*\(Couldn't attach [^\r\n]*\)[ \t]*\r?$/gm;

function userFiles(message: Fields): Attachment[] {
  const media = obj(message.__openclaw)?.media;
  if (!Array.isArray(media)) return [];
  return media.flatMap((m) => {
    const url = obj(m)?.url;
    const found = typeof url === "string" ? attachmentAt(url) : undefined;
    return found ? [found] : [];
  });
}

const withoutMedia = (text: string): string => text.replace(MEDIA_LINE, "").replace(/\n{3,}/g, "\n\n").trim();
const textKey = (text: string): string => withoutMedia(text).replace(/\s+/g, "");

export function sameText(transcript: string, reply: string): boolean {
  const said = textKey(transcript);
  return !!said && said === textKey(reply);
}

function chunksOf(reply: unknown): ReplyChunks | undefined {
  if (!Array.isArray(reply) || !reply.length) return undefined;
  const ok = reply.every((chunk) => isId(obj(chunk)?.messageId) && typeof obj(chunk)?.text === "string" && Number.isSafeInteger(obj(chunk)?.ts));
  return ok ? (reply as ReplyChunks) : undefined;
}

const cut = (text: string) => (text.length > ITEM_CHARS ? `${text.slice(0, ITEM_CHARS)}…` : text);

async function lastMessageTime(agent: string, sessionKey: string, sessionId: string): Promise<number | undefined> {
  try {
    const events = await transcriptEvents({ agentId: agent, sessionId, sessionKey });
    for (let i = events.length - 1; i >= 0; i--) {
      const event = obj(events[i]);
      const message = obj(event?.message);
      if (event?.type !== "message" || !message || (message.role !== "user" && message.role !== "assistant")) continue;
      if (!textOf(message.content).trim()) continue;
      const at = timeOf(event, message);
      if (at > 0) return at;
    }
  } catch {
  }
  return undefined;
}

function timeOf(event: Fields, message?: Fields): number {
  if (Number.isSafeInteger(message?.timestamp)) return message!.timestamp as number;
  const parsed = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function externalUser(message: Fields): boolean {
  const provenance = obj(message.provenance)?.kind;
  return typeof provenance !== "string" || provenance === "external_user";
}

function transportMessageId(message: Fields): string | undefined {
  const sent = obj(obj(message.__openclaw)?.transport)?.messageId;
  return isId(sent) ? sent : undefined;
}

function buildItems(cfg: OpenClawConfig, sessionId: string, events: unknown[]): Built {
  const limit = resolveTextChunkLimit(cfg, CHANNEL_ID, undefined, { fallbackLimit: DEFAULT_CHUNK_LIMIT });
  const items: HistoryItem[] = [];
  const cards = new Map<string, string>();
  let tools: Extract<HistoryItem, { kind: "tools" }> | undefined;
  let lastUser: string | undefined;
  const pending = new Map<string, { status: ToolStatus }>();
  const turnEnds = new Map<string, number>();
  const replies = new Map<string, TranscriptReply[]>();
  const deliveryMirrors: TranscriptReply[] = [];
  const messageCalls: MessageCall[] = [];
  const openMessageCalls = new Map<string, MessageCall>();
  let turn: { user: string; from: number } | undefined;
  const endTurn = () => {
    if (!turn || items.length <= turn.from) return;
    turnEnds.set(turn.user, items.at(-1)!.seq);
  };
  const closeRun = () => {
    for (const call of pending.values()) if (call.status === "running") call.status = "failed";
    pending.clear();
    tools = undefined;
    endTurn();
    turn = undefined;
  };
  const rawSequences: number[] = [];
  events.forEach((raw, index) => {
    const event = obj(raw);
    const seq = Number.isSafeInteger(event?.seq) ? (event!.seq as number) : index;
    rawSequences.push(seq);
    if (!event) return;
    const eventId = typeof event.id === "string" ? event.id : `${seq}`;
    if (event.type === "reset") {
      closeRun();
      lastUser = undefined;
      items.push({ kind: "reset", id: derivedId(sessionId, eventId), seq, ts: timeOf(event) });
      return;
    }
    const message = obj(event.message);
    if (event.type !== "message" || !message) return;
    const ts = timeOf(event, message);
    if (message.role === "user") {
      closeRun();
      if (!externalUser(message)) {
        lastUser = undefined;
        return;
      }
      const files = userFiles(message);
      const media = obj(message.__openclaw)?.media;
      const withMedia = Array.isArray(media) && media.length > 0;
      const text = withMedia ? textOf(message.content).replace(FILE_BLOCK, "").trim() : textOf(message.content);
      const id = transportMessageId(message) ?? (isId(eventId) ? eventId : derivedId(sessionId, eventId));
      lastUser = id;
      turn = { user: id, from: items.length };
      replies.set(turnCards(sessionId, id), []);
      if (text.trim() || files.length) {
        items.push({ kind: "user", id, seq, ts, text: cut(text), ...(files.length ? { attachments: files } : {}) });
      }
    } else if (message.role === "assistant") {
      const content = Array.isArray(message.content) ? message.content : [];
      for (const part of content.map(obj)) {
        if (part?.type !== "toolCall" || typeof part.id !== "string" || typeof part.name !== "string") continue;
        if (!tools) {
          tools = { kind: "tools", id: lastUser ?? derivedId(sessionId, eventId, "tools"), seq, ts, tools: [] };
          items.push(tools);
        }
        const call: HistoryTool = { callId: part.id.slice(0, 128), name: part.name.slice(0, 128), status: "running" };
        tools.tools.push(call);
        pending.set(part.id, call);
        if (part.name === MESSAGE_TOOL) {
          const sent: MessageCall = { seq, ts, ...(turn && { turn: turnCards(sessionId, turn.user) }) };
          messageCalls.push(sent);
          openMessageCalls.set(part.id, sent);
        }
      }
      const text = rewriteLoginHeading(redactLoginCompletion(withoutMedia(textOf(message.content).trim())));
      const files = attachmentsOf(chunkId(sessionId, eventId, 0));
      if (!text && !files.length) return;
      const chunks = chunkMarkdownText(text, limit).filter((chunk) => chunk.trim());
      if (!chunks.length) chunks.push("");
      chunks.forEach((chunk, k) => {
        const id = chunkId(sessionId, eventId, k);
        const last = k === chunks.length - 1 && files.length;
        items.push({ kind: "agent", id, seq, ts, text: cut(chunk), ...(last ? { attachments: files } : {}) });
      });
      const lastId = chunkId(sessionId, eventId, chunks.length - 1);
      cards.set(lastId, cardKey(sessionId, eventId));
      const deliveryMirror = message.model === "delivery-mirror" || message.model === "automation-result";
      if (turn || deliveryMirror) {
        const reply = { eventId, seq, ts, chunks: chunks.length, text, key: cardKey(sessionId, eventId), deliveryMirror };
        if (turn) replies.get(turnCards(sessionId, turn.user))?.push(reply);
        if (deliveryMirror) deliveryMirrors.push(reply);
      }
    } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const call = pending.get(message.toolCallId);
      if (call) call.status = message.isError === true ? "failed" : "done";
      const sent = openMessageCalls.get(message.toolCallId);
      if (sent) {
        openMessageCalls.delete(message.toolCallId);
        sent.resultSeq = seq;
        sent.resultTs = ts;
      }
    }
  });
  endTurn();
  const turns = new Map([...turnEnds].map(([user, seq]) => [seq, turnCards(sessionId, user)]));
  return { rawSequences, items, cards, turns, replies, deliveryMirrors, messageCalls };
}
