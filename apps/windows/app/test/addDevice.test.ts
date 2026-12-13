import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitRoster, FAILED_INVITE, freshInvite, observe, ROSTER_WAIT, rosterError, SILENT_ROSTER, stage } from "../src/screens/addDevice.ts";

const device = (id: string, current = false) => ({ id, pairedAt: 1, push: true, current });

test("a device paired before Add a Device opened is not reported as the new one", () => {
  const stale = [device("me", true)];
  const fresh = [device("me", true), device("earlier")];
  let b = awaitRoster(3, 0, 0);
  let step = observe(b, 3, stale, true);
  assert.equal(step.added, null); assert.equal(step.baseline.known, null);
  step = observe(step.baseline, 4, fresh, true);
  assert.equal(step.added, null); assert.deepEqual([...step.baseline.known!], ["me", "earlier"]);
  b = step.baseline;
  step = observe(b, 5, fresh, true);
  assert.equal(step.added, null);
  step = observe(step.baseline, 6, [...fresh, device("new")], true);
  assert.equal(step.added?.id, "new");
});

test("no roster means no baseline yet", () => {
  const step = observe(awaitRoster(0, 0, 0), 1, null, true);
  assert.equal(step.baseline.known, null); assert.equal(step.added, null);
});

test("a roster error shows in the sheet and a fresh roster recovers from it", () => {
  const opened = awaitRoster(2, 5, 0);
  assert.equal(rosterError(opened, 5, "stale error", 0), null);
  let step = observe(opened, 2, [device("me", true)], true);
  assert.equal(rosterError(step.baseline, 6, "unknown device", 0), "unknown device");
  assert.equal(rosterError(step.baseline, 7, "unknown device", 0), "unknown device");
  assert.equal(step.baseline.known, null);
  step = observe(step.baseline, 3, [device("me", true), device("earlier")], true);
  assert.deepEqual([...step.baseline.known!], ["me", "earlier"]);
  assert.equal(rosterError(step.baseline, 8, null, 0), null);
  assert.equal(rosterError(step.baseline, 9, "later error", 0), null);
  step = observe(step.baseline, 4, [device("me", true), device("earlier"), device("new")], true);
  assert.equal(step.added?.id, "new");
});

test("an incomplete first roster sets no baseline, so a recovered row is not reported as new", () => {
  let step = observe(awaitRoster(0, 0, 0), 1, [device("me", true)], false);
  assert.equal(step.baseline.known, null); assert.equal(step.added, null);
  step = observe(step.baseline, 2, [device("me", true), device("earlier")], true);
  assert.equal(step.added, null); assert.deepEqual([...step.baseline.known!], ["me", "earlier"]);
  step = observe(step.baseline, 3, [device("me", true), device("new")], false);
  assert.equal(step.added?.id, "new");
});

test("a silent roster on an open connection ends in a retryable error", () => {
  const opened = awaitRoster(0, 0, 1000);
  assert.equal(rosterError(opened, 0, null, 1000 + ROSTER_WAIT - 1), null);
  assert.equal(rosterError(opened, 0, null, 1000 + ROSTER_WAIT), SILENT_ROSTER);
  const incomplete = observe(opened, 1, [device("me", true)], false).baseline;
  assert.equal(rosterError(incomplete, 1, null, 1000 + ROSTER_WAIT), SILENT_ROSTER);
  const retried = awaitRoster(1, 1, 1000 + ROSTER_WAIT);
  assert.equal(rosterError(retried, 1, null, 1000 + ROSTER_WAIT), null);
  const known = observe(retried, 2, [device("me", true)], true).baseline;
  assert.equal(rosterError(known, 2, null, Number.MAX_SAFE_INTEGER), null);
});

test("a zero expiry is an expired code and an empty error still shows a message", () => {
  assert.deepEqual(stage({ webLink: "https://example.invalid/pair", expiresAt: 0 }), { code: { webLink: "https://example.invalid/pair", expiresAt: 0, fingerprint: undefined } });
  assert.deepEqual(stage({ error: "" }), { error: FAILED_INVITE });
  assert.deepEqual(stage({ error: "relay unreachable" }), { error: "relay unreachable" });
  assert.equal(stage(null), null);
  assert.equal(stage({ link: "yorozu://pair" }), null);
});

test("Add Another hides the spent code until the snapshot for the new request arrives", () => {
  const spent = { webLink: "https://example.invalid/pair#spent", expiresAt: 2 };
  const next = { webLink: "https://example.invalid/pair#next", expiresAt: 3 };
  assert.equal(freshInvite(null, { invite: spent, invitePending: false, inviteAsked: 1 }), null);
  const issued = 1;
  assert.equal(freshInvite(issued, { invite: spent, invitePending: false, inviteAsked: 1 }), null);
  assert.equal(freshInvite(issued, { invite: null, invitePending: true, inviteAsked: 2 }), null);
  assert.equal(freshInvite(issued, { invite: next, invitePending: false, inviteAsked: 2 }), next);
  const lost = { error: "Lost the connection to the host before it made a code." };
  assert.equal(freshInvite(issued, { invite: lost, invitePending: false, inviteAsked: 2 }), lost);
});
