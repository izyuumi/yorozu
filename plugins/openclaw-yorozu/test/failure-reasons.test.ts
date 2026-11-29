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
