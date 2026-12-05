import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitRoster, observe } from "../src/screens/addDevice.ts";

const device = (id: string, current = false) => ({ id, pairedAt: 1, push: true, current });

test("a device paired before Add a Device opened is not reported as the new one", () => {
  const stale = [device("me", true)];
  const fresh = [device("me", true), device("earlier")];
  let b = awaitRoster(3);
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
  const step = observe(awaitRoster(0), 1, null);
  assert.equal(step.baseline.known, null); assert.equal(step.added, null);
});
