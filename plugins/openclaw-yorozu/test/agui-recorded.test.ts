import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createAguiClient, createSseParser, type AguiEvent } from "../src/agui-client.ts";
import {
  createAguiRun, emptyCheckpoint, reduceAgui, type AguiCheckpoint, type AguiEffect, type AguiRunOptions,
} from "../src/agui-events.ts";
import { fakeAgui, fixture, fixtureDir } from "./agui-server.ts";

const runOne = "recorded/langgraph-interrupt-run1";
const runTwo = "recorded/langgraph-interrupt-run2";
const pydantic = "recorded/pydantic-ai-tool-call";
const recordings = [runOne, runTwo, pydantic];

const lgAsk = "Send the weekly report.";
const lgDraft = "I can run that for you. I need your approval before I send it.";
const lgDone = "Approved. The report has been sent.";
const lgInterrupt = {
  id: "interrupt-1",
  reason: "langgraph:interrupt",
  metadata: { langgraph: { raw: { question: "Send the report to the team?", options: ["yes", "no"] }, ns: null,
    resumable: null, when: null } },
};

const events = (name: string) => createSseParser().push(new TextEncoder().encode(fixture(name)));
const started: AguiEffect = { kind: "started" };
const reply = (text: string): AguiEffect => ({ kind: "reply", text });
const done = (steps = 0): AguiEffect => ({ kind: "done", steps });
const row = (threadId: string, toolCallId: string) =>
  "agui:" + createHash("sha256").update(threadId + toolCallId).digest("hex").slice(0, 32);
const message = (checkpoint: AguiCheckpoint, id: string) => checkpoint.messages.find((entry) => entry.id === id);

function hosted(threadId: string, content: string): AguiCheckpoint {
  return { ...emptyCheckpoint(threadId), messages: [{ id: "u1", role: "user", content }], hostIds: ["u1"] };
}

function reduce(name: string, options: AguiRunOptions) {
  const result = reduceAgui(options, events(name));
  return {
    ...result,
    shown: result.effects.filter((effect) => effect.kind !== "warn"),
    warns: result.effects.flatMap((effect) => effect.kind === "warn" ? [effect.text] : []),
  };
}

const lgRunOne = () => reduce(runOne, { threadId: "t-lg-1", runId: "run-1", label: "Agent", checkpoint: hosted("t-lg-1", lgAsk) });

test("each recording parses with the client parser and reduces without a fatal error", () => {
  const options: Record<string, AguiRunOptions> = {
    [runOne]: { threadId: "t-lg-1", runId: "run-1", label: "Agent" },
    [runTwo]: { threadId: "t-lg-1", runId: "run-2", label: "Agent" },
    [pydantic]: { threadId: "t-pa-1", runId: "run-1", label: "Agent" },
  };
  for (const name of recordings) {
    const text = fixture(name);
    const parsed = events(name);
    assert.equal(parsed.length, text.match(/^data: /gm)?.length, name);
    assert.equal(parsed[0]?.type, "RUN_STARTED", name);
    assert.equal(parsed.at(-1)?.type, "RUN_FINISHED", name);
    const result = reduce(name, options[name] as AguiRunOptions);
    assert.equal(result.error, undefined, name);
    assert.deepEqual(result.warns, [], name);
    assert.equal(result.shown.some((effect) => effect.kind === "fail"), false, name);
  }
});

test("LangGraph run 1 delivers its reply once and arms the recorded interrupt", () => {
  const { shown, checkpoint } = lgRunOne();
  assert.deepEqual(shown, [started, reply(lgDraft), { kind: "interrupt", interrupts: [lgInterrupt] }, done(2)]);
  assert.deepEqual(checkpoint.interrupts, [lgInterrupt]);
  assert.deepEqual(checkpoint.pendingToolCallIds, []);
  assert.deepEqual(checkpoint.delivered, { "msg-1": lgDraft.length });
  assert.deepEqual(checkpoint.messages.map((entry) => entry.id), ["u1", "msg-1"]);
});

test("LangGraph run 2 resumes from run 1 and delivers only the new reply despite the repeated snapshot", () => {
  const { shown, warns, checkpoint } = reduce(runTwo,
    { threadId: "t-lg-1", runId: "run-2", label: "Agent", checkpoint: lgRunOne().checkpoint });
  assert.deepEqual(shown, [started, reply(lgDone), done(2)]);
  assert.deepEqual(warns, []);
  assert.deepEqual(checkpoint.interrupts, []);
  assert.deepEqual(checkpoint.pendingToolCallIds, []);
  assert.deepEqual(checkpoint.delivered, { "msg-1": lgDraft.length, "msg-2": lgDone.length });
  assert.deepEqual(checkpoint.messages.map((entry) => entry.id), ["u1", "msg-1", "msg-2"]);
  assert.equal(message(checkpoint, "msg-1")?.content, lgDraft);
});

test("Pydantic AI delivers both texts in order around one answered tool call", () => {
  const { shown, checkpoint } = reduce(pydantic,
    { threadId: "t-pa-1", runId: "run-1", label: "Agent", checkpoint: hosted("t-pa-1", "What is the weather in Tokyo?") });
  const call = row("t-pa-1", "call-1");
  assert.deepEqual(shown, [started, reply("Let me check the weather. "),
    { kind: "tool", callId: call, name: "get_weather", status: "running" },
    { kind: "tool", callId: call, name: "get_weather", status: "done" },
    reply("It is 18 degrees and clear in Tokyo."), done()]);
  assert.deepEqual(message(checkpoint, "msg-1")?.toolCalls,
    [{ id: "call-1", type: "function", function: { name: "get_weather", arguments: '{"city": "Tokyo"}' } }]);
  assert.deepEqual(message(checkpoint, "msg-2"), { id: "msg-2", role: "tool", toolCallId: "call-1", content: "Tokyo: 18C, clear" });
  assert.equal(message(checkpoint, "msg-3")?.content, "It is 18 degrees and clear in Tokyo.");
  assert.deepEqual(checkpoint.messages.map((entry) => entry.id), ["u1", "msg-1", "msg-2", "msg-3"]);
  assert.deepEqual(checkpoint.interrupts, []);
});

test("the LangGraph pair served over HTTP runs through the client and the reducer", { timeout: 5000 }, async (t) => {
  const server = await fakeAgui(t, [
    { path: "/agent", reply: { fixture: runOne } },
    { path: "/agent", reply: { fixture: runTwo } },
  ]);
  const client = createAguiClient({ url: server.url }, { headersMs: 2000, idleMs: 2000, capMs: 4000, closeMs: 1000 });
  const base = { threadId: "t-lg-1", state: {}, tools: [], context: [], forwardedProps: {},
    messages: [{ id: "u1", role: "user", content: lgAsk }] };
  const drive = async (name: string, input: Record<string, unknown>, checkpoint: AguiCheckpoint) => {
    const reducer = createAguiRun({ threadId: "t-lg-1", runId: input.runId as string, label: "Agent", checkpoint });
    const received: AguiEvent[] = [];
    const effects: AguiEffect[] = [];
    for await (const event of client.run(input)) {
      received.push(event);
      effects.push(...reducer.push(event));
    }
    effects.push(...reducer.end("eof"));
    assert.deepEqual(received, events(name));
    return { effects, checkpoint: reducer.checkpoint() };
  };
  const first = await drive(runOne, { ...base, runId: "run-1" }, hosted("t-lg-1", lgAsk));
  assert.deepEqual(first.effects, [started, reply(lgDraft), { kind: "interrupt", interrupts: [lgInterrupt] }, done(2)]);
  const resume = [{ interruptId: "interrupt-1", status: "resolved", payload: "yes" }];
  const second = await drive(runTwo, { ...base, runId: "run-2", resume }, first.checkpoint);
  assert.deepEqual(second.effects, [started, reply(lgDone), done(2)]);
  assert.deepEqual(second.checkpoint.interrupts, []);
  assert.deepEqual(JSON.parse((await server.request(2)).body.toString("utf8")).resume, resume);
});

test("the fixture README describes the recordings with every recorded version", () => {
  const readme = readFileSync(new URL("README.md", fixtureDir), "utf8");
  const provenance = readFileSync(new URL("recorded/provenance.txt", fixtureDir), "utf8");
  assert.equal(readme.includes("Recorded: missing"), false);
  const versions = [...provenance.matchAll(/([A-Za-z][\w-]*) (\d+\.\d+\.\d+)/g)].map((match) => match[0]);
  assert.ok(versions.length >= 8, versions.join(", "));
  for (const version of versions) assert.ok(readme.toLowerCase().includes(version.toLowerCase()), version);
  assert.ok(readme.includes(provenance.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "no date"));
  for (const name of recordings) assert.ok(readme.includes(name.split("/")[1] + ".sse"), name);
});
