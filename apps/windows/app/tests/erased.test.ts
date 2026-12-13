import assert from "node:assert/strict";
import test from "node:test";
import { forgetErased } from "../src/screens/erased.ts";

test("a deleted conversation's draft is dropped once, a later draft survives", () => {
  const memory = new Map([["a", { draft: "x" }], ["b", { draft: "y" }]]);
  const erased = [{ seq: 1, convId: "a" }];
  const seen = forgetErased(memory, erased, 0);
  assert.equal(seen, 1);
  assert.deepEqual([...memory.keys()], ["b"]);
  memory.set("a", { draft: "again" });
  assert.equal(forgetErased(memory, erased, seen), 1);
  assert.equal(memory.get("a")?.draft, "again");
  assert.equal(forgetErased(memory, [...erased, { seq: 2, convId: "b" }, { seq: 3, convId: "a" }], seen), 3);
  assert.equal(memory.size, 0);
  assert.equal(forgetErased(memory, undefined, 3), 3);
});

test("a skipped burst of snapshots still drops the first erased draft and keeps a live one", () => {
  const memory = new Map([["a", { draft: "erased" }], ["live", { draft: "keep" }]]);
  const unacknowledged = Array.from({ length: 33 }, (_, i) => ({ seq: i + 1, convId: i === 0 ? "a" : `d${i}` }));
  assert.equal(forgetErased(memory, unacknowledged, 0), 33);
  assert.equal(memory.has("a"), false);
  assert.equal(memory.get("live")?.draft, "keep");
});
