import { CARD_WAIT_MS, STORE_VALUE_MAX_BYTES } from "./cards.js";
import { yorozuRuntime } from "./runtime.js";

// Keep transcript cursors already issued to clients intact. Each independent
// delivery reserves a slot after the transcript snapshot that first recovered it.
// Later transcript sequences move past the reservation, not vice versa.
// Keep reservations after card eviction: reusing a cursor could skip new history.
type Slot = { id: string; after: number; seq: number; offset: number };
export type HistoryCursor = { sessionId: string; slots: Slot[] };
const store = () => yorozuRuntime.getRuntime().state.openKeyedStore<HistoryCursor>({
  namespace: "history-cursors", retention: "retained",
});
const pending = new Map<string, Promise<unknown>>();
const queues = new Map<string, Promise<void>>();
const known = new Map<string, HistoryCursor>();
const CACHE_MAX = 128;

export function withHistoryCursor<T>(convId: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(convId) ?? Promise.resolve()).then(work);
  const done = next.then(() => {}, () => {});
  queues.set(convId, done);
  void done.then(() => { if (queues.get(convId) === done) queues.delete(convId); });
  return next;
}

function remember(convId: string, cursor: HistoryCursor | undefined) {
  known.delete(convId);
  if (cursor) known.set(convId, cursor);
  while (known.size > CACHE_MAX) known.delete(known.keys().next().value!);
}

export const emptyCursor = (sessionId: string): HistoryCursor => ({ sessionId, slots: [] });
export const cachedHistoryCursor = (convId: string, sessionId: string): HistoryCursor =>
  known.get(convId)?.sessionId === sessionId ? known.get(convId)! : emptyCursor(sessionId);

function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("history cursor store timed out"), { name: "HistoryCursorTimeout" })), CARD_WAIT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function waitForWrite(convId: string) {
  const writing = pending.get(convId);
  if (writing) await bounded(writing.catch(() => {}));
}

export async function readHistoryCursor(convId: string, sessionId: string): Promise<HistoryCursor> {
  await waitForWrite(convId);
  const saved = await bounded(store().lookup(convId));
  remember(convId, saved);
  return saved?.sessionId === sessionId ? saved : emptyCursor(sessionId);
}

// A timed-out register may still commit. Do not issue a later write until it
// settles, and never publish a newly reserved sequence before persistence.
async function write(convId: string, work: Promise<unknown>, cursor: HistoryCursor | undefined) {
  pending.set(convId, work);
  void work.then(() => remember(convId, cursor), () => {}).then(() => {
    if (pending.get(convId) === work) pending.delete(convId);
  });
  await bounded(work);
}

export async function saveHistoryCursor(convId: string, cursor: HistoryCursor): Promise<void> {
  await waitForWrite(convId);
  if (Buffer.byteLength(JSON.stringify(cursor)) > STORE_VALUE_MAX_BYTES) throw new Error("history cursor store capacity exceeded");
  await write(convId, store().register(convId, cursor), cursor);
}

export async function forgetHistoryCursor(convId: string): Promise<void> {
  await waitForWrite(convId);
  await write(convId, store().delete(convId), undefined);
}

// Slots are appended in nondecreasing raw boundary order. Find the last
// reservation strictly before a raw sequence, preserving all earlier cursors.
export function mapSequence(cursor: HistoryCursor, raw: number): number {
  let lo = 0, hi = cursor.slots.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cursor.slots[mid]!.after < raw) lo = mid + 1;
    else hi = mid;
  }
  return raw + (lo ? cursor.slots[lo - 1]!.offset : 0);
}

export function historyRevision(cursor: HistoryCursor, rawRev: number, rawMax = rawRev): number {
  if (!cursor.slots.length) return rawRev;
  return Math.max(mapSequence(cursor, rawRev), mapSequence(cursor, rawMax), cursor.slots.at(-1)!.seq);
}

export function reserveHistorySlots(cursor: HistoryCursor, rawRev: number, rawMax: number, ids: string[]): HistoryCursor {
  const slots = [...cursor.slots];
  const seen = new Set(slots.map((slot) => slot.id));
  for (const id of ids) {
    if (seen.has(id)) continue;
    const current = { sessionId: cursor.sessionId, slots };
    const after = Math.max(rawMax, slots.at(-1)?.after ?? -1);
    const seq = Math.max(0, historyRevision(current, rawRev, rawMax), after + (slots.at(-1)?.offset ?? 0)) + 1;
    const offset = seq - after;
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(offset)) throw new Error("history cursor exhausted");
    slots.push({ id, after, seq, offset });
    seen.add(id);
  }
  return slots.length === cursor.slots.length ? cursor : { sessionId: cursor.sessionId, slots };
}
