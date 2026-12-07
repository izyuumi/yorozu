import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { fakeHost } from "../../../../apps/windows/conformance/host/fake-host.ts";
import type { Request } from "../../../../plugins/openclaw-yorozu/src/hub.ts";
import type { Event, Message, PeerInfo } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

const directory = join(import.meta.dirname, "../../../../testdata/chat-turn");

const v2Skips = [
  "attachment-missing", "delete-survives-stale-list-and-reply", "reaction-both-ways",
  "rename-archive-round-trip", "reply-with-attachment",
];

export function traceIds(dir = directory) {
  const runnable: string[] = [];
  const skipped: string[] = [];
  for (const name of readdirSync(dir).filter(name => name.endsWith(".json")).sort()) {
    const id = name.slice(0, -5);
    const trace = JSON.parse(readFileSync(join(dir, name), "utf8"));
    assert.equal(trace.id, id, "Invalid trace " + id);
    assert(trace.version === 1 || trace.version === 2, "Unknown trace version " + trace.version + " for " + id);
    if (trace.version === 2) {
      assert(v2Skips.includes(id), "Unlisted v2 trace " + id);
      skipped.push(id);
    } else {
      runnable.push(id);
    }
  }
  for (const id of v2Skips) assert(skipped.includes(id), "Stale v2 skip " + id);
  assert(runnable.length > 0, "No runnable v1 chat-turn traces");
  return { runnable, skipped };
}

type Row = { kind: "user" | "agent"; text?: string } | { kind: "error"; messageId: string };
type State = { typing?: boolean; stalled?: boolean; transcript?: Row[] };
type Peer = { kind: "peer_info"; data: PeerInfo };
type Step = { peerInfo?: Peer; op: string; ms?: number; message?: Message; event?: Event; state?: State };

export function readTrace(id: string) {
  assert(/^[a-z0-9-]+$/.test(id), "Invalid trace id");
  const trace = JSON.parse(readFileSync(join(directory, id + ".json"), "utf8")) as {
    version: number; id: string; start: { convId: string; clockMs: number; peerInfo: Peer }; steps: Step[]; end: { state: State };
  };
  assert(trace.version === 1 && trace.id === id, "Invalid trace " + id);
  return trace;
}

export type DriveStep = { action: string; target?: string; text?: string; seconds?: number; index?: number; afterAdvance?: boolean; labels?: string[]; resendButtons?: number; typing?: boolean; stalled?: boolean };

export function replaySteps(fixture: ReturnType<typeof readTrace>, title: string, target: string) {
  const failures = new Map<string, string>();
  const stateStep = (state: State): DriveStep => {
    assert(state && Object.keys(state).length && Object.keys(state).every(key => ["typing", "stalled", "transcript"].includes(key)),
      "Unsupported screen expectation in " + fixture.id);
    for (const flag of [state.typing, state.stalled]) assert(flag === undefined || typeof flag === "boolean");
    return {
      action: "trace-state", typing: state.typing, stalled: state.stalled,
      resendButtons: state.transcript?.filter(row => row.kind === "error").length,
      labels: state.transcript?.map(row => {
        if (row.kind === "error") {
          const message = failures.get(row.messageId);
          assert(message !== undefined, "Missing run failure for expected error row");
          return "The agent run failed: " + message;
        }
        assert(["agent", "user"].includes(row.kind) && typeof row.text === "string", "Unsupported transcript row");
        return row.kind === "user" ? "You: " + row.text : row.text;
      }),
    };
  };
  const steps: DriveStep[] = [{ action: "open-trace", text: title, target }];
  let typing: boolean | undefined;
  let deliveries = 0;
  for (const [index, step] of fixture.steps.entries()) {
    if (step.event?.kind === "error" && step.event.data.code === "run_failed" && step.event.data.messageId) {
      failures.set(step.event.data.messageId, step.event.data.message);
    }
    if (step.op === "send") steps.push({ action: "trace-send", text: step.message!.text });
    if (step.op === "background" || step.op === "foreground") steps.push({ action: step.op });
    const nextState = index === fixture.steps.length - 1 ? fixture.end.state : fixture.steps[index + 1]?.state;
    const quiet = step.op === "advance" && typing === false && nextState?.typing === false;
    if (step.op === "expect") steps.push({
      ...stateStep(step.state!), index, afterAdvance: fixture.steps[index - 1]?.op === "advance",
    });
    steps.push({ action: "host-step", index, target, seconds: quiet ? step.ms! / 1000 : undefined });
    if (step.state?.typing !== undefined) typing = step.state.typing;
    if (step.event?.kind === "typing") typing = step.event.data.active;
    if (step.event?.kind === "reply" && step.event.data.convId === fixture.start.convId) typing = false;
    if (step.op === "relaunch") steps.push({ action: "trace-relaunch", text: title });
    if (step.event?.kind === "delivered") steps.push({ action: "delivery", index: ++deliveries });
  }
  assert(typeof fixture.end.state.typing === "boolean" && typeof fixture.end.state.stalled === "boolean"
    && Array.isArray(fixture.end.state.transcript), "Incomplete trace end state");
  steps.push(stateStep(fixture.end.state));
  return steps;
}

async function until(check: () => boolean, reason: string) {
  const end = Date.now() + 25_000;
  while (!check()) {
    assert(Date.now() < end, reason);
    await delay(50);
  }
}

export function replay(fake: Awaited<ReturnType<typeof fakeHost>>, id: string, broadcast: typeof fake.broadcast, dropReply: boolean, peer: Partial<PeerInfo>) {
  const trace = readTrace(id);
  const convId = randomUUID();
  const title = "Replay " + id;
  const ids = new Map<string, string>([[trace.start.convId, convId]]);
  const messages: Message[] = [];
  const receipts = new Set<string>();
  const queries: Request[] = [];
  let syncing = false;
  let index = 0;
  let elapsed = 0;
  let origin = 0;
  let epochOffset = 0;
  const live = () => [...fake.hub.served.values()].filter(entry => entry.phase === "live").length;
  return {
    title, messages, convId, receipts,
    async open() {
      Object.assign(peer, trace.start.peerInfo.data);
      await fake.close();
      await fake.reconnect();
      await until(() => live() === 1, "Trace start session did not open");
      fake.update({ convId, title });
    },
    query(request: Request) {
      if (!syncing || !(request.event.kind === "conv_list" ||
          (request.event.kind === "history" && request.event.data.convId === convId))) return false;
      queries.push(request);
      return true;
    },
    async step(i: number) {
      assert.equal(i, index, "Trace step out of order");
      if (i === 0) {
        origin = performance.now();
        epochOffset = Date.now() - trace.start.clockMs;
      }
      const step = trace.steps[i];
      assert(step, "No such trace step");
      switch (step.op) {
        case "send": {
          await until(() => messages.length > 0, "Simulator send did not reach host");
          const message = messages.shift()!;
          assert.equal(message.convId, convId);
          assert.equal(message.text, step.message!.text);
          ids.set(step.message!.messageId, message.messageId);
          break;
        }
        case "relaunch":
        case "disconnect":
          syncing = true;
          queries.length = 0;
          await fake.close();
          await until(() => live() === 0, "Prior session still live");
          break;
        case "connect":
          Object.assign(peer, step.peerInfo!.data);
          await fake.reconnect();
          await until(() => live() === 1, "Simulator did not reconnect");
          break;
        case "wire": {
          const event = JSON.parse(JSON.stringify(step.event).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
            value => ids.get(value) ?? ids.set(value, randomUUID()).get(value)!), (key, value) =>
              ["ts", "updatedAt"].includes(key) && typeof value === "number" ? value + epochOffset : value) as Event;
          if (event.kind === "history" || event.kind === "conv_list") {
            const matches = (q: Request) => q.event.kind === event.kind &&
              (q.event.kind !== "history" || event.kind === "history" && q.event.data.before === event.data.before);
            await until(() => queries.some(matches), "No simulator request for " + event.kind);
            queries.splice(queries.findIndex(matches), 1)[0].reply([event]);
          } else {
            if (event.kind === "delivered") assert(receipts.has(event.data.messageId), "No Hub receipt for trace delivery");
            if (event.kind === "reply" && dropReply) {
              dropReply = false;
              index++;
              return { op: "drop-reply", messageId: event.data.messageId };
            }
            assert.equal(broadcast([event]), 1, "Expected exactly one simulator session");
          }
          if (event.kind === "typing" && event.data.active) {
            origin = performance.now();
            elapsed = 0;
          }
          break;
        }
        case "advance":
          elapsed += step.ms!;
          await delay(Math.max(0, origin + elapsed - performance.now()));
          break;
        case "background":
        case "foreground":
        case "expect":
          break;
        default:
          throw new Error("Unknown trace operation " + step.op);
      }
      index++;
      return { op: step.op, kind: step.event?.kind };
    },
    finish() {
      assert.equal(index, trace.steps.length, "Trace ended before its last step");
      assert.equal(messages.length, 0, "Unexpected extra simulator send");
    },
  };
}
