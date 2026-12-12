import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { fakeHost } from "../../../../apps/windows/conformance/host/fake-host.ts";
import type { Request } from "../../../../plugins/openclaw-yorozu/src/hub.ts";
import type { ConvPatch, Event, Message, PeerInfo } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

const directory = join(import.meta.dirname, "../../../../testdata/chat-turn");
export const renameArchive = "rename-archive-round-trip";

const v2Skips = [
  "attachment-missing", "delete-survives-stale-list-and-reply", "reaction-both-ways",
  "reply-with-attachment",
];

export function traceIds(dir = directory) {
  const runnable: string[] = [];
  const skipped: string[] = [];
  for (const name of readdirSync(dir).filter(name => name.endsWith(".json")).sort()) {
    const id = name.slice(0, -5);
    const trace = JSON.parse(readFileSync(join(dir, name), "utf8"));
    assert.equal(trace.id, id, "Invalid trace " + id);
    assert(trace.version === 1 || trace.version === 2, "Unknown trace version " + trace.version + " for " + id);
    if (trace.version === 2 && id !== renameArchive) {
      assert(v2Skips.includes(id), "Unlisted v2 trace " + id);
      skipped.push(id);
    } else {
      assert(id !== renameArchive || trace.version === 2, "Expected v2 trace " + id);
      runnable.push(id);
    }
  }
  for (const id of v2Skips) assert(skipped.includes(id), "Stale v2 skip " + id);
  assert(runnable.some(id => id !== renameArchive), "No runnable v1 chat-turn traces");
  assert(runnable.includes(renameArchive), "Missing v2 trace " + renameArchive);
  return { runnable, skipped };
}

type Row = { kind: "user" | "agent"; text?: string } | { kind: "error"; messageId: string };
type Conversation = { id: string; title: string; archived: boolean; deleted: false };
type State = { typing?: boolean; stalled?: boolean; transcript?: Row[]; conversations?: Conversation[] };
type Peer = { kind: "peer_info"; data: PeerInfo };
type Step = { peerInfo?: Peer; op: string; ms?: number; message?: Message; event?: Event; state?: State; title?: string; archived?: boolean };

export function readTrace(id: string) {
  assert(/^[a-z0-9-]+$/.test(id), "Invalid trace id");
  const trace = JSON.parse(readFileSync(join(directory, id + ".json"), "utf8")) as {
    version: number; id: string; start: { convId: string; clockMs: number; peerInfo: Peer }; steps: Step[]; end: { state: State };
  };
  assert(trace.id === id && trace.version === (id === renameArchive ? 2 : 1), "Invalid trace " + id);
  return trace;
}

export type DriveStep = { action: string; target?: string; text?: string; seconds?: number; index?: number; afterAdvance?: boolean; labels?: string[]; resendButtons?: number; typing?: boolean; stalled?: boolean; archived?: boolean };

function conversation(state: State, id: string, end = false) {
  const unsupported = "Unsupported screen expectation in " + renameArchive;
  assert(state && typeof state === "object", unsupported);
  assert.deepEqual(Object.keys(state).sort(), end ? ["conversations", "stalled", "transcript", "typing"] : ["conversations"], unsupported);
  assert(Array.isArray(state.conversations) && state.conversations.length === 1, unsupported);
  const row = state.conversations[0];
  assert(row && typeof row === "object", unsupported);
  assert.deepEqual(Object.keys(row).sort(), ["archived", "deleted", "id", "title"], unsupported);
  assert(row.id === id && typeof row.title === "string" && row.title.length > 0
    && typeof row.archived === "boolean" && row.deleted === false, unsupported);
  if (end) assert(state.typing === false && state.stalled === false && Array.isArray(state.transcript)
    && state.transcript.length === 0 && !row.archived, unsupported);
  return row;
}

function conversationSteps(fixture: ReturnType<typeof readTrace>, title: string, target: string) {
  const id = fixture.start.convId;
  assert.deepEqual(fixture.steps.map(step => step.op),
    ["wire", "rename", "wire", "expect", "archive", "wire", "expect", "archive", "wire"], "Unsupported rename/archive sequence");
  assert(fixture.steps[4].archived === true && fixture.steps[7].archived === false, "Expected archive and restore");
  const steps: DriveStep[] = [{ action: "open-trace", text: title, target }];
  let wireTitle = "";
  for (const [index, step] of fixture.steps.entries()) {
    if (step.op === "wire") {
      const event = step.event;
      assert(event?.kind === "conv_update" && event.data.convId === id
        && typeof event.data.title === "string" && event.data.title.length > 0
        && Object.keys(event.data).every(key => ["convId", "title", "archived"].includes(key))
        && (event.data.archived === undefined || event.data.archived === true), "Unsupported conversation update at step " + index);
      wireTitle = event.data.title;
    } else if (step.op === "rename") {
      assert(typeof step.title === "string" && step.title.length > 0, "Missing rename title");
      steps.push({ action: "trace-rename", target: wireTitle, text: step.title, index });
    } else if (step.op === "archive") {
      steps.push({ action: "trace-archive", target: wireTitle, archived: step.archived, index });
    } else {
      const row = conversation(step.state!, id);
      steps.push({ action: "trace-conversation", text: row.title, archived: row.archived, index });
    }
    steps.push({ action: "host-step", index, target });
  }
  const row = conversation(fixture.end.state, id, true);
  steps.push({ action: "trace-conversation", text: row.title, archived: row.archived });
  steps.push({ action: "trace-reopen", text: row.title });
  steps.push({ action: "trace-state", typing: false, stalled: false, labels: [], resendButtons: 0 });
  return steps;
}

export function replaySteps(fixture: ReturnType<typeof readTrace>, title: string, target: string) {
  if (fixture.version === 2) return conversationSteps(fixture, title, target);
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

export function replay(fake: Awaited<ReturnType<typeof fakeHost>>, trace: ReturnType<typeof readTrace>, broadcast: typeof fake.broadcast,
  dropReply: boolean, peer: Partial<PeerInfo>, archived = new Set<string>(), dropRenameConfirmation = false) {
  const id = trace.id;
  const convId = randomUUID();
  const title = "Replay " + id;
  const ids = new Map<string, string>([[trace.start.convId, convId]]);
  const messages: Message[] = [];
  const receipts = new Set<string>();
  const queries: Request[] = [];
  const patches: ConvPatch[] = [];
  let syncing = false;
  let index = 0;
  let elapsed = 0;
  let origin = 0;
  let epochOffset = 0;
  const live = () => [...fake.hub.served.values()].filter(entry => entry.phase === "live").length;
  const conversationState = (state: State, checkpoint: string) => {
    const row = fake.store.get(convId);
    const actual = { id: convId, title: row?.title, archived: archived.has(convId), deleted: !row };
    assert.deepEqual(actual, { ...conversation(state, trace.start.convId, checkpoint === "end"), id: convId },
      "Host conversation mismatch at " + checkpoint);
    return actual;
  };
  return {
    id, title, messages, convId, receipts,
    patch(data: ConvPatch) {
      if (trace.version !== 2) return false;
      patches.push(data);
      return true;
    },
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
      let observed: object = {};
      switch (step.op) {
        case "send": {
          await until(() => messages.length > 0, "Simulator send did not reach host");
          const message = messages.shift()!;
          assert.equal(message.convId, convId);
          assert.equal(message.text, step.message!.text);
          ids.set(step.message!.messageId, message.messageId);
          break;
        }
        case "rename":
        case "archive": {
          assert.equal(trace.version, 2, "Unsupported trace operation " + step.op);
          const expected = step.op === "rename" ? { convId, title: step.title } : { convId, archived: step.archived };
          await until(() => patches.length > 0, "Missing conv_patch at step " + i + ": " + JSON.stringify(expected));
          const patch = patches[0];
          assert.deepEqual(patch, expected, "Unexpected conv_patch at step " + i);
          patches.shift();
          observed = { patch };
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
          if (trace.version === 2) assert.deepEqual(patches, [], "Unexpected extra conv_patch before step " + i);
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
            if (trace.version === 2 && event.kind === "conv_update") {
              const row = fake.store.get(convId);
              assert(event.data.convId === convId && row, "Update for missing trace conversation");
              row.title = event.data.title;
              if (event.data.archived === true) archived.add(convId);
              else archived.delete(convId);
              if (dropRenameConfirmation && id === renameArchive && trace.steps[i - 1]?.op === "rename") {
                index++;
                return { op: "drop-rename-confirmation", update: event.data, sessions: 0 };
              }
              const sessions = broadcast([event]);
              assert.equal(sessions, 1, "Expected exactly one simulator session");
              observed = { update: event.data, sessions };
            } else {
              assert.equal(broadcast([event]), 1, "Expected exactly one simulator session");
            }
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
          break;
        case "expect":
          if (trace.version === 2) observed = { conversation: conversationState(step.state!, "step " + i) };
          break;
        default:
          throw new Error("Unknown trace operation " + step.op);
      }
      index++;
      return { op: step.op, kind: step.event?.kind, ...observed };
    },
    finish() {
      assert.equal(index, trace.steps.length, "Trace ended before its last step");
      assert.equal(messages.length, 0, "Unexpected extra simulator send");
      if (trace.version === 2) {
        assert.deepEqual(patches, [], "Unexpected extra simulator conv_patch");
        const row = conversationState(trace.end.state, "end");
        assert.deepEqual(fake.store.get(convId)?.items, [], "Expected empty trace host transcript");
        return { conversation: row, transcript: [] };
      }
    },
  };
}
