import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { defaultTrace, turnPlan } from "../bin/services.ts";

import { readTrace, replay, replaySteps, traceIds } from "../bin/replay.ts";
import type { Event } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

const traces = readdirSync(resolve(import.meta.dirname, "../../../../testdata/chat-turn"))
  .filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
const playable = traces.filter((id) => {
  try {
    turnPlan(id);
    return true;
  } catch {
    return false;
  }
});

test("the default turn is the dropped typing stop, watched for the trace's quiet period", () => {
  const plan = turnPlan(defaultTrace);
  assert.equal(plan.text, "Please check the report.");
  assert.equal(plan.reply, "The report looks complete.");
  assert.equal(plan.holdSeconds, 31);
  assert.ok(!plan.steps.some((step) => step.op === "wire" && step.event?.kind === "typing"
    && (step.event.data as { active?: boolean }).active === false));
});

test("the smoke driver rejects turns requiring another send, lifecycle steps or injected events", () => {
  assert.deepEqual(playable, [
    "final-reply-typing-stop-dropped",
    "interim-reply-more-tools-final-reply",
    "plain-turn-host-stop",
    "tool-done-and-stop-missing",
    "tool-done-missing-before-reply",
    "tool-turn-done-reply-stop",
  ]);
  assert.throws(() => turnPlan("../chat-turn/plain-turn-host-stop"), /Unknown trace/);
});

test("one run can drop its reply while a concurrent replay delivers its own", async () => {
  const trace = "plain-turn-host-stop";
  async function play(drop: boolean) {
    const wire: Event[] = [];
    const run = replay({} as Parameters<typeof replay>[0], trace, events => {
      wire.push(...events);
      return 1;
    }, drop, {});
    const messageId = crypto.randomUUID();
    run.messages.push({ convId: run.convId, messageId, text: "Please check the report." });
    run.receipts.add(messageId);
    for (const i of readTrace(trace).steps.keys()) await run.step(i);
    run.finish();
    assert.ok(wire.some(e => e.kind === "delivered" && e.data.messageId === messageId));
    return wire.filter(e => e.kind === "reply").map(e => e.data.text);
  }
  const [normal, dropped] = await Promise.all([play(false), play(true)]);
  assert.deepEqual(normal, ["The report looks complete."]);
  assert.deepEqual(dropped, []);
});

test("all v1 checkpoints can be driven and only the five tracked v2 fixtures are skipped", () => {
  const { runnable, skipped } = traceIds();
  assert.deepEqual(skipped, [
    "attachment-missing", "delete-survives-stale-list-and-reply", "reaction-both-ways",
    "rename-archive-round-trip", "reply-with-attachment",
  ]);
  assert.deepEqual(runnable, traces.filter(id => !skipped.includes(id)).sort());
  for (const id of runnable) replaySteps(readTrace(id), id, "http://127.0.0.1");
});

test("trace discovery rejects unknown versions, unlisted v2 and stale skips", t => {
  const dir = mkdtempSync(resolve(tmpdir(), "trace-list-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (id: string, version: number) => writeFileSync(resolve(dir, id + ".json"), JSON.stringify({ id, version }));
  for (const id of traceIds().skipped) write(id, 2);
  write("new-trace", 3);
  assert.throws(() => traceIds(dir), /Unknown trace version 3 for new-trace/);
  write("new-trace", 2);
  assert.throws(() => traceIds(dir), /Unlisted v2 trace new-trace/);
  write("new-trace", 1);
  write("attachment-missing", 1);
  assert.throws(() => traceIds(dir), /Stale v2 skip attachment-missing/);
  rmSync(resolve(dir, "attachment-missing.json"));
  assert.throws(() => traceIds(dir), /Stale v2 skip attachment-missing/);
});

test("a terminal advance watches for typing from the reply through the end checkpoint", () => {
  const fixture = readTrace(defaultTrace);
  fixture.steps = fixture.steps.filter(step => step.op !== "expect");
  const terminalAdvance = () => replaySteps(fixture, fixture.id, "http://127.0.0.1").at(-2);
  assert.equal(terminalAdvance()?.seconds, 31);
  fixture.end.state.typing = true;
  assert.equal(terminalAdvance()?.seconds, undefined);
});

test("an unknown screen expectation fails closed", () => {
  const fixture = readTrace(defaultTrace);
  Object.assign(fixture.steps.find(step => step.op === "expect")!.state!, { newInvariant: true });
  assert.throws(() => replaySteps(fixture, defaultTrace, "http://127.0.0.1"), /Unsupported screen expectation/);
});

test("an error checkpoint expects the failure message and a separate retry button", () => {
  const fixture = readTrace("error-ends-turn");
  const state = replaySteps(fixture, fixture.id, "http://127.0.0.1").at(-1)!;
  assert.deepEqual(state.labels, ["You: Please check the report.", "The agent run failed: the model did not answer"]);
  assert.equal(state.resendButtons, 1);
});
