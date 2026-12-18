import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { acquireFileLock } from "openclaw/plugin-sdk/file-lock";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { deletedNow, fencedNow } from "./deleted.js";
import { answering, type ConvPatch, type Event, type Message } from "./envelope.js";
import { GenerationJournal, type PatchIntent } from "./generation.js";
import { historyPage, materializedConversation, materializedConversations } from "./history.js";
import { mutateSession, publishCommitted, writeGeneratedTitle } from "./sessions.js";
import { forgetCards } from "./presentations.js";
import { invalidateTurns } from "./turns.js";

const pendingDelete = (convId: string) => fencedNow(convId) && !deletedNow(convId);

const hosts = new Map<string, GenerationHost>();
export const generationHost = (agent: string) => hosts.get(agent);

export class GenerationHost {
  private tail: Promise<void> = Promise.resolve();
  private stopping = false;
  private readonly agent: string;
  readonly journal: GenerationJournal;
  private readonly unlock: () => Promise<void>;
  private constructor(agent: string, journal: GenerationJournal, unlock: () => Promise<void>) {
    this.agent = agent;
    this.journal = journal;
    this.unlock = unlock;
  }

  static async open(agent: string) {
    const dir = path.join(resolveStateDir(), "yorozu", "generations", createHash("sha256").update(agent).digest("hex"));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = await acquireFileLock(path.join(dir, "writer"), { stale: 30000,
      retries: { retries: 0, factor: 1, minTimeout: 10, maxTimeout: 10 }, staleRecovery: "remove-if-definitely-stale" });
    let journal: GenerationJournal | undefined;
    try {
      journal = new GenerationJournal(dir, await materializedConversations(agent), pendingDelete);
      const host = new GenerationHost(agent, journal, () => lock.release());
      await host.cleanCards();
      if (journal.pending) {
        const error = await host.apply(journal.pending);
        if (error) throw new Error(error.data.message);
      }
      hosts.set(agent, host);
      return host;
    } catch (error) {
      journal?.close();
      await lock.release();
      throw error;
    }
  }

  serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new Error("conversation host stopping"));
    const result = this.tail.then(task);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async refresh(convId: string) {
    const previous = this.journal.state(convId);
    if (pendingDelete(convId)) return previous;
    const item = deletedNow(convId) ? undefined
      : await materializedConversation(this.agent, convId, undefined, this.journal.observed(convId));
    if (pendingDelete(convId)) return previous;
    const row = this.journal.observe(convId, deletedNow(convId) ? undefined : item);
    await this.cleanCards();
    if (row && row !== previous) {
      if (row.generation !== previous?.generation) invalidateTurns(convId, row.state === "live" ? row.generation : undefined);
      publishCommitted(this.agent, row);
    }
    return row;
  }

  private async cleanCards() {
    for (const cleanup of this.journal.cleanups.values()) {
      await forgetCards(cleanup.convId, cleanup.sessionId);
      this.journal.cleaned(cleanup);
    }
  }

  bind(message: Message) {
    return this.serial(async () => {
      const row = await this.refresh(message.convId);
      const generation = row?.state === "live" ? row.generation : (row?.generation ?? 0) + 1;
      if (message.generation !== undefined && message.generation !== generation) return false;
      if (!this.journal.bind({ convId: message.convId, messageId: message.messageId, generation, turnId: message.turnId })) return false;
      message.generation = generation;
      return true;
    });
  }

  current(message: Pick<Message, "convId" | "generation">) {
    if (this.stopping || fencedNow(message.convId)) return false;
    const row = this.journal.state(message.convId);
    const generation = row?.state === "live" ? row.generation : (row?.generation ?? 0) + 1;
    return message.generation === generation;
  }

  effect(message: Message, work: () => Promise<void>) {
    return this.serial(async () => {
      await this.refresh(message.convId);
      if (this.current(message)) await work();
    });
  }

  emit(message: Message, events: Event[], final: boolean, send: (events: Event[]) => void) {
    return this.serial(async () => {
      const row = await this.refresh(message.convId);
      if (!this.current(message)) return false;
      const { generation, turnId } = message;
      const seen = new Set<string>();
      events = events.filter(event => {
        if (event.kind !== "reply") return true;
        const id = event.data.messageId;
        if (seen.has(id) || this.journal.emitted(message.convId, id)) return false;
        seen.add(id);
        return true;
      });
      if (!events.length) return true;
      const replies = events.filter(event => event.kind === "reply");
      let transcriptRev = row?.transcriptRev;
      if (row?.state === "live" && replies.length) {
        const evidence = replies.map((reply, i) => ({
          id: reply.data.messageId, turnId, ...(turnId && final && i === replies.length - 1 && { finalAnswer: true as const }),
        }));
        transcriptRev = this.journal.stamp(message.convId, row.generation, evidence)?.transcriptRev;
      }
      send(events.map(event => {
        const stamp = { generation, ...(turnId && { turnId }) };
        if (event.kind === "reply") return { ...event, data: { ...event.data, ...stamp, transcriptRev,
          ...(turnId && final && event === replies.at(-1) && { finalAnswer: true }) } };
        return { ...event, data: { ...event.data, ...stamp } } as Event;
      }));
      return true;
    });
  }

  private async apply(intent: PatchIntent) {
    const { patch, sessionId } = intent;
    const current = await materializedConversation(this.agent, patch.convId);
    if (!current || current.sessionId === sessionId) {
      const result = intent.autoTitle !== undefined && sessionId
        ? await writeGeneratedTitle(this.agent, patch.convId, sessionId, intent.autoTitle)
        : await mutateSession(this.agent, patch, sessionId ?? null);
      if (result?.kind === "error") {
        if (result.data.code === "bad_request") this.journal.finish();
        return result;
      }
    }
    await this.refresh(patch.convId);
    this.journal.finish();
    return undefined;
  }

  title(convId: string, sessionId: string, generation: number | undefined, autoTitle: string) {
    return this.serial(async () => {
      const row = await this.refresh(convId);
      if (!row || row.state !== "live" || row.generation !== generation || this.journal.observed(convId)?.sessionId !== sessionId) return;
      const intent = { patch: { convId }, sessionId, autoTitle };
      this.journal.begin(intent);
      await this.apply(intent);
    });
  }

  patch(patch: ConvPatch) {
    return this.serial(async () => {
      if (this.journal.pending) {
        const pending = this.journal.pending;
        const error = await this.apply(pending);
        if (error || JSON.stringify(pending.patch) === JSON.stringify(patch)) return error;
      }
      const current = await materializedConversation(this.agent, patch.convId);
      if (!deletedNow(patch.convId) && !(pendingDelete(patch.convId) && this.journal.state(patch.convId))) {
        this.journal.observe(patch.convId, current);
      }
      const intent = { patch, sessionId: current?.sessionId };
      this.journal.begin(intent);
      return this.apply(intent);
    });
  }

  read(cfg: OpenClawConfig, event: Extract<Event, { kind: "history" | "conv_list" }>): Promise<Event> {
    return this.serial(async (): Promise<Event> => {
      if (event.kind === "conv_list") {
        if (event.data.journalThrough === undefined) {
          this.journal.reconcile(await materializedConversations(this.agent), pendingDelete);
          await this.cleanCards();
        }
        const data = this.journal.page(event.data.journalAfter ?? 0, event.data.journalThrough);
        return { kind: event.kind, data };
      }
      const { convId } = event.data;
      for (let attempt = 0; attempt < 3; attempt++) {
        const row = await this.refresh(convId);
        const page = await historyPage(cfg, this.agent, event.data, undefined, true);
        if (row !== await this.refresh(convId)) continue;
        if (row) {
          const { generation, state, metadataRev, transcriptRev } = row;
          Object.assign(page, { generation, state, metadataRev, transcriptRev });
          page.items = page.items.map(item => {
            const proof = this.journal.rowEvidence(convId, item.id);
            return proof?.turnId ? { ...item, turnId: proof.turnId, ...(proof.finalAnswer && { finalAnswer: true }) } : item;
          });
        }
        return { kind: "history", data: page };
      }
      throw new Error("conversation changed during history read");
    }).catch((error: unknown): Event => ({ kind: "error", data: {
      code: error instanceof RangeError ? "bad_request" : "internal", message: String(error).slice(0, 500),
      ...(event.kind === "history" && { convId: event.data.convId }), ...answering(event),
    } }));
  }

  async close() {
    if (this.stopping) return;
    this.stopping = true;
    await this.tail;
    try {
      const rows = await materializedConversations(this.agent);
      this.journal.reconcile(rows, pendingDelete);
      await this.cleanCards();
      this.journal.close(rows);
    } finally {
      this.journal.close();
      hosts.delete(this.agent);
      await this.unlock();
    }
  }
}
