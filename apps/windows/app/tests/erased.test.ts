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
