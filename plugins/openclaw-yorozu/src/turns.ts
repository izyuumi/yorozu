import type { Message } from "./envelope.js";
import type { Ledger } from "./ledger.js";

type LiveTurn = { steps: number; startedAt: number };
type Route = { messageId: string; agentId: string; sessionKey: string };
type Stop = () => boolean | Promise<boolean>;
type Turn = LiveTurn & { generation?: number; route?: Route; steered?: (() => void)[]; stop?: Stop };
const turns = new Map<string, Map<string, Turn>>();
const executing = new Map<string, number>();
const watchers = new Set<() => void>();

export function watchTurns(listener: () => void): () => void {
  watchers.add(listener);
  return () => void watchers.delete(listener);
}

export const busyConversations = (): string[] => [...executing.keys()];

export function execution(convId: string): () => void {
  let held = true;
  const count = (by: number) => {
    const left = (executing.get(convId) ?? 0) + by;
    if (left > 0) executing.set(convId, left);
    else executing.delete(convId);
    for (const changed of [...watchers]) changed();
  };
  count(1);
  return () => {
    if (!held) return;
    held = false;
    count(-1);
  };
}

export function registerTurn(message: Message, route?: Route): Turn {
  let runs = turns.get(message.convId);
  if (!runs) turns.set(message.convId, runs = new Map());
  const run = runs.get(message.messageId) ?? { steps: 0, startedAt: Date.now(), generation: message.generation };
  if (route) {
    runs.delete(message.messageId);
    run.route = route;
  }
  runs.set(message.messageId, run);
  return run;
}

export function invalidateTurns(convId: string, liveGeneration?: number) {
  const runs = turns.get(convId);
  if (!runs) return;
  for (const [id, turn] of runs) {
    if (liveGeneration === undefined || turn.generation !== liveGeneration) runs.delete(id);
  }
  if (!runs.size) turns.delete(convId);
}

export function removeTurn(message: Message, owner: Turn): void {
  const runs = turns.get(message.convId);
  if (runs?.get(message.messageId) !== owner) return;
  runs.delete(message.messageId);
  if (!runs.size) turns.delete(message.convId);
}

function runOwner(convId: string): Turn | undefined {
  const runs = turns.get(convId);
  return runs && [...runs.values()].findLast(run => !!run.route);
}

export const runningTurn = (convId: string): Route | undefined => runOwner(convId)?.route;

export async function stopTurn(convId: string): Promise<boolean> {
  const stop = [...(turns.get(convId)?.values() ?? [])].findLast((run) => run.stop)?.stop;
  return !!stop && (await stop()) === true;
}

export function liveTurn(convId: string): Readonly<LiveTurn> | undefined {
  const runs = turns.get(convId);
  const live = runOwner(convId) ?? (runs && [...runs.values()].at(-1));
  return live && { steps: live.steps, startedAt: live.startedAt };
}

export type TurnEnd = "done" | "gone" | "failed" | "retrying" | "settled";
type Outcome = "completed" | "failed";

export function dispatchTurn(message: Message, ledger: Ledger | undefined, attempt: number, end: (kind: TurnEnd) => void) {
  const { convId, messageId } = message;
  let live = runOwner(convId) ? undefined : registerTurn(message);
  let returned = false;
  let followup = false;
  let finished = false;
  let followupEnd: "done" | "failed" | "gone" | undefined;
  let evicted = false;
  let executes: (() => void) | undefined = execution(convId);
  const idle = () => {
    executes?.();
    executes = undefined;
  };
  let elsewhere = false;
  const admitted: (() => void)[] = [];
  const endedElsewhere = () => {
    if (!elsewhere) return;
    elsewhere = false;
    if (returned) idle();
  };
  const settle = () => ledger?.turnEnded(messageId, convId, { parked: false, queued: false });

  function finish(kind: TurnEnd, evictedMode?: Message["mode"]): Promise<boolean> | undefined {
    if (finished) return undefined;
    finished = true;
    idle();
    const current = runOwner(convId);
    const ownsActivity = current ? current === live : !followup;
    const parked = kind === "retrying";
    if (live) {
      if (!parked) removeTurn(message, live);
      delete live.route;
      delete live.stop;
      for (const settleInput of live.steered ?? []) settleInput();
      delete live.steered;
    }
    if (ownsActivity) end(kind);
    return ledger?.turnEnded(messageId, convId, { parked, queued: false, ...(evictedMode && { evictedMode }) }) ?? Promise.resolve(true);
  }

  function finishFollowup() {
    if (followup && live?.route && followupEnd) finish(followupEnd);
  }

  return {
    get started() { return !!live?.route; },
    canType() {
      const current = runOwner(convId);
      return !finished && (!followup || !!live?.route) && (!current || current === live);
    },
    step(count: number) { if (live) live.steps = count; },
    start(route: Route, stop: Stop) {
      if (finished || live?.route) return;
      live = registerTurn(message, route);
      live.stop = stop;
      executes ??= execution(convId);
      ledger?.runStarted(messageId, attempt, returned);
    },
    startedElsewhere() {
      if (finished || live?.route) return;
      elsewhere = true;
      executes ??= execution(convId);
    },
    dropped(): Promise<boolean> | undefined {
      if (finished || live?.route) return undefined;
      evicted = true;
      return returned ? finish("gone", message.mode) : undefined;
    },
    terminal(result: Outcome) {
      if (followupEnd !== "failed") followupEnd = result === "completed" ? "done" : "failed";
      finishFollowup();
      endedElsewhere();
    },
    queuedFollowupAdmitted() { admitted.push(execution(convId)); },
    queuedFollowupSettled() {
      admitted.shift()?.();
      if (!live?.route) {
        endedElsewhere();
        return;
      }
      followupEnd ??= "gone";
      finishFollowup();
    },
    dispatchReturned(deferred: "steer" | "followup" | undefined, kind: TurnEnd): Promise<boolean> | undefined {
      returned = true;
      followup = deferred === "followup" && !evicted;
      if (kind !== "retrying") {
        const entry = live ?? turns.get(convId)?.get(messageId);
        if (entry && !entry.route) {
          removeTurn(message, entry);
          live = undefined;
        }
      }
      if (followup) {
        finishFollowup();
        if (!live?.route && !elsewhere) idle();
      } else if (deferred === "steer" && !live?.route) {
        finished = true;
        idle();
        const owner = runOwner(convId);
        if (owner) (owner.steered ??= []).push(settle);
        else settle();
      } else {
        return finish(kind);
      }
      return undefined;
    },
  };
}
