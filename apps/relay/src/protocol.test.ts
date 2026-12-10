import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  activityPayload,
  parseActivityPush,
  parseActivityState,
  parseActivityToken,
  alertPayload,
  allowFrame,
  allowNotify,
  BUFFER_CAP_BYTES,
  BUFFER_TTL_MS,
  dropCount,
  FRAMES_PER_SEC,
  MAX_DEVICES,
  newBucket,
  NOTIFY_BODY,
  NOTIFY_CLASSES,
  parseEnvelope,
  parseFrame,
  parseFrames,
  parseJoin,
  parseNotify,
  parsePush,
  parseRegister,
  safeReason,
} from "./protocol.js";

test("an envelope is a JSON object, and nothing else that parses", () => {
  expect(parseEnvelope('{"type":"ping"}')).toEqual({ type: "ping" });
  expect(parseEnvelope("null")).toBeNull();
  expect(parseEnvelope("42")).toBeNull();
  expect(parseEnvelope('"frame"')).toBeNull();
  expect(parseEnvelope('[{"type":"ping"}]')).toBeNull();
  expect(parseEnvelope("{not json")).toBeNull();
  expect(parseEnvelope("")).toBeNull();
});

test("a frame batch is one to MAX_DEVICES signed frames, or nothing", () => {
  expect(parseFrames({ payload: "p", sig: "s" })).toEqual([{ payload: "p", sig: "s" }]);
  expect(parseFrames({ payload: "p" })).toBeNull();
  const frame = { payload: "p", sig: "s" };
  expect(parseFrames({ frames: [frame, frame] })).toEqual([frame, frame]);
  expect(parseFrames({ frames: [] })).toBeNull();
  expect(parseFrames({ frames: "nope" })).toBeNull();
  expect(parseFrames({ frames: [frame, { payload: "p" }] })).toBeNull();
  expect(parseFrames({ frames: [frame, null] })).toBeNull();
  expect(parseFrames({ frames: Array(MAX_DEVICES).fill(frame) })).toHaveLength(MAX_DEVICES);
  expect(parseFrames({ frames: Array(MAX_DEVICES + 1).fill(frame) })).toBeNull();
  expect(parseFrames({ frames: [{ ...frame, seq: 9 }] })).toEqual([frame]);
});

test("a peer's close reason is cut and stripped before it is logged", () => {
  expect(safeReason("replaced")).toBe("replaced");
  expect(safeReason("a\nb\r\u0000c\u001fd\u007fe")).toBe("abcde");
  expect(safeReason("x".repeat(100))).toHaveLength(64);
  expect(safeReason("\n".repeat(64) + "kept")).toBe("kept");
});

test("the bucket allows a one-second burst and then refuses", () => {
  const bucket = newBucket(0);
  for (let i = 0; i < FRAMES_PER_SEC; i++) expect(allowFrame(bucket, 0)).toBe(true);
  expect(allowFrame(bucket, 0)).toBe(false);
});

test("the bucket refills at the sustained rate and never above the burst", () => {
  const bucket = newBucket(0);
  for (let i = 0; i < FRAMES_PER_SEC; i++) allowFrame(bucket, 0);
  expect(allowFrame(bucket, 500)).toBe(true);
  for (let i = 0; i < 29; i++) expect(allowFrame(bucket, 500)).toBe(true);
  expect(allowFrame(bucket, 500)).toBe(false);

  for (let i = 0; i < FRAMES_PER_SEC; i++) expect(allowFrame(bucket, 3_600_000)).toBe(true);
  expect(allowFrame(bucket, 3_600_000)).toBe(false);
});

test("a notification window starts with its first notify and lasts a full minute", () => {
  const window = { count: 0, startedAt: 0 };
  expect(allowNotify(window, 59_000, 2)).toBe(true);
  expect(allowNotify(window, 59_000, 2)).toBe(true);
  expect(allowNotify(window, 60_000, 2)).toBe(false);
  expect(allowNotify(window, 118_999, 2)).toBe(false);
  expect(allowNotify(window, 119_000, 2)).toBe(true);
});

const entry = (bytes: number, at: number) => ({ bytes, at });

test("nothing is dropped from a buffer inside both limits", () => {
  expect(dropCount([entry(10, 0), entry(10, 1)], 1)).toBe(0);
  expect(dropCount([], 0)).toBe(0);
});

test("entries past the TTL are dropped from the front", () => {
  const now = BUFFER_TTL_MS * 2;
  const entries = [entry(1, now - BUFFER_TTL_MS - 1), entry(1, now - BUFFER_TTL_MS), entry(1, now)];
  expect(dropCount(entries, now)).toBe(1);
});

test("the oldest entries are dropped until the byte cap is met", () => {
  const entries = [entry(4, 0), entry(4, 0), entry(4, 0)];
  expect(dropCount(entries, 0, 12)).toBe(0);
  expect(dropCount(entries, 0, 11)).toBe(1);
  expect(dropCount(entries, 0, 4)).toBe(2);
  expect(dropCount(entries, 0, 1)).toBe(3);
});

test("the TTL and the cap are applied together", () => {
  const now = BUFFER_TTL_MS + 10;
  const entries = [entry(8, 0), entry(8, now), entry(8, now)];
  expect(dropCount(entries, now, 9)).toBe(2);
});

test("the real cap is 5 MB over 24 hours", () => {
  expect(BUFFER_CAP_BYTES).toBe(5 * 1024 * 1024);
  expect(BUFFER_TTL_MS).toBe(86_400_000);
  expect(dropCount([entry(BUFFER_CAP_BYTES, 0)], 0)).toBe(0);
  expect(dropCount([entry(BUFFER_CAP_BYTES + 1, 0)], 0)).toBe(1);
});

test("envelopes are accepted only when every field is a string", () => {
  expect(parseRegister({ pubkey: "a", nonceSig: "b" })).toMatchObject({ pubkey: "a" });
  expect(parseRegister({ pubkey: "a" })).toBeNull();
  expect(parseRegister({ pubkey: "a", nonceSig: 1 })).toBeNull();

  expect(parseJoin({ roomId: "r", token: "t", phonePubkey: "p", sig: "s" })).toMatchObject({
    token: "t",
  });
  expect(parseJoin({ roomId: "r", token: "t", phonePubkey: "p" })).toBeNull();
  expect(parseJoin({ roomId: "r", phonePubkey: "p", sig: "s" })).toMatchObject({ roomId: "r" });
  expect(parseJoin({ roomId: "r", phonePubkey: "p", sig: "s" })?.token).toBeUndefined();
  expect(parseJoin({ roomId: "r", token: 1, phonePubkey: "p", sig: "s" })).toBeNull();

  expect(parseFrame({ payload: "p", sig: "s" })).toMatchObject({ payload: "p" });
  expect(parseFrame({ payload: "p" })).toBeNull();
  expect(parseFrame({ payload: null, sig: "s" })).toBeNull();
});

test("push registrations are accepted only in the shape the relay stores", () => {
  for (const deviceToken of ["ab", "a".repeat(64), "b".repeat(128), "c".repeat(200), "d".repeat(1024), "0123456789ABCDEF".repeat(4)]) {
    expect(parsePush({ deviceToken })).toEqual({ deviceToken });
  }
  for (const deviceToken of ["", "abc", "a".repeat(63), "a".repeat(65), "g".repeat(64), "a".repeat(63) + "\n", "a".repeat(1026)]) {
    expect(parsePush({ deviceToken })).toBeNull();
  }
  expect(parsePush({})).toBeNull();
  expect(parsePush({ deviceToken: 1 })).toBeNull();
});

test("a notify is a known class and an opaque reference, or it is nothing", () => {
  expect(parseNotify({ class: "reply", threadRef: "r" })).toEqual({ class: "reply", threadRef: "r" });
  expect(parseNotify({ class: "gossip", threadRef: "r" })).toBeUndefined();
  expect(parseNotify({ class: 1, threadRef: "r" })).toBeNull();
  expect(parseNotify({ class: "sync", threadRef: "r" })).toEqual({ class: "sync", threadRef: "r" });
  const key = "A".repeat(43);
  expect(parseNotify({ class: "reply", threadRef: "r", devices: [key] })).toEqual({ class: "reply", threadRef: "r", devices: [key] });
  expect(parseNotify({ class: "reply", threadRef: "r", devices: ["short"] })).toBeNull();
  expect(parseNotify({ class: "reply", threadRef: "r", devices: Array(17).fill(key) })).toBeNull();
  expect(parseNotify({ class: "reply" })).toBeNull();
  expect(parseNotify({ class: "reply", threadRef: "" })).toBeNull();
  expect(parseNotify({ class: "approval", threadRef: "r", eventRef: "e" })).toEqual({
    class: "approval",
    threadRef: "r",
    eventRef: "e",
  });
  expect(parseNotify({ class: "approval", threadRef: "r", eventRef: "" })).toBeNull();
  expect(parseNotify({ class: "approval", threadRef: "r", actions: true })).toEqual({
    class: "approval",
    threadRef: "r",
    actions: true,
  });
  expect(parseNotify({ class: "reply", threadRef: "r", actions: true })).toEqual({ class: "reply", threadRef: "r" });
  expect(parseNotify({ class: "approval", threadRef: "r", actions: "yes" })).toBeNull();
  expect(parseNotify({ class: "reply", threadRef: "r", text: "the secret" })).toEqual({
    class: "reply",
    threadRef: "r",
  });
  const device = "A".repeat(43);
  const preview = { n: "B".repeat(16), c: "C".repeat(22) };
  expect(parseNotify({ class: "reply", threadRef: "r", previews: { [device]: preview } }))
    .toEqual({ class: "reply", threadRef: "r", previews: { [device]: preview } });
  expect(parseNotify({ class: "reply", threadRef: "r", previews: { [device]: { ...preview, n: "short" } } }))
    .toBeNull();
  expect(parseNotify({ class: "reply", threadRef: "r", previews: { [device]: { ...preview, c: "C".repeat(364) } } }))
    .toBeNull();
});

test("an alert carries a fixed phrase and an opaque reference, and nothing else", () => {
  const payload = alertPayload("approval", "Ab3-_x9Z", "Ev3-_x9Z") as any;
  expect(payload.aps.alert).toEqual({ title: "Yorozu", "loc-key": NOTIFY_BODY.approval });
  expect(payload.aps.category).toBe("approval-review");
  expect((alertPayload("approval", "Ab3-_x9Z", "Ev3-_x9Z", undefined, true) as any).aps.category)
    .toBe("approval-quick");
  expect((alertPayload("reply", "Ab3-_x9Z") as any).aps.category).toBeUndefined();
  expect(payload.ref).toBe("Ab3-_x9Z");
  expect(payload.cls).toBe("approval");
  expect(payload.event).toBe("Ev3-_x9Z");
  const strings = JSON.stringify(payload).match(/"[^"]*"/g) ?? [];
  const allowed = new Set([
    ...Object.values(NOTIFY_BODY),
    ...NOTIFY_CLASSES,
    "Yorozu",
    "Ab3-_x9Z",
    "Ev3-_x9Z",
    "aps",
    "alert",
    "title",
    "loc-key",
    "sound",
    "default",
    "thread-id",
    "ref",
    "cls",
    "event",
    "category",
    "approval-review",
  ]);
  for (const quoted of strings) expect(allowed).toContain(quoted.slice(1, -1));
});

test("an encrypted preview asks the notification service to replace the fallback", () => {
  const preview = { n: "B".repeat(16), c: "C".repeat(22) };
  const payload = alertPayload("reply", "Ab3-_x9Z", undefined, preview) as any;
  expect(payload.aps["mutable-content"]).toBe(1);
  expect(payload.preview).toEqual(preview);
  expect(payload.aps.alert["loc-key"]).toBe(NOTIFY_BODY.reply);
});

const fixture = JSON.parse(
  readFileSync(new URL("../../ios/Tests/Fixtures/activity-content-state.json", import.meta.url), "utf8"),
) as unknown;
const DEVICE = "D".repeat(43);

test("an activity state keeps only opaque tokens, kinds, states, counts and times", () => {
  expect(parseActivityState(fixture)).toEqual(fixture);
  const job = { token: "AAAAAAAAAAAAAAAA", kind: "turn", state: "running", startedAt: 1 };
  expect(parseActivityState({ jobs: [{ ...job, title: "secret", convId: "x" }], extra: 1 })).toEqual({ jobs: [job] });
  expect(parseActivityState({ jobs: [] })).toEqual({ jobs: [] });
  expect(parseActivityState({ jobs: [{ ...job, kind: "tool" }, job, { ...job, state: "paused" }] })).toEqual({ jobs: [job] });
  for (const bad of [
    { ...job, token: "short" },
    { ...job, kind: 1 },
    { ...job, state: null },
    { ...job, steps: -1 },
    { ...job, steps: 1.5 },
    { ...job, startedAt: "now" },
    { ...job, finishedAt: Number.NaN },
  ]) {
    expect(parseActivityState({ jobs: [bad] })).toBeNull();
  }
  expect(parseActivityState({ jobs: Array(9).fill(job) })).toBeNull();
  expect(parseActivityState([])).toBeNull();
});

test("an activity token names a device key and a hex token, or neither token to forget it", () => {
  expect(parseActivityToken({ device: DEVICE, token: "ab".repeat(32) })).toEqual({ device: DEVICE, token: "ab".repeat(32) });
  expect(parseActivityToken({ device: DEVICE })).toEqual({ device: DEVICE });
  expect(parseActivityToken({ device: DEVICE, token: "xyz" })).toBeNull();
  expect(parseActivityToken({ device: "short", token: "ab" })).toBeNull();
});

test("generation-enabled activity messages accept only complete target identities", () => {
  const token = "ab".repeat(32);
  const generation = 1_800_000_000_500;
  const target = { token, generation };
  const push = { device: DEVICE, event: "end", priority: 10, state: fixture };
  expect(parseActivityToken({ device: DEVICE, ...target })).toEqual({ device: DEVICE, ...target });
  expect(parseActivityToken({ device: DEVICE, generation })).toEqual({ device: DEVICE, generation });
  expect(parseActivityPush({ ...push, target })).toEqual({ ...push, target });
  expect(activityPayload(parseActivityPush({ ...push, target })!, generation)).toEqual(activityPayload(parseActivityPush(push)!, generation));
  for (const bad of [null, {}, { generation }, { token }, { token: "xx", generation }, { token, generation: 1 }, { token, generation: String(generation) }]) {
    expect(parseActivityPush({ ...push, target: bad })).toBeNull();
  }
  expect(parseActivityToken({ device: DEVICE, token, generation: 1 })).toBeNull();
});

test("an activity push uses the host timestamp when present and relay time when absent", () => {
  const push = { device: DEVICE, event: "update", priority: 5, state: fixture };
  const parsed = parseActivityPush(push)!;
  expect(parsed).toEqual(push);
  expect(activityPayload(parsed, 1_800_000_000_999)).toMatchObject({ aps: { timestamp: 1_800_000_000 } });
  const timestamp = 9_000_000_000_000_000;
  const stamped = parseActivityPush({ ...push, timestamp })!;
  expect(stamped).toEqual({ ...push, timestamp });
  expect(activityPayload(stamped, 1_800_000_000_999)).toMatchObject({ aps: { timestamp } });
});

test.each([0, -1, 1.5, "1", 2 ** 53])("an activity push rejects a malformed timestamp (%s)", (timestamp) => {
  expect(parseActivityPush({ device: DEVICE, event: "update", priority: 5, state: fixture, timestamp })).toBeNull();
});

test("an activity push is an update or end at priority 5 or 10, and its payload has no alert", () => {
  const push = { device: DEVICE, event: "update", priority: 5, state: fixture, staleDate: 1_800_000_900 };
  const parsed = parseActivityPush(push)!;
  expect(parsed).toEqual(push);
  expect(parseActivityPush({ ...push, priority: 1 })).toBeNull();
  expect(parseActivityPush({ ...push, event: "start" })).toBeUndefined();
  expect(parseActivityPush({ ...push, event: 1 })).toBeNull();
  expect(parseActivityPush({ ...push, extra: 1 })).toEqual(push);
  expect(parseActivityPush({ ...push, staleDate: 1.5 })).toBeNull();
  expect(parseActivityPush({ ...push, state: { jobs: [{}] } })).toBeNull();

  const payload = activityPayload(parsed, 1_800_000_000_999) as any;
  expect(payload).toEqual({
    aps: { timestamp: 1_800_000_000, event: "update", "content-state": fixture, "stale-date": 1_800_000_900 },
  });
  const end = activityPayload({ ...parsed, event: "end", dismissalDate: 1_800_000_120 }, 1_800_000_000_000) as any;
  expect(end.aps["dismissal-date"]).toBe(1_800_000_120);
  expect(JSON.stringify(end)).not.toMatch(/alert|sound|badge/);
});
