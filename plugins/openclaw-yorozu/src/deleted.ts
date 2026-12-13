import type { Event, Message, ReadCursor } from "./envelope.js";
import { isSignIn } from "./ledger.js";
import { cursorOf, forgetCursor, listCursors, mergeCursor } from "./reads.js";
import { yorozuRuntime } from "./runtime.js";

type Mark = { agent: string; at: number; done?: true };
type Warn = ((line: string) => void) | undefined;
export type Life = "live" | "pending" | "deleted";
export type Finisher = { purge: (agent: string, convId: string) => Promise<unknown>; gone: (agent: string, convId: string) => void | Promise<void> };

const store = () =>
  yorozuRuntime.getRuntime().state.openKeyedStore<Mark>({ namespace: "deleted", retention: "retained" });

const reopenable = new Set<string>();
const tails = new Map<string, Promise<void>>();
let marks: Map<string, Mark> | undefined;
let loading: Promise<Map<string, Mark>> | undefined;
let finisher: Finisher | undefined;
let warn: Warn;

export function loadDeleted(): Promise<Map<string, Mark>> {
  const load = store().entries().then(
    (rows) => (marks = new Map(rows.map((row) => [row.key, row.value]))),
    (error: unknown) => {
      if (loading === load) loading = undefined;
      throw error;
    },
  );
  loading = load;
  return load;
}

const loaded = (): Promise<Map<string, Mark>> => (marks ? Promise.resolve(marks) : loading ?? loadDeleted());
const lifeOf = (mark: Mark | undefined): Life => (!mark ? "live" : mark.done ? "deleted" : "pending");

export const gone = (convId: string): Event => ({ kind: "conv_update", data: { convId, deleted: true } });

export function keepReopenable(convId: string): void {
  reopenable.add(convId);
}

export function finishDeletesWith(next: Finisher): void {
  finisher = next;
}

export const fencedNow = (convId: string): boolean => marks?.has(convId) === true;
export const deletedNow = (convId: string): boolean => marks?.get(convId)?.done === true;

export async function deletesLoaded(): Promise<void> {
  await loaded();
}

export async function life(convId: string): Promise<Life> {
  return lifeOf((await loaded()).get(convId));
}

export async function markDeleting(agent: string, convId: string): Promise<void> {
  const all = await loaded();
  if (all.has(convId)) return;
  const mark: Mark = { agent, at: Date.now() };
  await store().register(convId, mark);
  all.set(convId, mark);
}

export async function settle(convId: string): Promise<Life> {
  const all = await loaded();
  const mark = all.get(convId);
  if (!mark || mark.done) return lifeOf(mark);
  const handler = finisher;
  try {
    if (!handler) throw new Error("no deletion handler");
    await handler.purge(mark.agent, convId);
    const done: Mark = { ...mark, done: true };
    await store().register(convId, done);
    all.set(convId, done);
  } catch (error) {
    warn?.(`yorozu: conversation deletion not finished: ${String(error)}`);
    return "pending";
  }
  await handler.gone(mark.agent, convId);
  return "deleted";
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

export const guarded = (convId: string, act: () => Promise<void> | void): Promise<Life> =>
  exclusive(convId, async () => {
    const state = await settle(convId);
    if (state === "live") await act();
    return state;
  });

export function handOff(convId: string, start: (handed: () => void) => Promise<void>, refused: () => void): Promise<void> {
  let whole: Promise<void> | undefined;
  return exclusive(convId, async () => {
    if ((await settle(convId)) !== "live") return refused();
    await new Promise<void>((handed) => {
      whole = start(handed).finally(handed);
    });
  }).then(() => whole);
}

async function reopen(convId: string): Promise<void> {
  await store().delete(convId);
  (await loaded()).delete(convId);
}

export const admit = (message: Message, accept: (reopen?: () => Promise<void>) => Promise<boolean>): Promise<Life> =>
  exclusive(message.convId, async () => {
    const { convId } = message;
    const state = await settle(convId);
    if (state === "live") {
      await accept();
      return "live";
    }
    if (state === "deleted" && reopenable.has(convId) && isSignIn(message.text) && (await accept(() => reopen(convId)))) return "live";
    return state;
  });

const dropCursor = (convId: string) =>
  forgetCursor(convId).catch((error: unknown) => warn?.(`yorozu: read cursor of a deleted conversation not purged: ${String(error)}`));

export const takeCursor = (cursor: ReadCursor, publish: (merged: ReadCursor) => void): Promise<Life> =>
  exclusive(cursor.convId, async () => {
    const state = await settle(cursor.convId);
    if (state === "live") publish(await mergeCursor(cursor));
    if (state === "deleted") await dropCursor(cursor.convId);
    return state;
  });

export async function replayCursors(send: (cursor: ReadCursor) => void): Promise<void> {
  for (const { convId } of await listCursors()) {
    await exclusive(convId, async () => {
      const state = await settle(convId);
      if (state === "deleted") return dropCursor(convId);
      const cursor = state === "live" ? await cursorOf(convId) : undefined;
      if (cursor) send(cursor);
    });
  }
}

export async function resumeDeletes(log?: { warn: (line: string) => void }): Promise<void> {
  warn = log && ((line) => log.warn(line));
  for (const [convId, mark] of await loadDeleted()) {
    if (!mark.done) await exclusive(convId, () => settle(convId));
  }
}
