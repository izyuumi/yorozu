import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { defaultTrace, turnPlan } from "../bin/services.ts";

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

test("only traces a live host can play in real time are accepted", () => {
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
