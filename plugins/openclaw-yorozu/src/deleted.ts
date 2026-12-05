import type { Event, ReadCursor } from "./envelope.js";
import { forgetCursor, listCursors, mergeCursor } from "./reads.js";
import { yorozuRuntime } from "./runtime.js";

const store = () =>
  yorozuRuntime.getRuntime().state.openKeyedStore<number>({ namespace: "deleted", retention: "retained" });

const reopenable = new Set<string>();
const tails = new Map<string, Promise<void>>();
let loaded: Promise<Set<string>> | undefined;

const ids = (): Promise<Set<string>> =>
  loaded ??= store().entries().then(
    (rows) => new Set(rows.map((row) => row.key)),
    (error: unknown) => {
      loaded = undefined;
      throw error;
    },
  );

export const gone = (convId: string): Event => ({ kind: "conv_update", data: { convId, deleted: true } });

export function keepReopenable(convId: string): void {
  reopenable.add(convId);
}

export async function isDeleted(convId: string): Promise<boolean> {
  return !reopenable.has(convId) && (await ids()).has(convId);
}

export async function deletedIds(): Promise<ReadonlySet<string>> {
  const all = new Set(await ids());
  for (const convId of reopenable) all.delete(convId);
  return all;
}

export async function rememberDeleted(convId: string): Promise<void> {
  if (reopenable.has(convId) || (await ids()).has(convId)) return;
  await store().register(convId, Date.now());
  (await ids()).add(convId);
}

export function exclusive<T>(convId: string, task: () => Promise<T> | T): Promise<T> {
  const run = (tails.get(convId) ?? Promise.resolve()).then(task);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(convId, tail);
  void tail.then(() => {
    if (tails.get(convId) === tail) tails.delete(convId);
  });
  return run;
}

export const admit = (convId: string, accept: () => Promise<void>): Promise<boolean> =>
  exclusive(convId, async () => {
    if (await isDeleted(convId)) return false;
    await accept();
    return true;
  });

export const takeCursor = (cursor: ReadCursor, publish: (merged: ReadCursor) => void): Promise<boolean> =>
  exclusive(cursor.convId, async () => {
    if (await isDeleted(cursor.convId)) {
      await forgetCursor(cursor.convId);
      return false;
    }
    publish(await mergeCursor(cursor));
    return true;
  });

export async function liveCursors(): Promise<ReadCursor[]> {
  const kept: ReadCursor[] = [];
  for (const cursor of await listCursors()) {
    if (await isDeleted(cursor.convId)) await forgetCursor(cursor.convId);
    else kept.push(cursor);
  }
  return kept;
}
