import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Event, Message } from "../src/envelope.ts";
import type { RunRecord, Store, TurnStatus } from "../src/ledger.ts";
import "./genui-hooks.ts";
import { host as storeHost, yorozuRuntime } from "./genui-host.js";

const retryUrl = new URL("../src/retry.ts?sweep", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./retry.js") return next(retryUrl, context);
  return next(specifier, context);
} });
const { createLedger } = await import("../src/ledger.ts");
const { requeue, runParked } = await import(retryUrl) as typeof import("../src/retry.ts");
const { FAILURE_REASONS, SESSION_REPORT } = await import("../src/envelope.ts");
const { convId, host, messageId, newDevice, peer } = await import("./hub-host.ts");

type Seen = "found" | "missing" | "unreadable";
const body: Message = { convId, messageId, text: "hi" };
const sent: Event = { kind: "message", data: body };
const delivered: Event = { kind: "delivered", data: { convId, messageId } };
const interrupted: Event = {
  kind: "error",
  data: { code: "run_failed", message: "interrupted by a host restart", convId, messageId, reason: "interrupted" },
};
const { reason: _reason, ...plainData } = interrupted.data as Extract<Event, { kind: "error" }>["data"];
const plainInterrupted: Event = { kind: "error", data: plainData };
const helloWith = (...capabilities: string[]): Event => ({ kind: "peer_info", data: { ...peer, capabilities } });
const capable = helloWith(SESSION_REPORT, FAILURE_REASONS);
const minute = 60 * 1000;
const runs = (): Store<RunRecord> => yorozuRuntime.getRuntime().state.openKeyedStore({ namespace: "runs" });
const retryRows = () => [...(storeHost.stores.get("retry")?.values() ?? [])] as { message: Message; attempt: number }[];
const phone = newDevice();
let clock = 0;

beforeEach(() => {
  storeHost.stores.clear();
  storeHost.register = undefined;
  storeHost.entries = undefined;
  clock = Date.now();
});

type Status = TurnStatus | (() => TurnStatus | Promise<TurnStatus>);

function boot(bootId: string, { seen = "missing", status = "open" }: { seen?: Seen; status?: Status } = {}) {
  const lines: string[] = [];
  const reads: string[] = [];
  const ledger = createLedger({
    runs, bootId, now: () => clock,
    inTranscript: (_conv, id) => { reads.push(id); return seen; },
    turnStatus: () => typeof status === "function" ? status() : status,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
  });
  const hub = host({ claim: ledger.claim, report: ledger.report, reported: ledger.reported });
  return { ...hub, ledger, lines, reads };
}

async function restart(bootId: string, options?: Parameters<typeof boot>[1]) {
  const next = boot(bootId, options);
  await next.ledger.load();
  await next.ledger.sweep(requeue);
  await next.ledger.idle();
  return next;
}

async function claimed(bootId = "A") {
  const first = boot(bootId);
  await first.ledger.load();
  const device = await first.connect(phone);
  await device.send(helloWith());
  await device.send(sent);
  assert.deepEqual(device.drain(), [delivered]);
  assert.deepEqual(first.messages, [body]);
  return first;
}

async function failedHanded(first: Awaited<ReturnType<typeof claimed>>) {
  storeHost.register = (_namespace: string, _key: string, value: RunRecord) => {
    if (value.state === "handed") throw new Error("handed store down");
  };
  await first.ledger.handing(messageId, convId);
  await first.ledger.idle();
  storeHost.register = undefined;
  assert.equal((await runs().lookup(messageId))?.state, "accepted", "the handed write never landed");
}

const state = async () => (await runs().lookup(messageId))?.state;

test("F1: a lost handed write plus a transcript hit is not run again by the sweep or a replayed claim", async () => {
  await failedHanded(await claimed());
  const second = await restart("B", { seen: "found" });
  assert.deepEqual(retryRows(), [], "the sweep did not requeue it");
  assert.equal(await state(), "interrupted");
  assert.ok(second.lines.includes(`yorozu: turn interrupted ${messageId} already in transcript`));

  const device = await second.connect(phone);
  await device.send(capable);
  await device.send(sent);
  assert.deepEqual(device.drain(), [interrupted, delivered], "reported once and no second run");
  assert.deepEqual(second.messages, []);
  await second.ledger.idle();
  assert.equal(await state(), "settled");
});

test("F2: a user message in the transcript with no reply is reported as Interrupted after a restart", async () => {
  const cases: [string, (first: Awaited<ReturnType<typeof claimed>>) => Promise<void>][] = [
    ["accepted", failedHanded],
    ["handed", async (first) => { await first.ledger.handing(messageId, convId); await first.ledger.idle(); }],
  ];
  for (const [label, act] of cases) {
    storeHost.stores.clear();
    await act(await claimed());
    assert.equal(await state(), label, label);
    const second = await restart("B", { seen: "found", status: "open" });
    assert.deepEqual(retryRows(), [], label);
    assert.equal(await state(), "interrupted", label);
    const device = await second.connect(phone);
    await device.send(capable);
    assert.deepEqual(device.drain(), [interrupted], label);
    assert.deepEqual(second.messages, [], label);
    await second.ledger.idle();
    assert.equal(await state(), "settled", label);
  }

  storeHost.stores.clear();
  await failedHanded(await claimed());
  const replied = await restart("B", { seen: "found", status: "replied" });
  const device = await replied.connect(phone);
  await device.send(capable);
  assert.deepEqual(device.drain(), [], "a reply in the transcript settles it quietly");
  assert.ok(replied.lines.includes(`yorozu: turn not reported ${messageId} reply arrived`));
  await replied.ledger.idle();
  assert.equal(await state(), "settled");
});

test("F1: claim checks the transcript for an earlier-boot accepted record even when the ledger loaded", async () => {
  await failedHanded(await claimed());
  const earlier = (await runs().lookup(messageId))!;
  for (const [seen, age, expected, after] of [
    ["found", 0, "duplicate", "interrupted"], ["unreadable", 0, "duplicate", "interrupted"],
    ["missing", 10 * minute + 1, "duplicate", "interrupted"], ["missing", 10 * minute, "fresh", "accepted"],
  ] as const) {
    await runs().register(messageId, earlier);
    clock = earlier.at + age;
    const later = boot(`C-${seen}-${age}`, { seen });
    assert.equal(await later.ledger.load(), "loaded");
    assert.equal(await later.ledger.claim(body, "key"), expected, `${seen} at ${age}`);
    assert.deepEqual(later.reads, [messageId]);
    await later.ledger.idle();
    assert.equal(await state(), after, `${seen} at ${age}`);
    if (expected === "fresh") assert.equal((await runs().lookup(messageId))?.requeued, true);
  }
});

test("F1: an unreadable, too-old or already-in-transcript earlier-boot accepted claim is owed and reported at session open", async () => {
  for (const [seen, age, why] of [
    ["unreadable", 0, "transcript unreadable"], ["missing", 10 * minute + 1, "too old"], ["found", 0, "already in transcript"],
  ] as const) {
    storeHost.stores.clear();
    await failedHanded(await claimed());
    clock += age;
    const later = boot("B", { seen });
    await later.ledger.load();
    const device = await later.connect(phone);
    await device.send(helloWith());
    await device.send(sent);
    assert.deepEqual(device.drain(), [delivered], why);
    assert.deepEqual(later.messages, [], why);
    assert.ok(later.lines.includes(`yorozu: duplicate message skipped ${messageId} accepted boot earlier ${why}`), why);
    await later.ledger.idle();
    assert.equal(await state(), "interrupted", why);
    const reopened = await later.connect(phone);
    await reopened.send(capable);
    assert.deepEqual(reopened.drain(), [interrupted], why);
    await later.ledger.idle();
    assert.equal(await state(), "settled", why);
  }
});

test("F1: a claim with no ledger record checks the transcript with or without the start-up sweep", async () => {
  const swept = boot("B", { seen: "found" });
  assert.equal(await swept.ledger.load(), "loaded");
  await swept.ledger.sweep(async () => {});
  assert.equal(await swept.ledger.claim(body, "key"), "duplicate");
  assert.deepEqual(swept.reads, [messageId]);
  await swept.ledger.idle();
  assert.equal(await state(), "settled");

  for (const sweep of [false, true]) {
    storeHost.stores.clear();
    const later = boot(`C-${sweep}`, { seen: "found" });
    assert.equal(await later.ledger.load(), "loaded");
    if (sweep) await later.ledger.sweep(async () => {});
    clock += 10 * minute + 1;
    assert.equal(await later.ledger.claim(body, "key"), "duplicate", `sweep ${sweep}, past the awaiting window`);
    assert.deepEqual(later.reads, [messageId]);
    await later.ledger.idle();
    assert.equal(await state(), "settled");
  }
});

test("F1: a handed record already in the transcript is not requeued and is owed", async () => {
  const first = await claimed();
  await first.ledger.handing(messageId, convId);
  await first.ledger.idle();
  const second = await restart("B", { seen: "found" });
  assert.deepEqual(retryRows(), []);
  assert.equal(await state(), "interrupted");
  assert.ok(second.lines.includes(`yorozu: turn interrupted ${messageId} already in transcript`));
});

test("F1: a transcript miss within the awaiting window requeues once, runs once and reports nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await failedHanded(await claimed());
  const second = await restart("B", { seen: "missing" });
  assert.deepEqual(retryRows().map(({ message, attempt }) => [message, attempt]), [[body, 1]], "in the retry store before the first tick");
  const record = await runs().lookup(messageId);
  assert.equal(record?.state, "accepted");
  assert.equal(record?.requeued, true);
  assert.equal(record?.body, undefined, "the body moved to the retry store");
  assert.ok(second.lines.includes(`yorozu: requeued after restart ${messageId} accepted`));

  const controller = new AbortController();
  t.after(() => controller.abort());
  const ran: Message[] = [];
  runParked(controller.signal, (message) => ran.push(message));
  t.mock.timers.tick(5_000);
  for (let i = 0; i < 10; i++) await setImmediate();
  t.mock.timers.tick(5_000);
  for (let i = 0; i < 10; i++) await setImmediate();
  assert.deepEqual(ran, [body], "the first tick ran it exactly once");

  const device = await second.connect(phone);
  await device.send(capable);
  assert.deepEqual(device.drain(), []);
});

test("F1: a second restart of a requeued but not-yet-started entry reports it instead", async () => {
  await failedHanded(await claimed());
  const second = await restart("B", { seen: "missing" });
  assert.equal((await runs().lookup(messageId))?.requeued, true);
  await storeHost.stores.get("retry").delete(messageId);
  const third = await restart("C", { seen: "missing" });
  assert.deepEqual(retryRows(), [], "not requeued twice");
  assert.equal(await state(), "interrupted");
  assert.ok(third.lines.includes(`yorozu: turn interrupted ${messageId} requeued before`));
});

test("F1: an unreadable transcript, a transcript hit or an entry older than the awaiting window is owed, not auto-run", async () => {
  for (const [seen, age, why] of [
    ["unreadable", 0, "transcript unreadable"], ["missing", 10 * minute + 1, "too old"], ["found", 0, "already in transcript"],
  ] as const) {
    storeHost.stores.clear();
    await failedHanded(await claimed());
    clock += age;
    const second = await restart("B", { seen });
    assert.deepEqual(retryRows(), [], why);
    assert.equal(await state(), "interrupted", why);
    assert.ok(second.lines.includes(`yorozu: turn interrupted ${messageId} ${why}`));
    const device = await second.connect(phone);
    await device.send(capable);
    assert.deepEqual(device.drain(), [interrupted], why);
    await second.ledger.idle();
  }
});

test("a handed follow-up that never started is requeued, and a second restart reports it instead", async () => {
  const first = await claimed();
  await first.ledger.handing(messageId, convId);
  first.ledger.dispatchReturned(messageId, "followup", false);
  first.ledger.turnEnded(messageId, convId, { parked: false, queued: true });
  await first.ledger.idle();

  const second = await restart("B");
  assert.deepEqual(retryRows().map(({ message }) => message), [body]);
  assert.ok(second.lines.includes(`yorozu: requeued after restart ${messageId} handed`));
  await storeHost.stores.get("retry").delete(messageId);
  await second.ledger.handing(messageId, convId);
  await second.ledger.idle();

  const third = await restart("C");
  assert.deepEqual(retryRows(), [], "not requeued twice");
  assert.ok(third.lines.includes(`yorozu: turn interrupted ${messageId} requeued before`));
  const device = await third.connect(phone);
  await device.send(capable);
  assert.deepEqual(device.drain(), [interrupted]);
});

test("restart before a deferred follow-up starts: a transcript hit is owed Interrupted, and a reply or a gone session settles it quietly", async () => {
  for (const [status, report] of [["open", [interrupted]], ["replied", []], ["gone", []]] as const) {
    storeHost.stores.clear();
    const first = await claimed();
    await first.ledger.handing(messageId, convId);
    first.ledger.dispatchReturned(messageId, "followup", false);
    first.ledger.turnEnded(messageId, convId, { parked: false, queued: true });
    await first.ledger.idle();

    const next = await restart("B", { seen: "found", status });
    assert.deepEqual(retryRows(), [], `${status}: not run again`);
    assert.equal(await state(), "interrupted", status);
    const device = await next.connect(phone);
    await device.send(capable);
    assert.deepEqual(device.drain(), report, status);
    assert.deepEqual(next.messages, [], status);
    await next.ledger.idle();
    assert.equal(await state(), "settled", status);
  }
});

async function startedThenRestart(options?: Parameters<typeof boot>[1]) {
  const first = await claimed();
  await first.ledger.handing(messageId, convId);
  first.ledger.runStarted(messageId, 0, false);
  await first.ledger.idle();
  const second = await restart("B", options);
  assert.deepEqual(retryRows(), [], "a started turn is never requeued");
  return second;
}

test("a started turn is reported once to the sending device at session open", async () => {
  const second = await startedThenRestart();
  assert.ok(second.lines.includes(`yorozu: turn interrupted ${messageId} started`));
  const device = await second.connect(phone);
  await device.send(capable);
  assert.deepEqual(device.drain(), [interrupted]);
  assert.ok(second.lines.includes(`yorozu: turn interrupted reported ${messageId}`));
  await second.ledger.idle();
  assert.equal(await state(), "settled");

  const again = await second.connect(phone);
  await again.send(capable);
  assert.deepEqual(again.drain(), [], "a second session open sends nothing");
  assert.deepEqual(second.messages, []);
});

test("an owed Interrupted survives a later host restart and reaches the sending device's next capable session", async () => {
  const second = await startedThenRestart();
  assert.equal(await state(), "interrupted");
  const old = await second.connect(phone);
  await old.send(helloWith(FAILURE_REASONS));
  assert.deepEqual(old.drain(), [], "not reported on this boot");

  const third = await restart("C");
  assert.deepEqual(retryRows(), []);
  assert.equal(await state(), "interrupted", "still owed after the next boot's load and sweep");
  const device = await third.connect(phone);
  await device.send(capable);
  assert.deepEqual(device.drain(), [interrupted]);
  assert.ok(third.lines.includes(`yorozu: turn interrupted reported ${messageId}`));
  await third.ledger.idle();
  assert.equal(await state(), "settled");
  assert.deepEqual(third.messages, []);
});

test("residual: with every ledger write failing, a resend of a message already in the transcript is a settled duplicate, never run or reported", async () => {
  storeHost.register = "reject";
  await claimed();
  assert.equal(await state(), undefined, "no record landed");
  const second = await restart("B", { seen: "found" });
  const device = await second.connect(phone);
  await device.send(capable);
  await device.send(sent);
  assert.deepEqual(device.drain(), [delivered], "no Interrupted report and no run");
  assert.deepEqual(second.messages, []);
  assert.ok(second.lines.includes(`yorozu: duplicate message skipped ${messageId} already in transcript`));
  const again = await second.connect(phone);
  await again.send(capable);
  assert.deepEqual(again.drain(), []);
});

test("other devices and sessions without session-report get nothing and leave the report owed", async () => {
  const second = await startedThenRestart();
  const other = await second.connect(newDevice());
  await other.send(capable);
  assert.deepEqual(other.drain(), [], "another device");
  const old = await second.connect(phone);
  await old.send(helloWith(FAILURE_REASONS));
  assert.deepEqual(old.drain(), [], "an app without session-report");
  assert.equal(await state(), "interrupted");

  const device = await second.connect(phone);
  await device.send(helloWith(SESSION_REPORT));
  assert.deepEqual(device.drain(), [plainInterrupted], "no failure-reasons: the reason is downgraded away");
});

test("a report whose session is no longer live stays owed for the next session open", async () => {
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<TurnStatus>();
  let first = true;
  const second = await startedThenRestart({
    status: () => {
      if (!first) return "open";
      first = false;
      asked.resolve();
      return gate.promise;
    },
  });
  const device = await second.connect(phone);
  const opening = device.send(capable);
  await asked.promise;
  const replacement = await second.connect(phone);
  gate.resolve("open");
  await opening;
  assert.deepEqual(device.drain(), [], "the replaced session got nothing");
  await second.ledger.idle();
  assert.equal(await state(), "interrupted", "not settled without a send on a live session");
  assert.equal(second.lines.includes(`yorozu: turn interrupted reported ${messageId}`), false);

  await replacement.send(capable);
  assert.deepEqual(replacement.drain(), [interrupted]);
  assert.ok(second.lines.includes(`yorozu: turn interrupted reported ${messageId}`));
  await second.ledger.idle();
  assert.equal(await state(), "settled");
});

test("a gone session or an arrived reply settles the report without an event", async () => {
  for (const [status, why] of [["gone", "session gone"], ["replied", "reply arrived"]] as const) {
    storeHost.stores.clear();
    const second = await startedThenRestart({ status });
    const device = await second.connect(phone);
    await device.send(capable);
    assert.deepEqual(device.drain(), [], status);
    assert.ok(second.lines.includes(`yorozu: turn not reported ${messageId} ${why}`));
    await second.ledger.idle();
    assert.equal(await state(), "settled", status);
  }
});

test("parked, late follow-up and device-less entries are never reported", async () => {
  const cases: [string, (ledger: ReturnType<typeof boot>["ledger"]) => void | Promise<void>, RunRecord["state"], string | undefined][] = [
    ["parked", (ledger) => ledger.turnEnded(messageId, convId, { parked: true, queued: false }), "parked", undefined],
    ["follow-up", (ledger) => ledger.runStarted(messageId, 0, true), "settled", "follow-up"],
  ];
  for (const [label, act, expected, why] of cases) {
    storeHost.stores.clear();
    const first = await claimed();
    await first.ledger.handing(messageId, convId);
    await act(first.ledger);
    await first.ledger.idle();
    const second = await restart("B");
    assert.deepEqual(retryRows(), [], label);
    assert.equal(await state(), expected, label);
    if (why) assert.ok(second.lines.includes(`yorozu: turn not reported ${messageId} ${why}`), label);
    const device = await second.connect(phone);
    await device.send(capable);
    assert.deepEqual(device.drain(), [], label);
  }

  storeHost.stores.clear();
  const legacy = boot("A");
  await legacy.ledger.load();
  await legacy.ledger.claim(body);
  await legacy.ledger.handing(messageId, convId);
  legacy.ledger.runStarted(messageId, 0, false);
  await legacy.ledger.idle();
  const second = await restart("B");
  assert.equal(await state(), "settled");
  assert.ok(second.lines.includes(`yorozu: turn not reported ${messageId} no device`));
});

test("a degraded ledger neither sweeps nor reports", async () => {
  const first = await claimed();
  await first.ledger.handing(messageId, convId);
  first.ledger.runStarted(messageId, 0, false);
  await first.ledger.idle();
  storeHost.entries = "reject";
  const second = await restart("B");
  storeHost.entries = undefined;
  assert.deepEqual(retryRows(), []);
  assert.equal(await state(), "started");
  assert.equal(second.lines.some((line) => line.includes("turn interrupted") || line.includes("requeued")), false);
  const device = await second.connect(phone);
  await device.send(capable);
  assert.deepEqual(device.drain(), []);
});
