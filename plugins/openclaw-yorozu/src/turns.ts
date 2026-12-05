import type { Message } from "./envelope.js";
import type { Ledger } from "./ledger.js";

type LiveTurn = { steps: number; startedAt: number };
type Route = { messageId: string; agentId: string; sessionKey: string };
type Stop = () => boolean | Promise<boolean>;
type Turn = LiveTurn & { route?: Route; steered?: (() => void)[]; stop?: Stop };
const turns = new Map<string, Map<string, Turn>>();

export function registerTurn(message: Message, route?: Route): Turn {
  let runs = turns.get(message.convId);
  if (!runs) turns.set(message.convId, runs = new Map());
  const run = runs.get(message.messageId) ?? { steps: 0, startedAt: Date.now() };
  if (route) {
    runs.delete(message.messageId);
    run.route = route;
  }
  runs.set(message.messageId, run);
  return run;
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
  const settle = () => ledger?.turnEnded(messageId, convId, { parked: false, queued: false });

  function finish(kind: TurnEnd) {
    if (finished) return;
    finished = true;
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
    ledger?.turnEnded(messageId, convId, { parked, queued: false });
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
      ledger?.runStarted(messageId, attempt, returned);
    },
    dropped() {
      if (finished || live?.route) return;
      evicted = true;
      if (returned) finish("gone");
    },
    terminal(result: Outcome) {
      if (followupEnd !== "failed") followupEnd = result === "completed" ? "done" : "failed";
      finishFollowup();
    },
    queuedFollowupSettled() {
      if (!live?.route) return;
      followupEnd ??= "gone";
      finishFollowup();
    },
    dispatchReturned(deferred: "steer" | "followup" | undefined, kind: TurnEnd) {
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
      } else if (deferred === "steer" && !live?.route) {
        finished = true;
        const owner = runOwner(convId);
        if (owner) (owner.steered ??= []).push(settle);
        else settle();
      } else {
        finish(kind);
      }
    },
  };
}
