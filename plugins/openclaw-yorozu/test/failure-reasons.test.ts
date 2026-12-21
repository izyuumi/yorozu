import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import type { Event, PeerInfo } from "../src/envelope.ts";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";

const stub = new URL("./genui-host.js", import.meta.url).href;
const moduleUrl = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const attachments = moduleUrl(`
  import { host } from ${JSON.stringify(stub)};
  export * from ${JSON.stringify(stub)};
  export const uploadedFiles = async () => { if (host.prerun) throw host.prerun; return []; };
`);
const relay = moduleUrl(`
  export * from ${JSON.stringify(stub)};
  export const activityTurn = () => {};
`);
const retry = new URL("../src/retry.ts?failures", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./retry.js") return next(retry, context);
  if (context.parentURL === new URL("../src/conversation.ts", import.meta.url).href) {
    if (specifier === "./attachments.js") return { url: attachments, shortCircuit: true };
    if (specifier === "./relay.js") return { url: relay, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { externalTurn, handleMessage } = await import("../src/conversation.ts");
const { browserOutput, downgrade } = await import("../src/hub.ts");
const { FAILURE_REASONS, PEER_INFO } = await import("../src/envelope.ts");
const { failureReason } = await import("../src/failures.ts");

const DB_DAMAGED =
  "Caused by: SQLite integrity_check failed for /…/openclaw-agent.sqlite: malformed inverted index for FTS5 table main.session_transcript_fts";
const SIGNIN_EXPIRED =
  "Couldn't sign in to openai. Your saved login looks expired or no longer works. Run `openclaw models auth login --provider openai` or `openclaw configure`. | OAuth token refresh failed for openai: OAuth refresh call \"refreshOAuthCredential(openai)\" exceeded hard timeout (120000ms). Please try again or re-authenticate.";
const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1, log: { info() {}, warn() {} } } as never;
const message = () => ({ convId: randomUUID(), messageId: randomUUID(), text: "hi" });
const errors = () => host.sent.filter((event: Event) => event.kind === "error").map((event: Event) => event.data);

beforeEach(() => {
  host.sent.length = 0;
  host.run = undefined;
  (host as { prerun?: unknown }).prerun = undefined;
});

async function afterStart(error: unknown) {
  host.run = () => { throw error; };
  const m = message();
  await handleMessage(ctx, m, 5);
  return { m, sent: errors() };
}

async function beforeStart(error: unknown) {
  (host as { prerun?: unknown }).prerun = error;
  host.run = () => assert.fail("the agent must not run");
  const m = message();
  await handleMessage(ctx, m, 5);
  return { m, sent: errors() };
}

const cases: [string, unknown, Record<string, string>][] = [
  ["the recorded database damage", new Error(DB_DAMAGED), { reason: "host_db_damaged" }],
  ["the recorded expired sign-in", new Error(SIGNIN_EXPIRED), { reason: "signin_expired", provider: "openai" }],
  ["case and a typographic apostrophe", new Error("COULDN’T SIGN IN. RUN OPENCLAW MODELS AUTH LOGIN --PROVIDER Anthropic."), { reason: "signin_expired", provider: "anthropic" }],
  ["a hostile provider id", new Error("Couldn’t sign in. Run openclaw models auth login --provider $(rm -rf ~)"), { reason: "signin_expired" }],
  ["a sign-in failure with no login hint", new Error("Couldn't sign in to github.com"), {}],
  ["a shouted sign-in failure with no login hint", new Error("COULDN’T SIGN IN TO Anthropic."), {}],
  ["an expired login with no id", new Error("your saved login looks expired"), { reason: "signin_expired" }],
  ["SQLITE_CORRUPT in the code", Object.assign(new Error("query failed"), { code: "SQLITE_CORRUPT" }), { reason: "host_db_damaged" }],
  ["a disk image error", new Error("SQLite: database disk image is malformed"), { reason: "host_db_damaged" }],
  ["a malformed tool response", new Error("malformed response from database tool"), {}],
  ["a plain timeout", new Error("the model request timed out after 600s"), { reason: "timed_out" }],
  ["a timeout setting", new Error("exceeded timeout=3s"), {}],
  ["a timeoutMs identifier", new Error("timeoutMs must be a number"), {}],
  ["a reset connection", new Error("socket hang up: ECONNRESET"), { reason: "model_unavailable" }],
  ["an overloaded model", new Error("529 overloaded"), { reason: "model_unavailable" }],
  ["an unrecognised failure", new Error("tool crashed: unexpected token"), {}],
  ["an FTS5 syntax error", new Error("fts5: syntax error near \"AND\""), {}],
  ["malformed JSON", new Error("malformed JSON in tool arguments"), {}],
  ["a malformed request", new Error("400 malformed request"), {}],
  ["a uuid containing 429", new Error("no session 11111111-4290-4429-8429-111111114291"), {}],
];

for (const [label, error, tag] of cases) {
  test(`a started run that fails with ${label} sends ${tag.reason ?? "no reason"}`, async () => {
    const { m, sent } = await afterStart(error);
    assert.deepEqual(sent, [{ code: "run_failed", message: String(error).slice(0, 500), convId: m.convId, messageId: m.messageId, ...tag }]);
  });
}

const TOO_LARGE_TEXT =
  "Earlier attachments in this conversation exceeded the model's request limit. If the Yorozu attachment budget hook is not enabled, send /new to reset this conversation.";
const OPENCLAW_OVERFLOW = "⚠️ Context overflow — prompt too large for this model. Try a shorter message or a larger-context model.";
const tooLarge: [string, unknown, string][] = [
  ["an Anthropic prompt that is too long", new Error("400 invalid_request_error: prompt is too long: 215000 tokens > 200000 maximum"), "context_overflow"],
  ["an OpenAI context length error", new Error("This model's maximum context length is 128000 tokens"), "context_overflow"],
  ["a context_length_exceeded code", Object.assign(new Error("bad request"), { code: "context_length_exceeded" }), "context_overflow"],
  ["an exceeded context window", new Error("Your input exceeds the context window of this model"), "context_overflow"],
  ["an input that is too long", new Error("Input is too long for requested model."), "context_overflow"],
  ["an HTTP 413", new Error("413 status code (no body)"), "request_too_large"],
  ["a request_too_large type", new Error("{\"type\":\"error\",\"error\":{\"type\":\"request_too_large\"}}"), "request_too_large"],
  ["a request too large text", new Error("Request too large for model"), "request_too_large"],
  ["a payload too large text", new Error("Payload Too Large"), "request_too_large"],
  ["a maximum size text", new Error("Request exceeds the maximum size"), "request_too_large"],
  ["OpenClaw's context overflow text", new Error(OPENCLAW_OVERFLOW), "context_overflow"],
  ["a context_overflow code", Object.assign(new Error("model call failed"), { code: "context_overflow" }), "context_overflow"],
  ["a status-only 413", Object.assign(new Error("model call failed"), { status: 413 }), "request_too_large"],
  ["a statusCode-only 413", Object.assign(new Error("model call failed"), { statusCode: 413 }), "request_too_large"],
  ["an HTTP 413 line", new Error("upstream returned HTTP 413"), "request_too_large"],
  ["a context_window_exceeded code", Object.assign(new Error("model call failed"), { code: "context_window_exceeded" }), "context_overflow"],
  ["a context window exceeded text", new Error("Context window exceeded"), "context_overflow"],
  ["a prompt too long text", new Error("prompt too long"), "context_overflow"],
  ["an Anthropic context limit", new Error("400 invalid_request_error: input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000"), "context_overflow"],
  ["OpenClaw's Codex context window text", new Error("Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."), "context_overflow"],
  ["a status code 413 text", new Error("Request failed with status code 413"), "request_too_large"],
  ["a named error with a leading 413", Object.assign(new Error("413 Request Entity Too Large"), { name: "APIError" }), "request_too_large"],
  ["OpenClaw's request failed 413 text", new Error("⚠️ Request failed: 413 status code (no body)"), "request_too_large"],
  ["a context that goes over the context window", new Error("the conversation went over the context window"), "context_overflow"],
];

const notTooLarge: [string, unknown, Record<string, string>][] = [
  ["an invalid contextLength parameter", new Error("invalid contextLength parameter"), {}],
  ["a context window setting", new Error("contextWindow must be a positive integer"), {}],
  ["a 503 that retries after 413 seconds", new Error("503 service unavailable, retry after 413 seconds"), { reason: "model_unavailable" }],
  ["a 503 with a Retry-After of 413", new Error("503 service unavailable, Retry-After: 413"), { reason: "model_unavailable" }],
  ["a prompt that is not too long", new Error("prompt longer than expected"), {}],
  ["a context limit setting", new Error("context limit must be set"), {}],
  ["a 413 inside an id", new Error("no session 11111111-4130-4413-8413-111111114131"), {}],
  ["a status that is not 413", Object.assign(new Error("model call failed"), { status: 400 }), {}],
  ["a 503 with a request id of 413", new Error("503 Service Unavailable; request id: 413"), { reason: "model_unavailable" }],
  ["a labelled count of 413", new Error("upstream failed: retries: 413"), {}],
  ["a context window discovery failure", new Error("503 unable to discover model context window"), { reason: "model_unavailable" }],
  ["a word ending in over before a context window", new Error("could not recover context window size"), {}],
];

for (const [label, error, tag] of notTooLarge) {
  test(`a started run that fails with ${label} sends ${tag.reason ?? "no reason"} and no attachment hint`, async () => {
    const { m, sent } = await afterStart(error);
    assert.deepEqual(sent, [{ code: "run_failed", message: String(error).slice(0, 500), convId: m.convId, messageId: m.messageId, ...tag }]);
  });
}

test("OpenClaw's context overflow error reply carries the attachment hint", async () => {
  const replies = async (payload: Record<string, unknown>) => {
    host.sent.length = 0;
    host.run = async (deliver: (payload: unknown, info: { kind: string }) => Promise<void>) => {
      await deliver(payload, { kind: "final" });
    };
    await handleMessage(ctx, message(), 5);
    return host.sent.filter((event: Event) => event.kind === "reply").map((event: Event) => (event.data as { text: string }).text);
  };
  assert.deepEqual(await replies({ text: OPENCLAW_OVERFLOW, isError: true }), [`${OPENCLAW_OVERFLOW}\n\n${TOO_LARGE_TEXT}`]);
  assert.deepEqual(await replies({ text: "⚠️ Request failed: 413 Payload Too Large", isError: true }), [`⚠️ Request failed: 413 Payload Too Large\n\n${TOO_LARGE_TEXT}`]);
  assert.deepEqual(await replies({ text: "⚠️ Request failed: 413 status code (no body)", isError: true }), [`⚠️ Request failed: 413 status code (no body)\n\n${TOO_LARGE_TEXT}`]);
  assert.deepEqual(await replies({ text: OPENCLAW_OVERFLOW }), [OPENCLAW_OVERFLOW]);
  assert.deepEqual(await replies({ text: "⚠️ Something else failed.", isError: true }), ["⚠️ Something else failed."]);
});

for (const [label, error, reason] of tooLarge) {
  test(`a started run that fails with ${label} sends ${reason} and the attachment hint`, async () => {
    for (const send of [afterStart, beforeStart]) {
      host.sent.length = 0;
      const { m, sent } = await send(error);
      assert.deepEqual(sent, [{ code: "run_failed", message: `${TOO_LARGE_TEXT} ${String(error)}`.slice(0, 500), convId: m.convId, messageId: m.messageId, reason }]);
    }
  });
}

const FIXED_OVERFLOW =
  "Context overflow: the system prompt, injected context, or tool definitions exceed the model's context window before chat history. Reduce plugin-provided system context or other fixed instructions (inspect /context detail), or use a larger-context model. Resetting the session will not shrink this context.";
const PENDING_OVERFLOW = "This message exceeds the model's context window on its own. Send a smaller message or use a larger-context model.";

for (const [label, text] of [["fixed instructions", FIXED_OVERFLOW], ["the current message alone", PENDING_OVERFLOW]]) {
  test(`an overflow OpenClaw blames on ${label} keeps its reason but gets no attachment hint`, async () => {
    for (const send of [afterStart, beforeStart]) {
      host.sent.length = 0;
      const error = new Error(text);
      const { m, sent } = await send(error);
      assert.deepEqual(sent, [{ code: "run_failed", message: String(error).slice(0, 500), convId: m.convId, messageId: m.messageId, reason: "context_overflow" }]);
    }
    host.sent.length = 0;
    (host as { prerun?: unknown }).prerun = undefined;
    host.run = async (deliver: (payload: unknown, info: { kind: string }) => Promise<void>) => {
      await deliver({ text: `⚠️ ${text}`, isError: true }, { kind: "final" });
    };
    await handleMessage(ctx, message(), 5);
    assert.deepEqual(host.sent.filter((event: Event) => event.kind === "reply").map((event: Event) => (event.data as { text: string }).text), [`⚠️ ${text}`]);
  });
}

test("existing reasons keep priority over size reasons", async () => {
  for (const [error, reason] of [
    ["the model request timed out: prompt is too long", "timed_out"],
    ["SQLite: database disk image is malformed (413)", "host_db_damaged"],
  ]) {
    host.sent.length = 0;
    const { sent } = await afterStart(new Error(error));
    assert.equal(sent[0]?.reason, reason);
    assert.equal(sent[0]?.message, `Error: ${error}`);
  }
});

test("size tagging stays linear on long runs of spaces and labels", () => {
  for (const text of [
    `status${" ".repeat(80_000)}x`,
    `status code${" ".repeat(80_000)}:${" ".repeat(80_000)}x`,
    `HTTP/1.1${" ".repeat(80_000)}x`,
    `${"a".repeat(80_000)}Error:${" ".repeat(80_000)}x`,
    `${"failed ".repeat(20_000)}x`,
    `${"over ".repeat(20_000)}x`,
    `${"\n".repeat(80_000)}x`,
  ]) {
    const t0 = performance.now();
    assert.deepEqual(failureReason(new Error(text)), {});
    const ms = performance.now() - t0;
    assert.ok(ms < 200, `took ${ms} ms`);
  }
});

test("a long size failure keeps the 500-character cut", async () => {
  const { sent } = await afterStart(new Error(`413 ${"x".repeat(600)}`));
  assert.equal(sent[0]?.message.length, 500);
  assert.ok(sent[0]?.message.startsWith(TOO_LARGE_TEXT));
});

test("a failure before the run started is tagged too", async () => {
  const { m, sent } = await beforeStart(new Error(DB_DAMAGED));
  assert.deepEqual(sent, [{ code: "run_failed", message: `Error: ${DB_DAMAGED}`, convId: m.convId, messageId: m.messageId, reason: "host_db_damaged" }]);
});

test("the tag reads the full error before the 500-character cut", async () => {
  const long = `${"x".repeat(600)} ETIMEDOUT`;
  for (const send of [afterStart, beforeStart]) {
    const { sent } = await send(new Error(long));
    assert.equal(sent[0]?.message, `Error: ${long}`.slice(0, 500));
    assert.equal(sent[0]?.reason, "timed_out");
  }
});

test("a tagger that throws sends the event with no reason", async () => {
  const error = new Error("database disk image is malformed");
  Object.defineProperty(error, "code", { get() { throw new Error("hostile getter"); } });
  const { m, sent } = await afterStart(error);
  assert.deepEqual(sent, [{ code: "run_failed", message: String(error), convId: m.convId, messageId: m.messageId }]);
});

test("the text-only fail path is tagged by the same rules", () => {
  const m = message();
  assert.equal(externalTurn(ctx, m, 0).fail(`hermes: ${SIGNIN_EXPIRED}`), true);
  assert.deepEqual(errors(), [{ code: "run_failed", message: `hermes: ${SIGNIN_EXPIRED}`, convId: m.convId, messageId: m.messageId, reason: "signin_expired", provider: "openai" }]);
});

test("the plugin lists failure-reasons, and only peers listing it receive reason and provider", () => {
  assert.ok(PEER_INFO.capabilities.includes(FAILURE_REASONS));
  const raw = { code: "run_failed", message: SIGNIN_EXPIRED, convId: randomUUID(), messageId: randomUUID() };
  const event: Event = { kind: "error", data: { ...raw, reason: "signin_expired", provider: "openai" } };
  const peer = (...capabilities: string[]): PeerInfo => ({ app: "test", protocolMin: 3, protocolMax: 3, capabilities });
  assert.equal(downgrade(event, peer(FAILURE_REASONS)), event);
  assert.deepEqual(downgrade(event, peer("replies", "presentation")), { kind: "error", data: raw });
  assert.deepEqual(browserOutput(event), [{ kind: "error", data: raw }]);
  const plain: Event = { kind: "error", data: raw };
  assert.equal(downgrade(plain, peer()), plain);
});
