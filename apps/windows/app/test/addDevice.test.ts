import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitRoster, freshInvite, observe, rosterError } from "../src/screens/addDevice.ts";

const device = (id: string, current = false) => ({ id, pairedAt: 1, push: true, current });

test("a device paired before Add a Device opened is not reported as the new one", () => {
  const stale = [device("me", true)];
  const fresh = [device("me", true), device("earlier")];
  let b = awaitRoster(3, 0);
  let step = observe(b, 3, stale);
  assert.equal(step.added, null); assert.equal(step.baseline.known, null);
  step = observe(step.baseline, 4, fresh);
  assert.equal(step.added, null); assert.deepEqual([...step.baseline.known!], ["me", "earlier"]);
  b = step.baseline;
  step = observe(b, 5, fresh);
  assert.equal(step.added, null);
  step = observe(step.baseline, 6, [...fresh, device("new")]);
  assert.equal(step.added?.id, "new");
});

test("no roster means no baseline yet", () => {
  const step = observe(awaitRoster(0, 0), 1, null);
  assert.equal(step.baseline.known, null); assert.equal(step.added, null);
});

test("a roster error shows in the sheet and a fresh roster recovers from it", () => {
  const opened = awaitRoster(2, 5);
  assert.equal(rosterError(opened, 5, "stale error"), null);
  let step = observe(opened, 2, [device("me", true)]);
  assert.equal(rosterError(step.baseline, 6, "unknown device"), "unknown device");
  assert.equal(rosterError(step.baseline, 7, "unknown device"), "unknown device");
  assert.equal(step.baseline.known, null);
  step = observe(step.baseline, 3, [device("me", true), device("earlier")]);
  assert.deepEqual([...step.baseline.known!], ["me", "earlier"]);
  assert.equal(rosterError(step.baseline, 8, null), null);
  assert.equal(rosterError(step.baseline, 9, "later error"), null);
  step = observe(step.baseline, 4, [device("me", true), device("earlier"), device("new")]);
  assert.equal(step.added?.id, "new");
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
