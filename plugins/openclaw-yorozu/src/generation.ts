import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isId, type ConvPatch, type ConvSummary, type JournalRow } from "./envelope.js";

export type Materialized = { summary: ConvSummary; sessionId: string; sizeBytes: number };
type Evidence = { id: string; turnId?: string; finalAnswer?: true };
type Binding = { convId: string; generation: number; messageId: string; turnId?: string };
type Cleanup = { convId: string; sessionId: string };
type LocalRecord = { binding: Binding } | { cleaned: Cleanup };
type Record = { row: JournalRow; sessionId?: string; sizeBytes?: number; evidence?: Evidence[] };
export type PatchIntent = { patch: ConvPatch; sessionId?: string; autoTitle?: string };
type Fingerprint = { seq: number; bytes: number; conversations: [string, number, number][] };
type Sidecar = { clean: boolean; epoch: string; fingerprint?: Fingerprint };

function optionalFile(file: string): Buffer | undefined {
  try { return readFileSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function replace(file: string, data: unknown) {
  const tmp = file + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  const dir = openSync(path.dirname(file), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validBinding = (binding: Binding) => isId(binding?.convId) && isId(binding.messageId) &&
  counter(binding.generation) && (binding.turnId === undefined || typeof binding.turnId === "string");
const next = (n: number) => {
  if (!counter(n + 1)) throw new Error("conversation counter exhausted");
  return n + 1;
};

export class GenerationJournal {
  private readonly records: Record[] = [];
  private readonly current = new Map<string, Record>();
  private readonly firstGeneration = new Map<string, number>();
  private readonly evidence = new Map<string, Map<string, Evidence>>();
  private readonly bindings = new Map<string, Binding>();
  readonly cleanups = new Map<string, Cleanup>();
  private readonly pendingFile: string;
  pending?: PatchIntent;
  private initializing = true;
  private readonly epoch = randomUUID();
  private readonly sidecar: string;
  private readonly fd: number;
  private closed = false;
  private failed = false;

  constructor(dir: string, materialized: Materialized[]) {
    this.pendingFile = path.join(dir, "pending.json");
    this.sidecar = path.join(dir, "writer.json");
    const file = path.join(dir, "journal.jsonl");
    const bytes = optionalFile(file) ?? Buffer.alloc(0);
    const end = bytes.lastIndexOf(10) + 1;
    for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) {
      if (!line) continue;
      const record: Record | LocalRecord = JSON.parse(line);
      if ("cleaned" in record) {
        this.cleanups.delete(JSON.stringify(record.cleaned));
        continue;
      }
      if ("binding" in record) {
        if (!validBinding(record.binding)) throw new Error("invalid conversation turn binding");
        this.bindings.set(record.binding.messageId, record.binding);
        continue;
      }
      const row = record.row;
      if (!row || row.seq !== this.records.length + 1 || !isId(row.convId) ||
          !counter(row.generation) || !counter(row.metadataRev) || !counter(row.transcriptRev) ||
          !(row.state === "live" || row.state === "erased")) throw new Error("invalid conversation journal");
      this.remember(record);
    }
    let matches = false;
    const fingerprint = this.fingerprint(bytes.length, materialized);
    try {
      const previous = JSON.parse(readFileSync(this.sidecar, "utf8")) as Sidecar;
      matches = end === bytes.length && previous.clean === true && isId(previous.epoch) &&
        JSON.stringify(previous.fingerprint) === JSON.stringify(fingerprint);
    } catch {
      matches = false;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    replace(this.sidecar, { clean: false, epoch: this.epoch });
    this.fd = openSync(file, "a", 0o600);
    try {
      if (end < bytes.length) ftruncateSync(this.fd, end);
      if (!matches) {
        const entries = new Map(materialized.map(item => [item.summary.convId, item]));
        for (const record of this.current.values()) {
          const item = entries.get(record.row.convId);
          const sameSession = item && record.sessionId === item.sessionId;
          const { convId, state, metadataRev, transcriptRev, seq } = record.row;
          const snapshot = sameSession ? { ...item.summary, convId, state, metadataRev, transcriptRev, seq } : record.row;
          this.append({ sessionId: record.sessionId, sizeBytes: sameSession ? item.sizeBytes : record.sizeBytes,
            row: { ...snapshot, generation: next(record.row.generation) } });
        }
      }
      this.reconcile(materialized);
      fsyncSync(this.fd);
      this.initializing = false;
      const pending = optionalFile(this.pendingFile);
      if (pending) this.pending = JSON.parse(pending.toString("utf8")) ?? undefined;
    } catch (error) {
      closeSync(this.fd);
      throw error;
    }
  }

  private fingerprint(bytes: number, materialized: Materialized[]): Fingerprint {
    const conversations = materialized.map(({ summary, sizeBytes }): [string, number, number] => {
      if (!counter(summary.rev) || !counter(sizeBytes)) throw new Error("invalid transcript statistics");
      return [summary.convId, summary.rev, sizeBytes];
    });
    conversations.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return { seq: this.records.length, bytes, conversations };
  }

  private remember(record: Record) {
    const id = record.row.convId;
    const previous = this.current.get(id);
    if (previous?.sessionId && record.row.state === "erased") {
      const cleanup = { convId: id, sessionId: previous.sessionId };
      this.cleanups.set(JSON.stringify(cleanup), cleanup);
    }
    if (previous?.sessionId !== record.sessionId || record.row.state === "erased") {
      this.evidence.delete(id);
      this.firstGeneration.set(id, record.row.generation);
    }
    if (record.evidence) {
      const rows = this.evidence.get(id) ?? new Map<string, Evidence>();
      for (const evidence of record.evidence) rows.set(evidence.id, evidence);
      this.evidence.set(id, rows);
    }
    this.records.push(record);
    this.current.set(record.row.convId, record);
  }

  private write(record: Record | LocalRecord) {
    if (this.closed || this.failed) throw new Error("conversation journal unavailable");
    try {
      writeFileSync(this.fd, JSON.stringify(record) + "\n");
      if (!this.initializing) fsyncSync(this.fd);
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  cleaned(cleanup: Cleanup) {
    this.write({ cleaned: cleanup });
    this.cleanups.delete(JSON.stringify(cleanup));
  }

  private append(record: Record) {
    record.row.seq = next(this.records.length);
    this.write(record);
    this.remember(record);
    return record.row;
  }

  bind(binding: Binding) {
    if (!validBinding(binding)) return false;
    const previous = this.bindings.get(binding.messageId);
    if (previous) return previous.convId === binding.convId && previous.generation === binding.generation && previous.turnId === binding.turnId;
    this.write({ binding });
    this.bindings.set(binding.messageId, binding);
    return true;
  }

  begin(intent: PatchIntent) {
    if (this.pending) throw new Error("conversation mutation already pending");
    replace(this.pendingFile, intent);
    this.pending = intent;
  }

  finish() {
    replace(this.pendingFile, null);
    this.pending = undefined;
  }

  stamp(convId: string, generation: number, evidence: Evidence[]) {
    const current = this.current.get(convId);
    if (!current || current.row.state !== "live" || current.row.generation !== generation) return undefined;
    return this.append({ sessionId: current.sessionId, sizeBytes: current.sizeBytes, evidence,
      row: { ...current.row, transcriptRev: next(current.row.transcriptRev) } });
  }

  rowEvidence(convId: string, id: string) {
    const proof = this.evidence.get(convId)?.get(id);
    if (proof) return proof;
    const binding = this.bindings.get(id);
    const row = this.state(convId);
    if (row?.state === "live" && binding?.convId === convId && binding.turnId &&
        binding.generation >= (this.firstGeneration.get(convId) ?? row.generation) && binding.generation <= row.generation)
      return { id, turnId: binding.turnId, finalAnswer: undefined };
    return undefined;
  }

  emitted(convId: string, id: string) { return this.evidence.get(convId)?.has(id) === true; }

  observed(convId: string) { return this.current.get(convId); }

  reconcile(materialized: Materialized[]) {
    const present = new Set(materialized.map(item => item.summary.convId));
    for (const id of this.current.keys()) if (!present.has(id)) this.observe(id, undefined);
    for (const item of materialized) this.observe(item.summary.convId, item);
  }

  state(convId: string) { return this.current.get(convId)?.row; }

  observe(convId: string, item: Materialized | undefined) {
    const old = this.current.get(convId);
    if (!item) {
      if (!old || old.row.state === "erased") return old?.row;
      return this.append({ row: { seq: 0, convId, generation: next(old.row.generation), state: "erased", metadataRev: 0, transcriptRev: 0 } });
    }
    const { summary, sessionId, sizeBytes } = item;
    if (old?.row.state === "live" && old.sessionId !== sessionId) this.observe(convId, undefined);
    const previous = this.current.get(convId)?.row;
    const same = previous?.state === "live";
    const metadataChanged = !same || previous.title !== summary.title || previous.archived !== summary.archived ||
      previous.section !== summary.section || previous.originDeviceId !== summary.originDeviceId ||
      previous.originDeviceName !== summary.originDeviceName || previous.pinnedAt !== summary.pinnedAt || previous.updatedAt !== summary.updatedAt || previous.rev !== summary.rev;
    const transcriptChanged = !same || previous.rev !== summary.rev || old?.sizeBytes !== sizeBytes;
    if (!metadataChanged && !transcriptChanged) return previous;
    return this.append({ sessionId, sizeBytes, row: {
      ...summary, seq: 0, state: "live", generation: same ? previous.generation : next(previous?.generation ?? 0),
      metadataRev: same ? (metadataChanged ? next(previous.metadataRev) : previous.metadataRev) : 1,
      transcriptRev: same ? (transcriptChanged ? next(previous.transcriptRev) : previous.transcriptRev) : 1,
    } });
  }

  page(after: number, through = this.records.length) {
    if (!counter(after) || !counter(through) || through > this.records.length || after > through) throw new RangeError("invalid conversation journal bounds");
    const journal = this.records.slice(after, Math.min(through, after + 60)).map(record => record.row);
    const snapshot = through === this.records.length ? this.current :
      new Map(this.records.slice(0, through).map(record => [record.row.convId, record]));
    const conversations = [...snapshot.values()].filter(({row}) => row.state === "live")
      .sort((a, b) => b.row.updatedAt! - a.row.updatedAt!).slice(0, 2000).map(({ row: { seq: _, ...summary } }) => ({ ...summary, rev: summary.rev!, updatedAt: summary.updatedAt! }));
    return { conversations, journal, journalAfter: after, journalThrough: through, journalNext: journal.at(-1)?.seq ?? through };
  }

  close(materialized?: Materialized[]) {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.failed && !this.pending && materialized) {
        fsyncSync(this.fd);
        replace(this.sidecar, { clean: true, epoch: this.epoch, fingerprint: this.fingerprint(fstatSync(this.fd).size, materialized) });
      }
    } finally { closeSync(this.fd); }
  }
}
