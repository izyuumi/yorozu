import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createSseParser } from "../src/agui-client.ts";
import {
  ACTIVITY_COUNT, ACTIVITY_LIMIT, AguiProtocolError, applyPatch, ARGS_LIMIT, CANCELLED, createAguiRun, emptyCheckpoint,
  ENCRYPTED_LIMIT, reduceAgui, STATE_LIMIT, TEXT_LIMIT, TRUNCATED,
  type AguiCheckpoint, type AguiEffect, type AguiEnd, type AguiRunOptions,
} from "../src/agui-events.ts";
import { fixture, fixtureDir } from "./agui-server.ts";

type Json = Record<string, unknown>;
const base = { threadId: "t1", runId: "r1", label: "Agent" };
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);
const row = (toolCallId: string) => "agui:" + hash("t1" + toolCallId);
const subRow = (subagentRunId: string) => "agui:sub:" + hash("t1" + subagentRunId);
const events = (name: string) => createSseParser().push(new TextEncoder().encode(fixture(name)));
const started: AguiEffect = { kind: "started" };
const reply = (text: string): AguiEffect => ({ kind: "reply", text });
const notice = (text: string): AguiEffect => ({ kind: "notice", text });
const fail = (text: string): AguiEffect => ({ kind: "fail", text });
const done = (steps = 0, usage?: Record<string, number>): AguiEffect => ({ kind: "done", steps, ...(usage && { usage }) });
const tool = (callId: string, name: string, status: "running" | "done" | "failed"): AguiEffect =>
  ({ kind: "tool", callId, name, status });
const invalid = fail("Agent sent an invalid event stream.");
const lost = "Lost contact with Agent; the run may still be going.";

function withUser(extra: Partial<AguiCheckpoint> = {}): AguiCheckpoint {
  return { ...emptyCheckpoint("t1"), messages: [{ id: "u1", role: "user", content: "Owner text" }], hostIds: ["u1"], ...extra };
}

function reduce(list: unknown[], options: Partial<AguiRunOptions> = {}, how: AguiEnd = "eof") {
  const result = reduceAgui({ ...base, checkpoint: withUser(), ...options }, list, how);
  return {
    ...result,
    shown: result.effects.filter((effect) => effect.kind !== "warn"),
    warns: result.effects.flatMap((effect) => effect.kind === "warn" ? [effect.text] : []),
  };
}

const message = (checkpoint: AguiCheckpoint, id: string) => checkpoint.messages.find((entry) => entry.id === id);

type Case = {
  effects: AguiEffect[];
  options?: Partial<AguiRunOptions>;
  how?: AguiEnd;
  check?: (result: ReturnType<typeof reduce>) => void;
};

const interruptCheckpoint = () => reduce(events("interrupt")).checkpoint;

const cases: Record<string, Case> = {
  "run-basic": {
    effects: [started, reply("Hello, world."), done(0, { inputTokens: 12, outputTokens: 3 })],
    check: ({ checkpoint, warns }) => {
      assert.deepEqual(warns, []);
      assert.equal(JSON.stringify(checkpoint).includes("echoed owner text"), false);
      assert.deepEqual(checkpoint.delivered, { m1: "Hello, world.".length });
    },
  },
  "text-chunks": { effects: [started, reply("Assembled from chunks."), done()] },
  "text-roles": {
    effects: [started, notice("Agent finished without a text reply."), done()],
    check: ({ checkpoint }) => {
      assert.equal(message(checkpoint, "sys1")?.content, "producer system text");
      assert.equal(message(checkpoint, "usr1")?.role, "user");
      assert.equal(message(checkpoint, "sub1")?.subagentRunId, "s1");
      assert.deepEqual(checkpoint.hostIds, ["u1"]);
    },
  },
  "reopen-after-flush": {
    effects: [started, reply("Part one."), tool(row("c1"), "lookup", "running"), tool(row("c1"), "lookup", "done"),
      reply(" Part two."), done()],
    check: ({ checkpoint }) => {
      const m1 = message(checkpoint, "m1");
      assert.equal(m1?.content, "Part one. Part two.");
      assert.deepEqual(m1?.toolCalls, [{ id: "c1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }]);
      assert.deepEqual(message(checkpoint, "tr1"), { id: "tr1", role: "tool", toolCallId: "c1", content: "found" });
      assert.equal(checkpoint.delivered.m1, "Part one. Part two.".length);
    },
  },
  "snapshot-only": {
    effects: [started, reply("Four."), done()],
    check: ({ checkpoint }) => assert.deepEqual(checkpoint.messages.map((entry) => entry.id), ["u1", "a1"]),
  },
  "replay-before-run": {
    effects: [started, reply("The live answer."), done()],
    check: ({ checkpoint }) => {
      assert.equal(message(checkpoint, "old1")?.content, "An earlier answer.");
      assert.equal(checkpoint.delivered.old1, undefined);
      assert.deepEqual(checkpoint.state, { turns: 2 });
    },
  },
  "replay-only": { effects: [notice(lost), fail(lost)] },
  "late-run-error": { effects: [started, reply("Almost done."), fail("Agent: checkpoint write failed")] },
  "run-error-first": { effects: [fail("Agent: model quota exceeded")] },
  "run-error": {
    effects: [started, reply("Checking."), tool(row("c1"), "search", "running"), tool(row("c1"), "search", "failed"),
      fail("Agent: upstream model crashed")],
  },
  "run-finished-cancelled": {
    effects: [started, tool(row("c1"), "draft", "running"), tool(row("c1"), "draft", "failed"),
      notice("Agent stopped this run."), done()],
    check: ({ checkpoint }) => assert.deepEqual(checkpoint.interrupts, []),
  },
  interrupt: {
    effects: [started, reply("I need approval first."), tool(row("c1"), "send_email", "running"),
      tool(row("c2"), "pay_invoice", "running"), tool(row("c3"), "open_browser", "running"),
      tool(row("c3"), "open_browser", "failed"), notice("Agent called a tool Yorozu doesn't provide (open_browser)."),
      { kind: "interrupt", interrupts: [{ id: "i1", reason: "approval", toolCallId: "c1" }, { id: "i2", reason: "approval" }] },
      done()],
    check: ({ checkpoint }) => {
      assert.deepEqual(checkpoint.interrupts.map((entry) => entry.id), ["i1", "i2"]);
      assert.deepEqual(new Set(checkpoint.pendingToolCallIds), new Set(["c1", "c2"]));
    },
  },
  "interrupt-resolved": {
    options: { runId: "r2", checkpoint: interruptCheckpoint() },
    effects: [started, tool(row("c1"), "send_email", "done"), reply("Email sent."), done()],
    check: ({ checkpoint }) => {
      assert.deepEqual(checkpoint.interrupts, []);
      assert.deepEqual(message(checkpoint, "tr1"), { id: "tr1", role: "tool", toolCallId: "c1", content: "sent" });
    },
  },
  "result-string": {
    effects: [started, reply("Done via result."), done(1)],
    check: ({ warns }) => assert.deepEqual(warns, ["stripped RUN_FINISHED outcome handoff"]),
  },
  "unanswered-tool": {
    effects: [started, tool(row("c1"), "get_weather", "running"), tool(row("c1"), "get_weather", "failed"),
      notice("Agent called a tool Yorozu doesn't provide (get_weather)."), notice("Agent finished without a text reply."),
      done()],
  },
  "tool-chunks": {
    effects: [started, tool(row("c1"), "calc", "running"), tool(row("c2"), "calc", "running"),
      tool(row("c1"), "calc", "done"), tool(row("c2"), "calc", "done"), reply("Both computed."), done()],
    check: ({ checkpoint }) => {
      assert.deepEqual(message(checkpoint, "a1")?.toolCalls, [
        { id: "c1", type: "function", function: { name: "calc", arguments: '{"a":1}' } },
        { id: "c2", type: "function", function: { name: "calc", arguments: '{"a":2}' } },
      ]);
      assert.deepEqual(message(checkpoint, "tr1")?.content, [{ type: "text", text: "1" }]);
    },
  },
  reasoning: {
    effects: [started, tool(row("c1"), "lookup", "running"), tool(row("c1"), "lookup", "done"),
      reply("Answer after thinking."), done()],
    check: ({ checkpoint, effects, warns }) => {
      assert.deepEqual(message(checkpoint, "rs1"), { id: "rs1", role: "reasoning", content: "private chain of thought",
        encryptedValue: "opaque-blob-message-AAAA" });
      assert.equal(message(checkpoint, "rs2")?.content, "more private thought");
      const call = (message(checkpoint, "c1")?.toolCalls as Json[])[0];
      assert.equal(call?.encryptedValue, "opaque-blob-tool-BBBB");
      assert.ok(warns.includes("dropped encrypted reasoning for an unknown message"));
      assert.equal(JSON.stringify(effects).includes("private"), false);
      assert.equal(JSON.stringify(checkpoint).includes("opaque-blob-dropped"), false);
    },
  },
  "state-patch": {
    effects: [started, reply("State updated."), done()],
    check: ({ checkpoint, warns }) => {
      assert.deepEqual(checkpoint.state, { todo: ["b"], "a~b": { "c/d": 1 }, first: "a", info: { n: 2 }, seen: true });
      assert.deepEqual(warns, ["dropped unknown patch op merge", "rolled back an inapplicable STATE_DELTA",
        "rolled back an inapplicable STATE_DELTA"]);
    },
  },
  "patch-malformed": {
    effects: [started, invalid],
    check: ({ checkpoint, error }) => {
      assert.match(error?.message ?? "", /add has no value/);
      assert.deepEqual(checkpoint.state, { n: 1 });
    },
  },
  "patch-forbidden": {
    effects: [started, invalid],
    check: ({ checkpoint, error }) => {
      assert.match(error?.message ?? "", /forbidden key/);
      assert.deepEqual(checkpoint.state, {});
      assert.equal(({} as Json).polluted, undefined);
    },
  },
  "messages-snapshot": {
    options: {
      checkpoint: {
        ...emptyCheckpoint("t1"),
        messages: [
          { id: "a0", role: "assistant", content: "Earlier answer." },
          { id: "u1", role: "user", content: "Next question" },
          { id: "rsn", role: "reasoning", content: "kept" },
          { id: "gone", role: "assistant", content: "dropped by the snapshot" },
        ],
        delivered: { a0: 15 },
        hostIds: ["u1"],
      },
    },
    effects: [started, reply("Snapshot answer."), done()],
    check: ({ checkpoint, warns }) => {
      assert.deepEqual(checkpoint.messages.map((entry) => entry.id), ["a0", "u1", "rsn", "a1", "sub"]);
      assert.equal(message(checkpoint, "a0")?.content, "Earlier answer, rewritten by the agent.");
      assert.deepEqual(warns, ["holding activity PLAN", "dropped a snapshot message with role narrator",
        "a delivered message changed in MESSAGES_SNAPSHOT; not re-sent"]);
    },
  },
  activity: {
    effects: [started, reply("Planned."), done()],
    check: ({ checkpoint, warns }) => {
      assert.equal(JSON.stringify(checkpoint).includes("PLAN"), false);
      assert.deepEqual(warns, ["holding activity PLAN", "dropped ACTIVITY_DELTA for an unknown activity"]);
    },
  },
  subagents: {
    effects: [started, tool(subRow("s1"), "agent: researcher", "running"), tool(subRow("s2"), "agent: writer", "running"),
      tool(subRow("s3"), "agent: reviewer", "running"), tool(row("sc1"), "fetch", "running"), tool(row("sc1"), "fetch", "done"),
      tool(subRow("s1"), "agent: researcher", "done"), tool(subRow("s2"), "agent: writer", "failed"),
      reply("Parent summary."), done()],
    check: ({ checkpoint }) => {
      assert.equal(message(checkpoint, "x1")?.content, "research notes");
      assert.equal(message(checkpoint, "y1")?.content, "draft text");
      assert.equal(message(checkpoint, "z1")?.subagentRunId, "s4");
    },
  },
  "raw-custom": {
    effects: [started, reply("No behaviour from raw events."), done()],
    check: ({ warns, checkpoint }) => {
      assert.deepEqual(warns, []);
      assert.equal(JSON.stringify(checkpoint).includes("approve"), false);
    },
  },
  "unknown-types": {
    effects: [started, reply("Unknowns stripped."), done()],
    check: ({ warns }) => assert.deepEqual(warns, ["ignored AG-UI event THINKING_START",
      "ignored AG-UI event THINKING_TEXT_MESSAGE_CONTENT", "ignored AG-UI event META_EVENT",
      "ignored field futureField on TEXT_MESSAGE_START", "ignored field futureField on TEXT_MESSAGE_CONTENT"]),
  },
  "malformed-known": {
    effects: [started, reply("Shown before the bad event."), tool(row("c1"), "search", "running"),
      tool(row("c1"), "search", "failed"), invalid],
    check: ({ error }) => assert.equal(error?.message, "TOOL_CALL_ARGS.delta is malformed"),
  },
  "ordering-violation": { effects: [started, invalid] },
  "eof-no-terminal": {
    effects: [started, reply("Kept."), tool(row("c1"), "long_job", "running"), tool(row("c1"), "long_job", "failed"),
      notice(lost), fail(lost)],
  },
  "version-newer": {
    effects: [started, reply("Processed as 1.0."), done()],
    check: ({ warns }) => assert.deepEqual(warns, ["the agent declares a newer 1.x minor; processing as AG-UI 1.0"]),
  },
};

const mappingRows: Record<string, string[]> = {
  "RUN_STARTED (requested runId)": ["run-basic"],
  "RUN_STARTED (another runId, replayed history)": ["replay-before-run", "replay-only"],
  "TEXT_MESSAGE_START / CONTENT / END, TEXT_MESSAGE_CHUNK": ["run-basic", "text-chunks", "reopen-after-flush"],
  "Text with role other than assistant, or with a subagentRunId": ["text-roles", "subagents"],
  TOOL_CALL_START: ["reopen-after-flush", "interrupt"],
  "TOOL_CALL_ARGS, TOOL_CALL_END, TOOL_CALL_CHUNK": ["reopen-after-flush", "tool-chunks"],
  TOOL_CALL_RESULT: ["reopen-after-flush", "tool-chunks", "interrupt-resolved"],
  "Calls without a result at run end": ["unanswered-tool", "run-error", "interrupt", "eof-no-terminal"],
  "REASONING_START / END, REASONING_MESSAGE_*": ["reasoning"],
  REASONING_ENCRYPTED_VALUE: ["reasoning"],
  "STEP_STARTED / STEP_FINISHED": ["result-string"],
  STATE_SNAPSHOT: ["state-patch", "replay-before-run"],
  STATE_DELTA: ["state-patch", "patch-malformed", "patch-forbidden"],
  MESSAGES_SNAPSHOT: ["messages-snapshot", "snapshot-only"],
  "ACTIVITY_SNAPSHOT / ACTIVITY_DELTA": ["activity"],
  SUBAGENT_STARTED: ["subagents"],
  "SUBAGENT_FINISHED / SUBAGENT_ERROR": ["subagents"],
  "RAW, CUSTOM": ["raw-custom"],
  "Unknown or proposal-stage type, retired THINKING_*": ["unknown-types"],
  "RUN_FINISHED, success or no outcome": ["run-basic", "result-string", "text-roles"],
  "RUN_FINISHED, interrupt outcome": ["interrupt"],
  "RUN_FINISHED, cancelled outcome": ["run-finished-cancelled"],
  RUN_ERROR: ["run-error", "run-error-first"],
  "RUN_ERROR after RUN_FINISHED": ["late-run-error"],
  "Ordering violation or malformed known field": ["ordering-violation", "malformed-known"],
  "Stream ends without a terminal event": ["eof-no-terminal", "replay-only"],
};

test("every fixture has a case and every mapping-table row has a fixture", () => {
  const files = readdirSync(fixtureDir).filter((name) => name.endsWith(".sse")).map((name) => name.slice(0, -4)).sort();
  assert.deepEqual(files, Object.keys(cases).sort());
  for (const [rowName, names] of Object.entries(mappingRows)) {
    assert.ok(names.length, rowName);
    for (const name of names) assert.ok(files.includes(name), rowName + ": " + name);
  }
});

for (const [name, entry] of Object.entries(cases)) {
  test("fixture " + name, () => {
    const result = reduce(events(name), entry.options, entry.how);
    assert.deepEqual(result.shown, entry.effects);
    entry.check?.(result);
  });
}

test("the cancelled literal is the published 1.0 schema const", () => {
  const schema = JSON.parse(readFileSync(new URL("RunFinishedCancelledOutcome.json", fixtureDir), "utf8"));
  assert.equal(schema.$anchor, "RunFinishedCancelledOutcome");
  assert.equal(schema.properties.type.const, "cancelled");
  assert.equal(CANCELLED, schema.properties.type.const);
  const finished = events("run-finished-cancelled").find((event) => event.type === "RUN_FINISHED");
  assert.equal((finished?.outcome as Json).type, schema.properties.type.const);
});

test("a stream whose run ends without a body close is truncated: an interrupt is not armed", () => {
  const result = reduce(events("interrupt"), {}, "lost");
  assert.deepEqual(result.shown.slice(-2), [notice(lost), fail(lost)]);
  assert.ok(result.shown.some((effect) => effect.kind === "tool" && effect.callId === row("c1") && effect.status === "failed"));
  assert.deepEqual(result.checkpoint.interrupts, []);
  assert.deepEqual(reduce(events("run-basic"), {}, "lost").shown, [started, reply("Hello, world."),
    done(0, { inputTokens: 12, outputTokens: 3 })]);
});

test("a local stop fails open rows and settles without a failure", () => {
  assert.deepEqual(reduce(events("eof-no-terminal"), {}, "stop").shown, [started, reply("Kept."),
    tool(row("c1"), "long_job", "running"), tool(row("c1"), "long_job", "failed"), done()]);
});

test("reopen of a message delivered in an earlier run sends only the new suffix", () => {
  const first = reduce(events("run-basic")).checkpoint;
  const second = reduce([
    { type: "RUN_STARTED", threadId: "t1", runId: "r2" },
    { type: "TEXT_MESSAGE_START", messageId: "m1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: " Again." },
    { type: "TEXT_MESSAGE_END", messageId: "m1" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r2" },
  ], { runId: "r2", checkpoint: first });
  assert.deepEqual(second.shown, [started, reply(" Again."), done()]);
});

test("closed-run replay is history only: no doubled text, no second tool call, no failure from its RUN_ERROR", () => {
  const first = reduce(events("replay-before-run")).checkpoint;
  const live = [{ type: "RUN_STARTED", threadId: "t1", runId: "r2" },
    { type: "TEXT_MESSAGE_START", messageId: "m2" },
    { type: "RUN_ERROR", message: "late history error", runId: "r0" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "Next." },
    { type: "TEXT_MESSAGE_END", messageId: "m2" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r2" }];
  const historyError = { type: "RUN_ERROR", message: "history error", runId: "r0" };
  const second = reduce([...events("replay-before-run"), historyError, ...live], { runId: "r2", checkpoint: first });
  assert.equal(second.error, undefined);
  assert.deepEqual(second.shown, [started, reply("Next."), done()]);
  assert.equal(message(second.checkpoint, "old1")?.content, "An earlier answer.");
  assert.equal(message(second.checkpoint, "new1")?.content, "The live answer.");
  assert.deepEqual((message(second.checkpoint, "oldc")?.toolCalls as Json[]).map((call) => call.id), ["oldc"]);
  assert.equal(second.checkpoint.messages.filter((entry) => entry.id === "oldr").length, 1);
  const onlyHistory = reduce([...events("replay-only"), { type: "RUN_ERROR", message: "history error", runId: "r0" }]);
  assert.deepEqual(onlyHistory.shown, [notice(lost), fail(lost)]);
});

test("reopening a child message without its subagentRunId keeps it private", () => {
  const head = [{ type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "TEXT_MESSAGE_START", messageId: "x1", subagentRunId: "s1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "x1", delta: "private child text", subagentRunId: "s1" },
    { type: "TEXT_MESSAGE_END", messageId: "x1", subagentRunId: "s1" }];
  const result = reduce([...head, { type: "TEXT_MESSAGE_START", messageId: "x1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "x1", delta: " more" }, { type: "TEXT_MESSAGE_END", messageId: "x1" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1" }]);
  assert.deepEqual(result.shown, [started, notice("Agent finished without a text reply."), done()]);
  assert.equal(message(result.checkpoint, "x1")?.content, "private child text more");
  assert.equal(message(result.checkpoint, "x1")?.subagentRunId, "s1");
  const other = reduce([...head, { type: "TEXT_MESSAGE_START", messageId: "x1", subagentRunId: "s2" }]);
  assert.match(other.error?.message ?? "", /another owner/);
  assert.equal(JSON.stringify(other.shown).includes("private"), false);
});

test("a snapshot rewrite of delivered text moves the delivered offset: a reopen sends only the new suffix", () => {
  const first = reduce(events("run-basic")).checkpoint;
  for (const rewrite of ["Hi.", "Hello, world, and a much longer rewrite."]) {
    const second = reduce([
      { type: "RUN_STARTED", threadId: "t1", runId: "r2" },
      { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Owner text" },
        { id: "m1", role: "assistant", content: rewrite }] },
      { type: "TEXT_MESSAGE_START", messageId: "m1" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: " Again." },
      { type: "TEXT_MESSAGE_END", messageId: "m1" },
      { type: "RUN_FINISHED", threadId: "t1", runId: "r2" },
    ], { runId: "r2", checkpoint: first });
    assert.deepEqual(second.shown, [started, reply(" Again."), done()], rewrite);
    assert.ok(second.warns.includes("a delivered message changed in MESSAGES_SNAPSHOT; not re-sent"));
    assert.equal(second.checkpoint.delivered.m1, (rewrite + " Again.").length);
  }
});

test("successive snapshot rewrites of delivered text, through an empty one, never resend replaced text", () => {
  const first = reduce(events("run-basic")).checkpoint;
  const snapshot = (content: string) => ({ type: "MESSAGES_SNAPSHOT", messages: [
    { id: "u1", role: "user", content: "Owner text" }, { id: "m1", role: "assistant", content }] });
  const reopen = (runId: string) => [
    { type: "TEXT_MESSAGE_START", messageId: "m1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: " suffix" },
    { type: "TEXT_MESSAGE_END", messageId: "m1" },
    { type: "RUN_FINISHED", threadId: "t1", runId },
  ];
  const oneRun = reduce([{ type: "RUN_STARTED", threadId: "t1", runId: "r2" }, snapshot(""), snapshot("Rewrite"),
    ...reopen("r2")], { runId: "r2", checkpoint: first });
  assert.deepEqual(oneRun.shown, [started, reply(" suffix"), done()]);
  assert.equal(oneRun.checkpoint.delivered.m1, "Rewrite suffix".length);
  const emptied = reduce([{ type: "RUN_STARTED", threadId: "t1", runId: "r2" }, snapshot(""),
    { type: "RUN_FINISHED", threadId: "t1", runId: "r2", result: "ok" }], { runId: "r2", checkpoint: first }).checkpoint;
  assert.equal(emptied.delivered.m1, 0);
  const nextRun = reduce([{ type: "RUN_STARTED", threadId: "t1", runId: "r3" }, snapshot("Rewrite"), ...reopen("r3")],
    { runId: "r3", checkpoint: emptied });
  assert.deepEqual(nextRun.shown, [started, reply(" suffix"), done()]);
});

test("a same-ID MESSAGES_SNAPSHOT that omits subagentRunId keeps the child private; another owner is fatal", () => {
  const head = [{ type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "TEXT_MESSAGE_START", messageId: "x1", subagentRunId: "s1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "x1", delta: "private child text", subagentRunId: "s1" },
    { type: "TEXT_MESSAGE_END", messageId: "x1", subagentRunId: "s1" }];
  const snapshot = (extra: Json) => ({ type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Owner text" },
    { id: "x1", role: "assistant", content: "private child text", ...extra }] });
  const result = reduce([...head, snapshot({}), { type: "TEXT_MESSAGE_START", messageId: "x1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "x1", delta: " more" }, { type: "TEXT_MESSAGE_END", messageId: "x1" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1" }]);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.shown, [started, notice("Agent finished without a text reply."), done()]);
  assert.equal(message(result.checkpoint, "x1")?.subagentRunId, "s1");
  assert.equal(message(result.checkpoint, "x1")?.content, "private child text more");
  const other = reduce([...head, snapshot({ subagentRunId: "s2" })]);
  assert.match(other.error?.message ?? "", /owner/);
  assert.equal(JSON.stringify(other.shown).includes("private"), false);
});

test("historical replay of a run not yet checkpointed keeps every reopened suffix; a checkpointed run is not doubled", () => {
  const history = reduce(events("reopen-after-flush"), { runId: "r9", checkpoint: emptyCheckpoint("t1") });
  assert.equal(history.error, undefined);
  assert.equal(message(history.checkpoint, "m1")?.content, "Part one. Part two.");
  assert.equal(history.shown.some((effect) => effect.kind === "reply"), false);
  assert.deepEqual(history.checkpoint.delivered, {});
  const first = reduce(events("reopen-after-flush")).checkpoint;
  const again = reduce(events("reopen-after-flush"), { runId: "r2", checkpoint: first });
  assert.equal(again.error, undefined);
  assert.equal(message(again.checkpoint, "m1")?.content, "Part one. Part two.");
  assert.equal((message(again.checkpoint, "m1")?.toolCalls as Json[]).length, 1);
  assert.equal(again.shown.some((effect) => effect.kind === "reply"), false);
});

test("MESSAGES_SNAPSHOT obeys the text, argument and activity limits", () => {
  const activity = (id: string, content: Json) => ({ id, role: "activity", activityType: "PLAN", content });
  const delta = (messageId: string) => ({ type: "ACTIVITY_DELTA", messageId, activityType: "PLAN",
    patch: [{ op: "add", path: "/n", value: 1 }] });
  const result = reduce([
    { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "MESSAGES_SNAPSHOT", messages: [
      { id: "u1", role: "user", content: "Owner text" },
      { id: "a1", role: "assistant", content: "x".repeat(TEXT_LIMIT + 10), encryptedValue: "e".repeat(ENCRYPTED_LIMIT),
        toolCalls: [{ id: "c1", type: "function", function: { name: "f", arguments: "a".repeat(ARGS_LIMIT + 1) },
          encryptedValue: "e".repeat(ENCRYPTED_LIMIT) }] },
      activity("big", { s: "y".repeat(ACTIVITY_LIMIT) }),
      ...Array.from({ length: ACTIVITY_COUNT + 1 }, (_, i) => activity("act" + i, {})),
    ] },
    delta("big"), delta("act" + ACTIVITY_COUNT), delta("act0"),
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1" },
  ]);
  assert.equal(result.error, undefined);
  const a1 = message(result.checkpoint, "a1");
  assert.equal(Buffer.byteLength(a1?.content as string), TEXT_LIMIT);
  assert.ok((a1?.content as string).endsWith(TRUNCATED));
  const call = (a1?.toolCalls as Json[])[0] as Json;
  assert.ok(Buffer.byteLength((call.function as Json).arguments as string) <= ARGS_LIMIT);
  assert.equal(a1?.encryptedValue, "e".repeat(ENCRYPTED_LIMIT));
  assert.equal(call.encryptedValue, "e".repeat(ENCRYPTED_LIMIT));
  assert.equal(result.warns.filter((text) => text === "dropped an activity over the limit").length, 2);
  assert.equal(result.warns.filter((text) => text === "dropped ACTIVITY_DELTA for an unknown activity").length, 2);
});

test("encrypted reasoning over 64 KiB in MESSAGES_SNAPSHOT is fatal for the run, as on the streamed path", () => {
  const big = "e".repeat(ENCRYPTED_LIMIT + 1);
  for (const entry of [{ id: "a1", role: "assistant", content: "x", encryptedValue: big },
    { id: "a1", role: "assistant", toolCalls: [{ id: "c1", type: "function", function: { name: "f", arguments: "" },
      encryptedValue: big }] }]) {
    const result = reduce([{ type: "RUN_STARTED", threadId: "t1", runId: "r1" },
      { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Owner text" }, entry] }]);
    assert.match(result.error?.message ?? "", /encrypted reasoning over the size limit/);
    assert.deepEqual(result.shown, [started, invalid]);
  }
});

test("a MESSAGES_SNAPSHOT that replaces an open message or tool call resets its byte count, so later deltas stay capped", () => {
  const result = reduce([
    { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "TEXT_MESSAGE_START", messageId: "m1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "a" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "f" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "a" },
    { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Owner text" },
      { id: "m1", role: "assistant", content: "x".repeat(TEXT_LIMIT - 5) },
      { id: "c1", role: "assistant", toolCalls: [{ id: "c1", type: "function",
        function: { name: "f", arguments: "a".repeat(ARGS_LIMIT - 5) } }] }] },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "y".repeat(10) },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "b".repeat(10) },
    { type: "TEXT_MESSAGE_END", messageId: "m1" },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "TOOL_CALL_RESULT", messageId: "r", toolCallId: "c1", content: "" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1" },
  ]);
  assert.equal(result.error, undefined);
  const text = message(result.checkpoint, "m1")?.content as string;
  assert.equal(Buffer.byteLength(text), TEXT_LIMIT);
  assert.ok(text.endsWith(TRUNCATED));
  const call = (message(result.checkpoint, "c1")?.toolCalls as Json[])[0] as Json;
  assert.ok(Buffer.byteLength((call.function as Json).arguments as string) <= ARGS_LIMIT);
  assert.ok(result.warns.includes("text message over " + TEXT_LIMIT + " bytes was truncated"));
  assert.ok(result.warns.includes("tool arguments over " + ARGS_LIMIT + " bytes were truncated"));
});

const live = { type: "RUN_STARTED", threadId: "t1", runId: "r1" };
const finished = { type: "RUN_FINISHED", threadId: "t1", runId: "r1" };
const user = { id: "u1", role: "user", content: "Owner text" };
const snap = (...messages: Json[]) => ({ type: "MESSAGES_SNAPSHOT", messages: [user, ...messages] });
const text = (messageId: string, delta?: string, extra: Json = {}) => [
  { type: "TEXT_MESSAGE_START", messageId, ...extra },
  ...(delta === undefined ? [] : [{ type: "TEXT_MESSAGE_CONTENT", messageId, delta, ...extra }]),
  { type: "TEXT_MESSAGE_END", messageId, ...extra }];
const silent = [started, notice("Agent finished without a text reply."), done()];

test("a snapshot that gives an open root message a subagent owner makes it private: it is never a chat reply", () => {
  const result = reduce([live, { type: "TEXT_MESSAGE_START", messageId: "m" },
    snap({ id: "m", role: "assistant", content: "private", subagentRunId: "s1" }),
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: " more" }, { type: "TEXT_MESSAGE_END", messageId: "m" }, finished]);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.shown, silent);
  assert.equal(message(result.checkpoint, "m")?.subagentRunId, "s1");
  assert.equal(message(result.checkpoint, "m")?.content, "private more");
  const chunked = reduce([live, { type: "TEXT_MESSAGE_CHUNK", messageId: "m", delta: "a" },
    snap({ id: "m", role: "assistant", content: "private", subagentRunId: "s1" }),
    { type: "TEXT_MESSAGE_CHUNK", delta: " more" }, finished]);
  assert.equal(chunked.error, undefined);
  assert.deepEqual(chunked.shown, silent);
  const role = reduce([live, { type: "TEXT_MESSAGE_START", messageId: "m" },
    snap({ id: "m", role: "reasoning", content: "private" })]);
  assert.match(role.error?.message ?? "", /role of an open message/);
  assert.equal(JSON.stringify(role.shown).includes("private"), false);
});

test("a child message omitted by a snapshot keeps its owner when recreated, restored or reopened: never a chat reply", () => {
  const child = { subagentRunId: "s1" };
  const open = [live, { type: "TEXT_MESSAGE_START", messageId: "x", ...child },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "x", delta: "private", ...child }];
  const appended = reduce([...open, snap(), { type: "TEXT_MESSAGE_CONTENT", messageId: "x", delta: " more" },
    { type: "TEXT_MESSAGE_END", messageId: "x" }, ...text("x", " again"), finished]);
  assert.equal(appended.error, undefined);
  assert.deepEqual(appended.shown, silent);
  assert.equal(message(appended.checkpoint, "x")?.subagentRunId, "s1");
  assert.equal(message(appended.checkpoint, "x")?.content, " more again");
  const closed = [...open, { type: "TEXT_MESSAGE_END", messageId: "x", ...child }, snap()];
  const restored = reduce([...closed, snap({ id: "x", role: "assistant", content: "private" }), finished]);
  assert.deepEqual(restored.shown, silent);
  assert.equal(message(restored.checkpoint, "x")?.subagentRunId, "s1");
  const restarted = reduce([...closed, ...text("x", "private again"), finished]);
  assert.deepEqual(restarted.shown, silent);
  assert.equal(message(restarted.checkpoint, "x")?.subagentRunId, "s1");
  for (const stream of [[...closed, ...text("x", "y", { subagentRunId: "s2" })],
    [...closed, snap({ id: "x", role: "assistant", content: "private", subagentRunId: "s2" })]]) {
    const other = reduce(stream);
    assert.match(other.error?.message ?? "", /another owner/);
    assert.equal(JSON.stringify(other.shown).includes("private"), false);
  }
  const reasoning = reduce([live, { type: "REASONING_MESSAGE_START", messageId: "g", ...child }, snap(),
    { type: "REASONING_MESSAGE_CONTENT", messageId: "g", delta: "thought" }, { type: "REASONING_MESSAGE_END", messageId: "g" },
    finished]);
  assert.deepEqual(message(reasoning.checkpoint, "g"), { id: "g", role: "reasoning", content: "thought", subagentRunId: "s1" });
});

test("historical replay with an empty checkpoint keeps suffixes appended to snapshot-created messages", () => {
  const history = [{ type: "RUN_STARTED", threadId: "t1", runId: "r0" },
    { type: "MESSAGES_SNAPSHOT", messages: [{ id: "m", role: "assistant", content: "base" },
      { id: "g", role: "reasoning", content: "think" }, { id: "h", role: "assistant", toolCalls: [{ id: "c", type: "function",
        function: { name: "f", arguments: "{" } }] }] },
    ...text("m", " suffix"),
    { type: "REASONING_MESSAGE_START", messageId: "g" }, { type: "REASONING_MESSAGE_CONTENT", messageId: "g", delta: " more" },
    { type: "REASONING_MESSAGE_END", messageId: "g" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r0" }];
  const first = reduce(history, { checkpoint: emptyCheckpoint("t1") });
  assert.equal(first.error, undefined);
  assert.equal(message(first.checkpoint, "m")?.content, "base suffix");
  assert.equal(message(first.checkpoint, "g")?.content, "think more");
  const again = reduce(history, { checkpoint: first.checkpoint });
  assert.equal(again.error, undefined);
  assert.equal(message(again.checkpoint, "m")?.content, "base suffix");
  assert.equal(message(again.checkpoint, "g")?.content, "think more");
  const openCall = [{ type: "RUN_STARTED", threadId: "t1", runId: "r0" },
    { type: "TOOL_CALL_START", toolCallId: "c", toolCallName: "f", parentMessageId: "h" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c", delta: "{" },
    { type: "MESSAGES_SNAPSHOT", messages: [{ id: "h", role: "assistant", toolCalls: [{ id: "c", type: "function",
      function: { name: "f", arguments: "{" } }] }] },
    { type: "TOOL_CALL_ARGS", toolCallId: "c", delta: "}" }, { type: "TOOL_CALL_END", toolCallId: "c" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r0" }];
  const call = (checkpoint: AguiCheckpoint) => ((message(checkpoint, "h")?.toolCalls as Json[])[0]?.function as Json).arguments;
  const once = reduce(openCall, { checkpoint: emptyCheckpoint("t1") }).checkpoint;
  assert.equal(call(once), "{}");
  assert.equal(call(reduce(openCall, { checkpoint: once }).checkpoint), "{}");
});

test("a delivered ID removed and restored by snapshots gets a fresh offset: a reopen sends only the new suffix", () => {
  const reopen = [...text("m", " suffix"), finished];
  const within = reduce([live, ...text("m", "yes"), snap(), snap({ id: "m", role: "assistant", content: "completely replaced" }),
    ...reopen]);
  assert.deepEqual(within.shown, [started, reply("yes"), reply(" suffix"), done()]);
  assert.equal(within.checkpoint.delivered.m, "completely replaced suffix".length);
  const first = reduce([live, ...text("m", "yes"), finished]).checkpoint;
  const later = reduce([{ ...live, runId: "r2" }, snap(), snap({ id: "m", role: "assistant", content: "completely replaced" }),
    ...text("m", " suffix"), { ...finished, runId: "r2" }], { runId: "r2", checkpoint: first });
  assert.deepEqual(later.shown, [started, reply(" suffix"), done()]);
  const recreated = reduce([live, ...text("m", "yes"), { type: "REASONING_START", messageId: "z" },
    { type: "REASONING_END", messageId: "z" }, { type: "TEXT_MESSAGE_START", messageId: "m" }, snap(),
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: " suffix" }, { type: "TEXT_MESSAGE_END", messageId: "m" }, finished]);
  assert.deepEqual(recreated.shown, [started, reply("yes"), reply(" suffix"), done()]);
});

test("a shorter snapshot recovers a truncated open message, reasoning message or tool call; an oversized one stays capped", () => {
  const result = reduce([live,
    { type: "TEXT_MESSAGE_START", messageId: "m" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "x".repeat(TEXT_LIMIT + 1) },
    { type: "REASONING_MESSAGE_START", messageId: "g" },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "g", delta: "x".repeat(TEXT_LIMIT + 1) },
    { type: "TOOL_CALL_START", toolCallId: "c", toolCallName: "f", parentMessageId: "h" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c", delta: "a".repeat(ARGS_LIMIT + 1) },
    snap({ id: "m", role: "assistant", content: "new" }, { id: "g", role: "reasoning", content: "new" },
      { id: "h", role: "assistant", toolCalls: [{ id: "c", type: "function", function: { name: "f", arguments: "new" } }] }),
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: " suffix" },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "g", delta: " suffix" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c", delta: " suffix" },
    { type: "TEXT_MESSAGE_END", messageId: "m" }, { type: "REASONING_MESSAGE_END", messageId: "g" },
    { type: "TOOL_CALL_END", toolCallId: "c" }, { type: "TOOL_CALL_RESULT", messageId: "r", toolCallId: "c", content: "" },
    finished]);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.shown, [started, tool(row("c"), "f", "running"), tool(row("c"), "f", "done"), reply("new suffix"),
    done()]);
  assert.equal(message(result.checkpoint, "g")?.content, "new suffix");
  assert.equal((((message(result.checkpoint, "h")?.toolCalls as Json[])[0] as Json).function as Json).arguments, "new suffix");
  const oversized = reduce([live, { type: "TEXT_MESSAGE_START", messageId: "m" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "x".repeat(TEXT_LIMIT + 1) },
    snap({ id: "m", role: "assistant", content: "y".repeat(TEXT_LIMIT + 10) }),
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "z" }, { type: "TEXT_MESSAGE_END", messageId: "m" }, finished]);
  const capped = message(oversized.checkpoint, "m")?.content as string;
  assert.equal(Buffer.byteLength(capped), TEXT_LIMIT);
  assert.ok(capped.startsWith("y") && capped.endsWith(TRUNCATED));
});

test("version handling: absent proceeds silently, unparseable warns once per agent", () => {
  const once = new Set<string>();
  const stream = (version: unknown) => [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1", ...(version !== undefined && { protocolVersion: version }) },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1", result: "ok" },
  ];
  assert.deepEqual(reduce(stream(undefined), { once }).warns, []);
  assert.deepEqual(reduce(stream("2.0"), { once }).warns, ["the agent declares an unsupported version; processing as AG-UI 1.0"]);
  assert.deepEqual(reduce(stream("banana"), { once }).warns, []);
  assert.deepEqual(reduce(stream(1), { once }).shown, [invalid]);
});

test("text over the limit is truncated with a marker", () => {
  const big = "x".repeat(TEXT_LIMIT);
  const result = reduce([
    { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "TEXT_MESSAGE_START", messageId: "m1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: big },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "more" },
    { type: "TEXT_MESSAGE_END", messageId: "m1" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1" },
  ]);
  const text = (result.shown[1] as { text: string }).text;
  assert.ok(text.endsWith(TRUNCATED));
  assert.equal(Buffer.byteLength(text), TEXT_LIMIT);
  assert.equal(result.warns.length, 1);
});

test("tool arguments over 64 KiB are truncated and warned; encrypted reasoning over 64 KiB is fatal", () => {
  const head = [{ type: "RUN_STARTED", threadId: "t1", runId: "r1" }, { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "x" }];
  const args = reduce([...head, { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: "a".repeat(64 * 1024 + 1) },
    { type: "TOOL_CALL_END", toolCallId: "c1" }, { type: "TOOL_CALL_RESULT", messageId: "r", toolCallId: "c1", content: "" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1", result: "ok" }]);
  assert.equal(args.error, undefined);
  assert.deepEqual(args.warns, ["tool arguments over 65536 bytes were truncated"]);
  const encrypted = reduce([...head, { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId: "c1", encryptedValue: "e".repeat(64 * 1024 + 1) }]);
  assert.equal(encrypted.shown.at(-1)?.kind, "fail");
  assert.match(encrypted.error?.message ?? "", /encrypted/);
});

test("state over the cap is fatal for a snapshot and rolled back for a growing delta", () => {
  const head = { type: "RUN_STARTED", threadId: "t1", runId: "r1" };
  const big = reduce([head, { type: "STATE_SNAPSHOT", snapshot: { s: "x".repeat(STATE_LIMIT) } }]);
  assert.match(big.error?.message ?? "", /STATE_SNAPSHOT/);
  const copies = Array.from({ length: 12 }, (_, i) => ({ op: "copy", from: "/a", path: "/a" + i }));
  const result = reduce([head, { type: "STATE_SNAPSHOT", snapshot: { a: "y".repeat(32 * 1024) } },
    { type: "STATE_DELTA", delta: copies }, { type: "RUN_FINISHED", threadId: "t1", runId: "r1", result: "ok" }]);
  assert.equal(result.error, undefined);
  assert.deepEqual(Object.keys(result.checkpoint.state as Json), ["a"]);
  assert.deepEqual(result.warns, ["rolled back an inapplicable STATE_DELTA"]);
});

test("a copy over an equal-sized member of a document at its cap applies", () => {
  const doc = { a: "x".repeat(100), b: "y".repeat(100) };
  const result = applyPatch(doc, [{ op: "copy", from: "/a", path: "/b" }], JSON.stringify(doc).length);
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.value, { a: "x".repeat(100), b: "x".repeat(100) });
});

test("at the document cap, remove then copy of an equal-sized member applies as a size-neutral patch", () => {
  const doc = { a: "x".repeat(100), b: "y".repeat(100) };
  const result = applyPatch(doc, [{ op: "remove", path: "/b" }, { op: "copy", from: "/a", path: "/b" }],
    JSON.stringify(doc).length);
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.value, { a: "x".repeat(100), b: "x".repeat(100) });
});

test("a removal credits the member's key, colon and comma: remove then copy into the freed room applies", () => {
  const doc = { long_property_name: 0, a: "1234567890" };
  const ops = [{ op: "remove", path: "/long_property_name" }, { op: "copy", from: "/a", path: "/b" }];
  assert.equal(JSON.stringify(doc).length, 41);
  const result = applyPatch(doc, ops, 41);
  assert.equal(result.rolledBack, false);
  assert.deepEqual(result.value, { a: "1234567890", b: "1234567890" });
  assert.equal(JSON.stringify(result.value).length, 35);
  const key = "k".repeat(1000);
  const pad = "z".repeat(STATE_LIMIT - JSON.stringify({ [key]: 0, a: "1234567890", pad: "" }).length);
  const big = { [key]: 0, a: "1234567890", pad };
  assert.equal(JSON.stringify(big).length, STATE_LIMIT);
  const state = reduce([live, { type: "STATE_SNAPSHOT", snapshot: big },
    { type: "STATE_DELTA", delta: [{ op: "remove", path: "/" + key }, { op: "copy", from: "/a", path: "/b" }] },
    { ...finished, result: "ok" }]);
  assert.deepEqual(state.warns, []);
  assert.deepEqual(state.checkpoint.state, { a: "1234567890", pad, b: "1234567890" });
});

test("patch size accounting is exact: at the largest checked size a patch applies, one byte lower it rolls back", () => {
  const rand = random(4242);
  const pick = (n: number) => Math.floor(rand() * n);
  const keys = ["a", "bb", "q\"t", "é", "~1", "/", "long_key_name"];
  const value = (depth: number): unknown => {
    switch (pick(depth > 2 ? 4 : 6)) {
      case 0: return pick(1000);
      case 1: return "s".repeat(pick(12)) + (pick(2) ? "é\n" : "");
      case 2: return pick(2) ? null : true;
      case 3: return "";
      case 4: return Array.from({ length: pick(4) }, () => value(depth + 1));
      default: return Object.fromEntries(Array.from({ length: pick(4) }, () => [keys[pick(keys.length)], value(depth + 1)]));
    }
  };
  const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
  const paths = (doc: unknown, prefix = ""): string[] => {
    const own = Array.isArray(doc) ? doc.map((_, i) => String(i))
      : doc !== null && typeof doc === "object" ? Object.keys(doc) : [];
    return own.flatMap((key) => [prefix + "/" + escape(key), ...paths((doc as Json)[key], prefix + "/" + escape(key))]);
  };
  const size = (doc: unknown) => Buffer.byteLength(JSON.stringify(doc));
  let checked = 0;
  for (let n = 0; n < 600; n++) {
    const initial = { a: value(0), long_key_name: value(0), list: [value(1), value(1)] };
    let doc: unknown = initial;
    const ops: Json[] = [];
    let copied = 0;
    for (let i = 0, count = 1 + pick(6); i < count; i++) {
      const existing = paths(doc);
      if (!existing.length) break;
      const path = existing[pick(existing.length)] as string;
      const parent = path.slice(0, path.lastIndexOf("/"));
      const target = pick(3) ? parent + "/" + ["-", "0", escape(keys[pick(keys.length)] as string)][pick(3)] : path;
      const op = [{ op: "remove", path }, { op: "replace", path, value: value(1) }, { op: "add", path: target, value: value(1) },
        { op: "copy", from: path, path: target }, { op: "move", from: path, path: target }][pick(5)] as Json;
      const step = applyPatch(doc, [op], 1 << 20);
      if (step.rolledBack) continue;
      ops.push(op);
      doc = step.value;
      if (op.op === "copy") copied = Math.max(copied, size(doc));
    }
    if (copied < size(doc)) continue;
    const fits = applyPatch(initial, ops, copied);
    assert.equal(fits.rolledBack, false, JSON.stringify({ initial, ops }));
    assert.deepEqual(fits.value, doc);
    assert.equal(applyPatch(initial, ops, copied - 1).rolledBack, true, JSON.stringify({ initial, ops }));
    checked++;
  }
  assert.ok(checked > 50, String(checked));
});

test("RFC 6902 operations", () => {
  const doc = { foo: ["bar", "baz"], obj: { k: 1 } };
  const ok = (ops: unknown[], expected: unknown) => {
    const result = applyPatch(doc, ops, 1 << 20);
    assert.equal(result.rolledBack, false, JSON.stringify(ops));
    assert.deepEqual(result.value, expected);
  };
  ok([{ op: "add", path: "/foo/1", value: "qux" }], { foo: ["bar", "qux", "baz"], obj: { k: 1 } });
  ok([{ op: "remove", path: "/foo/0" }], { foo: ["baz"], obj: { k: 1 } });
  ok([{ op: "replace", path: "", value: [1] }], [1]);
  ok([{ op: "move", from: "/obj/k", path: "/k" }], { foo: ["bar", "baz"], obj: {}, k: 1 });
  ok([{ op: "copy", from: "/obj", path: "/foo/-" }], { foo: ["bar", "baz", { k: 1 }], obj: { k: 1 } });
  ok([{ op: "test", path: "/foo", value: ["bar", "baz"] }], doc);
  for (const ops of [
    [{ op: "remove", path: "/nope" }],
    [{ op: "replace", path: "/foo/2", value: 1 }],
    [{ op: "add", path: "/foo/01", value: 1 }],
    [{ op: "add", path: "/missing/x", value: 1 }],
    [{ op: "move", from: "/obj", path: "/obj/inner" }],
    [{ op: "remove", path: "" }],
    [{ op: "test", path: "/obj", value: { k: 2 } }],
  ]) {
    const result = applyPatch(doc, ops, 1 << 20);
    assert.equal(result.rolledBack, true, JSON.stringify(ops));
    assert.equal(result.value, doc);
  }
  assert.deepEqual(doc, { foo: ["bar", "baz"], obj: { k: 1 } });
  for (const ops of [{}, [1], [{ op: "add", path: "foo", value: 1 }], [{ op: "copy", path: "/x" }],
    [{ op: "replace", path: "/x" }], [{ op: "add", path: "/~2", value: 1 }], [{ op: "add", path: "/constructor", value: 1 }],
    [{ op: "add", path: "/a/prototype", value: 1 }], [{ op: "move", from: "/__proto__", path: "/x" }]]) {
    assert.throws(() => applyPatch(doc, ops, 1 << 20), AguiProtocolError, JSON.stringify(ops));
  }
  assert.deepEqual(applyPatch(doc, [{ op: "frobnicate" }, { op: "add", path: "/n", value: 1 }], 1 << 20).dropped, ["frobnicate"]);
});

test("the reducer leaves the prior checkpoint untouched and refuses events after the end", () => {
  const prior = withUser();
  const frozen = structuredClone(prior);
  const reducer = createAguiRun({ ...base, checkpoint: prior });
  for (const event of events("reopen-after-flush")) reducer.push(event);
  reducer.end("eof");
  assert.deepEqual(prior, frozen);
  assert.throws(() => reducer.push({ type: "RUN_STARTED", threadId: "t1", runId: "r1" }), AguiProtocolError);
  assert.deepEqual(reducer.end("eof"), []);
  assert.throws(() => createAguiRun({ ...base, checkpoint: emptyCheckpoint("other") }), AguiProtocolError);
});

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function validStream(rand: () => number): Json[] {
  const pick = (n: number) => Math.floor(rand() * n);
  const items: Json[][] = [];
  const count = 1 + pick(7);
  for (let i = 0; i < count; i++) {
    const lane = pick(3) === 0 ? { subagentRunId: "s" + i } : {};
    const deltas = (make: (delta: string) => Json) => Array.from({ length: pick(3) }, (_, n) => make("d" + n + " "));
    switch (pick(6)) {
      case 0:
        items.push([{ type: "TEXT_MESSAGE_START", messageId: "m" + i, ...lane },
          ...deltas((delta) => ({ type: "TEXT_MESSAGE_CONTENT", messageId: "m" + i, delta, ...lane })),
          { type: "TEXT_MESSAGE_END", messageId: "m" + i, ...lane }]);
        break;
      case 1:
        items.push([{ type: "TOOL_CALL_START", toolCallId: "c" + i, toolCallName: "t" + i, ...lane },
          ...deltas((delta) => ({ type: "TOOL_CALL_ARGS", toolCallId: "c" + i, delta, ...lane })),
          { type: "TOOL_CALL_END", toolCallId: "c" + i, ...lane },
          ...(pick(2) ? [{ type: "TOOL_CALL_RESULT", messageId: "r" + i, toolCallId: "c" + i, content: "ok" }] : [])]);
        break;
      case 2:
        items.push([{ type: "REASONING_START", messageId: "g" + i }, { type: "REASONING_MESSAGE_START", messageId: "g" + i, role: "reasoning" },
          ...deltas((delta) => ({ type: "REASONING_MESSAGE_CONTENT", messageId: "g" + i, delta })),
          { type: "REASONING_MESSAGE_END", messageId: "g" + i }, { type: "REASONING_END", messageId: "g" + i }]);
        break;
      case 3:
        items.push([{ type: "STEP_STARTED", stepName: "step" + i }, { type: "STEP_FINISHED", stepName: "step" + i }]);
        break;
      case 4:
        items.push([{ type: "SUBAGENT_STARTED", subagentRunId: "sub" + i, name: "n" + i },
          pick(2) ? { type: "SUBAGENT_FINISHED", subagentRunId: "sub" + i } : { type: "SUBAGENT_ERROR", subagentRunId: "sub" + i }]);
        break;
      default:
        items.push([{ type: "STATE_DELTA", delta: [{ op: "add", path: "/k" + i, value: i }] }]);
    }
  }
  const body: Json[] = [];
  while (items.some((item) => item.length)) {
    const open = items.filter((item) => item.length);
    body.push(open[pick(open.length)]?.shift() as Json);
  }
  return [{ type: "RUN_STARTED", threadId: "t1", runId: "r1" }, { type: "STATE_SNAPSHOT", snapshot: {} }, ...body,
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1" }];
}

const STARTS = new Set(["TEXT_MESSAGE_START", "TOOL_CALL_START", "REASONING_START", "REASONING_MESSAGE_START", "STEP_STARTED",
  "SUBAGENT_STARTED"]);
const ENDS = new Set(["TEXT_MESSAGE_END", "TOOL_CALL_END", "REASONING_END", "REASONING_MESSAGE_END", "STEP_FINISHED",
  "SUBAGENT_FINISHED", "SUBAGENT_ERROR"]);
const ID_FIELDS = ["messageId", "toolCallId", "subagentRunId", "runId", "threadId"];

type Mutation = (stream: Json[], pick: (n: number) => number) => Json[] | undefined;
const fatalMutations: Record<string, Mutation> = {
  "a dropped start": (stream, pick) => {
    const at = stream.map((event, i) => STARTS.has(event.type as string) ? i : -1).filter((i) => i >= 0);
    if (!at.length) return undefined;
    const drop = at[pick(at.length)];
    return stream.filter((_, i) => i !== drop);
  },
  "a duplicated end": (stream, pick) => {
    const at = stream.map((event, i) => ENDS.has(event.type as string) ? i : -1).filter((i) => i >= 0);
    if (!at.length) return undefined;
    const dup = at[pick(at.length)] as number;
    return [...stream.slice(0, dup + 1), stream[dup] as Json, ...stream.slice(dup + 1)];
  },
  "an event after close": (stream) => [...stream, { type: "TEXT_MESSAGE_START", messageId: "late" }],
  "an owner mismatch": (stream, pick) => {
    const copy = structuredClone(stream);
    const last = copy.at(-1) as Json;
    if (pick(2)) last.runId = "other";
    else last.threadId = "other";
    return copy;
  },
  "a wrongly typed id": (stream, pick) => {
    const copy = structuredClone(stream);
    const at = copy.map((event, i) => ID_FIELDS.some((field) => field in event) ? i : -1).filter((i) => i >= 0);
    const event = copy[at[pick(at.length)] as number] as Json;
    const field = ID_FIELDS.find((name) => name in event) as string;
    event[field] = pick(2) ? 42 : null;
    return copy;
  },
};
const strippedMutations: Record<string, Mutation> = {
  "an unknown field": (stream, pick) => {
    const copy = structuredClone(stream);
    (copy[1 + pick(copy.length - 1)] as Json).zzFuture = { any: "thing" };
    return copy;
  },
  "an unknown type": (stream, pick) => {
    const at = 1 + pick(stream.length - 1);
    return [...stream.slice(0, at), { type: "FUTURE_EVENT", payload: 1 }, ...stream.slice(at)];
  },
};

test("conformance: seeded valid streams reduce without error and mutations are fatal or stripped", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const rand = random(seed);
    const pick = (n: number) => Math.floor(rand() * n);
    const stream = validStream(rand);
    const clean = reduce(stream);
    assert.equal(clean.error, undefined, "seed " + seed + ": " + clean.error?.message);
    assert.equal(clean.shown.at(-1)?.kind, "done", "seed " + seed);
    for (const [name, mutate] of Object.entries(fatalMutations)) {
      const mutated = mutate(stream, pick);
      if (!mutated) continue;
      const result = reduce(mutated);
      assert.ok(result.error instanceof AguiProtocolError, "seed " + seed + ": " + name);
      assert.deepEqual(result.shown.at(-1), invalid, "seed " + seed + ": " + name);
    }
    for (const [name, mutate] of Object.entries(strippedMutations)) {
      const result = reduce(mutate(stream, pick) as Json[]);
      assert.equal(result.error, undefined, "seed " + seed + ": " + name);
      assert.deepEqual(result.shown, clean.shown, "seed " + seed + ": " + name);
      assert.ok(result.warns.length > clean.warns.length, "seed " + seed + ": " + name);
    }
  }
});

test("fuzz: arbitrary values throw only the reducer's own error type", () => {
  const types = ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
    "TEXT_MESSAGE_CHUNK", "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_CHUNK", "TOOL_CALL_RESULT",
    "REASONING_START", "REASONING_MESSAGE_CHUNK", "REASONING_ENCRYPTED_VALUE", "STATE_SNAPSHOT", "STATE_DELTA",
    "MESSAGES_SNAPSHOT", "ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA", "SUBAGENT_STARTED", "SUBAGENT_FINISHED", "STEP_FINISHED"];
  const fields = ["threadId", "runId", "messageId", "toolCallId", "toolCallName", "delta", "role", "content", "messages",
    "snapshot", "patch", "subtype", "entityId", "encryptedValue", "outcome", "subagentRunId", "stepName", "activityType"];
  for (let seed = 1; seed <= 300; seed++) {
    const rand = random(seed * 7919);
    const pick = (n: number) => Math.floor(rand() * n);
    const value = (depth = 0): unknown => {
      switch (pick(depth > 2 ? 5 : 8)) {
        case 0: return "t1";
        case 1: return "r1";
        case 2: return pick(2) ? "m" + pick(3) : "";
        case 3: return pick(10);
        case 4: return null;
        case 5: return Array.from({ length: pick(3) }, () => value(depth + 1));
        case 6: return { op: ["add", "remove", "copy", "move", "x"][pick(5)], path: ["", "/a", "/__proto__", "/a/0"][pick(4)],
          from: "/a", value: value(depth + 1), id: "m" + pick(3), role: ["user", "assistant", "tool", "activity"][pick(4)] };
        default: return { type: ["interrupt", "cancelled", "success"][pick(3)], interrupts: value(depth + 1) };
      }
    };
    const reducer = createAguiRun({ ...base, checkpoint: withUser() });
    const stream: unknown[] = [{ type: "RUN_STARTED", threadId: "t1", runId: "r1" }];
    for (let i = 0; i < 30; i++) {
      const event: Json = { type: types[pick(types.length)] };
      for (let f = 0; f < 4; f++) event[fields[pick(fields.length)] as string] = value();
      stream.push(pick(20) ? event : value());
    }
    for (const event of stream) {
      try {
        reducer.push(event);
      } catch (error) {
        assert.ok(error instanceof AguiProtocolError, "seed " + seed + ": " + String(error));
        assert.notEqual(error.message, "the reducer could not process an event", "seed " + seed);
        break;
      }
    }
    for (const effect of reducer.end("eof")) assert.ok(typeof effect.kind === "string");
  }
});
