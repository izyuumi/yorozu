import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { generateConversationLabel } from "openclaw/plugin-sdk/reply-runtime";
import { deleteSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { deletedNow, exclusive, fencedNow, finishDeletesWith, gone, life, markDeleting, settle } from "./deleted.js";
import { isId, type ConvPatch, type ConvUpdate, type Event, type JournalRow } from "./envelope.js";
import { forgetCards } from "./presentations.js";
import { generationHost } from "./generation-host.js";
import { forgetCursor } from "./reads.js";
import { broadcast } from "./relay.js";
import { yorozuRuntime } from "./runtime.js";
import { patchEntry, sessionEntries, sessionEntry, transcriptEvents, type SessionEntry } from "./session-store.js";

const bases = new Map<string, string>();
export function setThreadBase(agent: string, baseSessionKey: string): void {
  bases.set(agent, baseSessionKey);
}
export const prefix = (agent: string) => `${bases.get(agent) ?? `agent:${agent}:yorozu:direct:owner`}:thread:`;
export const TITLE_MAX = 60;
const TITLE_SOURCE_MAX = 1000;
const TITLE_TIMEOUT_MS = 20_000;
const TITLE_PROMPT =
  "Generate a concise session title (3-6 words, max 60 characters) from the supplied source message. Use the same language as the message, in sentence case: capitalize only the first word and words that language always capitalizes. No emoji. Return only the title.";

type Entry = SessionEntry;

export const titleOf = (entry: Pick<Entry, "label" | "displayName">): string | undefined =>
  entry.label?.trim() || entry.displayName?.trim() || undefined;

export const channelAgent = (): string | undefined => watchedAgent;

const stateOf = (convId: string, entry: Entry | undefined): ConvUpdate => {
  if (!entry) return { convId, deleted: true };
  const title = titleOf(entry);
  return {
    convId,
    ...(title ? { title } : {}),
    ...(entry.archivedAt !== undefined ? { archived: true } : {}),
    ...(entry.pinnedAt !== undefined ? { pinnedAt: entry.pinnedAt } : {}),
  };
};

const sent = new Map<string, { legacy: string; versioned: string }>();
const SENT_MAX = 4000;
const known = new Set<string>();

export async function announce(agent: string, convId: string): Promise<void> {
  const host = generationHost(agent);
  if (host) return host.serial(async () => {
    const row = await host.refresh(convId);
    if (!row) return publish(agent, { convId, deleted: true });
    publishCommitted(agent, row);
  });
  publish(agent, stateOf(convId, await sessionEntry({ agentId: agent, sessionKey: prefix(agent) + convId })));
}

export function publishCommitted(agent: string, row: JournalRow) {
  const { seq: _, updatedAt: _at, rev: _rev, ...update } = row;
  publish(agent, { ...update, ...(row.state === "erased" && { deleted: true }) });
}

function publish(agent: string, update: ConvUpdate) {
  const convId = prefix(agent) + update.convId;
  if (fencedNow(update.convId) && !(deletedNow(update.convId) && update.deleted)) return;
  const versioned = JSON.stringify(update);
  const previous = sent.get(convId);
  if (previous?.versioned === versioned) return;
  const { generation: _, state: _state, transcriptRev: _tr, metadataRev: _mr, ...plain } = update;
  const legacy = JSON.stringify(plain);
  sent.delete(convId);
  sent.set(convId, { legacy, versioned });
  for (const old of sent.keys()) if (sent.size > SENT_MAX) sent.delete(old);
  broadcast([{ kind: "conv_update", data: update }], previous?.legacy === legacy);
}

async function announceGone(agent: string, convId: string): Promise<void> {
  sent.delete(prefix(agent) + convId);
  if (generationHost(agent)) await announce(agent, convId);
  else publish(agent, { convId, deleted: true });
}

let watchedAgent: string | undefined;

export async function conversationTitle(convId: string): Promise<string | undefined> {
  if (!watchedAgent) return undefined;
  try {
    const entry = await sessionEntry({ agentId: watchedAgent, sessionKey: prefix(watchedAgent) + convId });
    return entry ? titleOf(entry) : undefined;
  } catch {
    return undefined;
  }
}

export function watchSessions(agent: string, signal: AbortSignal, log?: ChannelGatewayContext["log"]): Promise<void> {
  watchedAgent = agent;
  const start = prefix(agent);
  const warn = (error: unknown) => log?.warn(`yorozu: session change not sent: ${String(error)}`);
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = yorozuRuntime.getRuntime().gateway.subscribeSessionChanges(({ agentId, sessionKey }) => {
      if (agentId !== agent || !sessionKey.startsWith(start)) return;
      const convId = sessionKey.slice(start.length);
      if (!isId(convId)) return;
      void exclusive(convId, async () => {
        if (!signal.aborted) await observe(agent, convId);
      }).catch(warn);
    });
  } catch (error) {
    log?.warn(`yorozu: session changes unavailable: ${String(error)}`);
  }
  signal.addEventListener("abort", () => {
    unsubscribe?.();
    if (watchedAgent === agent) watchedAgent = undefined;
  }, { once: true });
  return sessionEntries(agent).then(async (rows) => {
    for (const { sessionKey } of rows) {
      const convId = sessionKey.startsWith(start) ? sessionKey.slice(start.length) : "";
      if (!isId(convId)) continue;
      if (fencedNow(convId)) await exclusive(convId, () => retireNow(agent, convId)).catch(warn);
      else known.add(sessionKey);
    }
  }, warn);
}

async function observe(agent: string, convId: string): Promise<void> {
  const entry = await sessionEntry({ agentId: agent, sessionKey: prefix(agent) + convId });
  if ((await life(convId)) !== "live") {
    await retireNow(agent, convId);
    return;
  }
  if (entry) {
    known.add(prefix(agent) + convId);
    return generationHost(agent) ? announce(agent, convId) : publish(agent, stateOf(convId, entry));
  }
  if (!known.delete(prefix(agent) + convId) && !generationHost(agent)?.journal.state(convId)) return announce(agent, convId);
  await markDeleting(agent, convId);
  await settle(convId);
}

async function purge(agent: string, convId: string): Promise<boolean> {
  const sessionKey = prefix(agent) + convId;
  const entry = await sessionEntry({ agentId: agent, sessionKey });
  const patch = { convId, deleted: true as const };
  const host = generationHost(agent);
  const error = host ? await host.patch(patch) : await mutateSession(agent, patch);
  if (error) throw new Error(error.data.message);
  if (await sessionEntry({ agentId: agent, sessionKey })) throw new Error("session changed during deletion");
  known.delete(sessionKey);
  return !!entry;
}

finishDeletesWith({ purge, gone: announceGone });

async function retireNow(agent: string, convId: string): Promise<boolean> {
  const state = await settle(convId);
  if (state === "live") return false;
  if (state === "deleted" && (await sessionEntry({ agentId: agent, sessionKey: prefix(agent) + convId }))) {
    await purge(agent, convId);
    await announceGone(agent, convId);
  }
  return true;
}

export async function retireIfDeleted(agent: string, convId: string, log?: ChannelGatewayContext["log"]): Promise<boolean> {
  if (!fencedNow(convId)) return false;
  try {
    return await exclusive(convId, () => retireNow(agent, convId));
  } catch (error) {
    log?.warn(`yorozu: deleted conversation not retired: ${String(error)}`);
    return true;
  }
}

const failed = (convId: string, message: string): Event => ({ kind: "error", data: { code: "internal", message: message.slice(0, 500), convId } });

export async function applyPatch(agent: string, patch: ConvPatch, log?: ChannelGatewayContext["log"]): Promise<Event | undefined> {
  try {
    return await exclusive(patch.convId, () => patchNow(agent, patch));
  } catch (error) {
    log?.warn(`yorozu: conv_patch failed: ${String(error)}`);
    return failed(patch.convId, String(error));
  }
}

async function patchNow(agent: string, patch: ConvPatch): Promise<Event | undefined> {
  const { convId } = patch;
  if (patch.deleted) {
    await markDeleting(agent, convId);
    if ((await life(convId)) === "deleted") {
      await purge(agent, convId);
      await announceGone(agent, convId);
      return undefined;
    }
    return (await settle(convId)) === "deleted" ? undefined : failed(convId, "the conversation could not be deleted yet; try again");
  }
  const state = await settle(convId);
  if (state === "deleted") return gone(convId);
  if (state === "pending") return failed(convId, "the conversation is being deleted; try again");
  const host = generationHost(agent);
  const error = host ? await host.patch(patch) : await mutateSession(agent, patch);
  if (error) return error;
  await announce(agent, convId);
  return undefined;
}

export async function mutateSession(agent: string, patch: ConvPatch, expectedSessionId?: string | null): Promise<Extract<Event, {kind: "error"}> | undefined> {
  const { convId } = patch;
  const sessionKey = prefix(agent) + convId;
  const entry = await sessionEntry({ agentId: agent, sessionKey });
  if (!entry) {
    if (patch.deleted) {
      await forgetCards(convId, fencedNow(convId) ? undefined : expectedSessionId ?? undefined);
      await forgetCursor(convId);
    }
    sent.delete(sessionKey);
    return undefined;
  }
  if (expectedSessionId !== undefined && entry.sessionId !== expectedSessionId) return undefined;
  if (patch.deleted) {
    if (entry.archivedAt === undefined) await archive(agent, sessionKey, true, entry.sessionId);
    await forgetCards(convId, expectedSessionId ?? undefined);
    const removed = await deleteSessionEntry({ agentId: agent, sessionKey, archiveTranscript: true, expectedSessionId: entry.sessionId });
    if (removed !== false || !await sessionEntry({ agentId: agent, sessionKey })) await forgetCursor(convId);
  } else {
    if (patch.title !== undefined) {
      const label = clip(patch.title.trim());
      await patchEntry({ agentId: agent, sessionKey, change: current => current.sessionId === entry.sessionId ? { label: label || undefined } : null });
    }
    if (patch.archived !== undefined) await archive(agent, sessionKey, patch.archived, entry.sessionId);
    if (patch.pinned !== undefined) {
      if (patch.pinned && (await sessionEntry({ agentId: agent, sessionKey }))?.archivedAt !== undefined) {
        return { kind: "error", data: { code: "bad_request", message: "cannot pin an archived conversation", convId } };
      }
      await pin(agent, sessionKey, patch.pinned, entry.sessionId);
    }
  }
  return undefined;
}

async function archive(agent: string, sessionKey: string, archived: boolean, sessionId: string): Promise<void> {
  await patchEntry({
    agentId: agent,
    sessionKey,
    change: (entry) =>
      entry.sessionId !== sessionId ? null : archived
        ? entry.archivedAt === undefined ? { archivedAt: Date.now(), archiveReason: "manual", pinnedAt: undefined } : null
        : entry.archivedAt === undefined ? null : { archivedAt: undefined, archiveReason: undefined, archivedBy: undefined },
  });
}

async function pin(agent: string, sessionKey: string, pinned: boolean, sessionId: string): Promise<void> {
  await patchEntry({
    agentId: agent,
    sessionKey,
    change: (entry) =>
      entry.sessionId !== sessionId ? null : pinned
        ? entry.pinnedAt === undefined ? { pinnedAt: Date.now() } : null
        : entry.pinnedAt === undefined ? null : { pinnedAt: undefined },
  });
}

const titling = new Set<string>();

export async function maybeTitle(cfg: OpenClawConfig, agent: string, convId: string, log?: ChannelGatewayContext["log"]): Promise<void> {
  const sessionKey = prefix(agent) + convId;
  const host = generationHost(agent);
  if (fencedNow(convId) || titling.has(sessionKey)) return;
  titling.add(sessionKey);
  try {
    const entry = await sessionEntry({ agentId: agent, sessionKey });
    if (!entry?.sessionId || titleOf(entry)) return;
    const generation = host && (await host.serial(() => host.refresh(convId)))?.generation;
    const source = await firstUserText(agent, sessionKey, entry.sessionId);
    if (!source) return;
    const raw = await generateConversationLabel({
      userMessage: source,
      prompt: TITLE_PROMPT,
      cfg,
      agentId: agent,
      maxLength: TITLE_MAX * 2,
      timeoutMs: TITLE_TIMEOUT_MS,
    });
    const title = raw ? normalizeTitle(raw) : null;
    if (!title) return;
    if (host) await host.title(convId, entry.sessionId, generation, title);
    else await writeGeneratedTitle(agent, convId, entry.sessionId, title);
    await announce(agent, convId);
  } catch (error) {
    log?.warn(`yorozu: title failed: ${String(error)}`);
  } finally {
    titling.delete(sessionKey);
  }
}

export function writeGeneratedTitle(agent: string, convId: string, sessionId: string, title: string) {
  return patchEntry({ agentId: agent, sessionKey: prefix(agent) + convId,
    change: entry => !fencedNow(convId) && entry.sessionId === sessionId && !titleOf(entry) ? { displayName: title } : null });
}

const clip = (text: string) => [...text].slice(0, TITLE_MAX).join("");

type Fields = Record<string, unknown>;
const obj = (v: unknown): Fields | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : undefined);
const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (obj(part)?.type === "text" && typeof obj(part)?.text === "string" ? (obj(part)!.text as string) : "")).join("\n")
      : "";

async function firstUserText(agent: string, sessionKey: string, sessionId: string): Promise<string | undefined> {
  for (const raw of await transcriptEvents({ agentId: agent, sessionId, sessionKey })) {
    const message = obj(obj(raw)?.message);
    if (obj(raw)?.type !== "message" || message?.role !== "user") continue;
    const text = textOf(message.content).trim();
    if (text && !text.startsWith("/")) return text.slice(0, TITLE_SOURCE_MAX);
  }
  return undefined;
}

function normalizeTitle(raw: string): string | null {
  const line = raw.replace(/\r/g, "").split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("```"));
  const title = line?.replace(/^\s*(?:title\s*:\s*)?/i, "").replace(/^["'`]+|["'`]+$/g, "").replace(/\s+/g, " ").trim();
  return title ? clip(title) : null;
}
