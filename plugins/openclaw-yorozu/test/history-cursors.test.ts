import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";
import { emptyCursor, forgetHistoryCursor, historyRevision, mapSequence, readHistoryCursor, reserveHistorySlots, saveHistoryCursor } from "../src/history-cursors.ts";

test("history reservations preserve old raw cursors and shift subsequent transcript events", () => {
  const one = reserveHistorySlots(emptyCursor("session"), 10, 10, ["a", "b"]);
  assert.deepEqual(one.slots.map((slot) => slot.seq), [11, 12]);
  assert.equal(mapSequence(one, 10), 10);
  assert.equal(mapSequence(one, 11), 13);
  assert.equal(historyRevision(one, 10), 12);
  const two = reserveHistorySlots(one, 12, 12, ["b", "c"]);
  assert.deepEqual(two.slots.map((slot) => slot.seq), [11, 12, 15]);
  assert.equal(mapSequence(two, 11), 13);
  assert.equal(mapSequence(two, 12), 14);
  assert.equal(mapSequence(two, 13), 16);
  assert.equal(historyRevision(two, 12), 15);
  assert.strictEqual(reserveHistorySlots(two, 12, 12, ["a", "b", "c"]), two);
});

test("history cursor survives a fresh store read and retains its high water after card eviction", async () => {
  const convId = "cursor-store-test";
  const cursor = reserveHistorySlots(emptyCursor("session"), 0, -1, ["a"]);
  await saveHistoryCursor(convId, cursor);
  assert.deepEqual(host.stores.get("history-cursors")?.get(convId), cursor);
  const fresh = await readHistoryCursor(convId, "session");
  assert.equal(mapSequence(fresh, 0), 2);
  assert.equal(historyRevision(fresh, 0, -1), 2);
  assert.deepEqual(await readHistoryCursor(convId, "other"), emptyCursor("other"));
  await forgetHistoryCursor(convId);
  assert.deepEqual(await readHistoryCursor(convId, "session"), emptyCursor("session"));
});
