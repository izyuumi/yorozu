import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";

const { historyPage } = await import("../src/history.ts");

test("a newest page filtered to zero items still advances Older across raw events", async () => {
  const convId = "00000000-0000-4000-8000-000000000912";
  const sessionId = "generation-history";
  host.sessions.set(`agent:main:yorozu:direct:owner:thread:${convId}`, { sessionId });
  host.transcripts.set(sessionId, [
    { seq: 2, type: "message", message: { role: "user", content: "visible" } },
    ...Array.from({ length: 60 }, (_, i) => ({ seq: 10 + i, type: "internal" })),
  ]);
  const read = (cursor: { before?: number; after?: number }, versioned = true) =>
    historyPage({}, "main", { convId, ...cursor }, undefined, versioned);
  const newest = await read({});
  assert.deepEqual([newest.items, newest.more, newest.lowestScannedSeq], [[], true, 10]);
  const older = await read({ before: newest.lowestScannedSeq });
  assert.deepEqual([older.items.map(i => i.seq), older.more, older.lowestScannedSeq], [[2], false, 2]);
  assert.equal("lowestScannedSeq" in await read({ before: 2 }), false);
  assert.equal("lowestScannedSeq" in await read({ after: 2 }), false);
  const legacy = await read({}, false);
  assert.deepEqual([legacy.items.map(i => i.seq), legacy.more], [[2], false]);
  assert.equal("lowestScannedSeq" in legacy, false);
});
