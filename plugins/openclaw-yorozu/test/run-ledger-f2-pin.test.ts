import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const logPath = join(dirname(fileURLToPath(import.meta.url)), "../../../docs/formal/run-ledger/not-lost-after-delivered.log");

test("F2: NotLostAfterDelivered is pinned as known-failing after a restart with a durable accepted record", () => {
  const log = readFileSync(logPath, "utf8");
  assert.match(log, /Error: Invariant NotLostAfterDelivered is violated/);
  const start = log.indexOf("State 8: <GatewayRestarts");
  const end = log.indexOf("1004 states generated");
  assert.ok(start >= 0 && end > start, "expected the GatewayRestarts counterexample state");
  const last = log.slice(start, end);
  assert.match(last, /\n\/\\ boot = 2\n/);
  assert.match(last, /\n\/\\ acked = TRUE\n/);
  assert.match(last, /\n\/\\ turn = "idle"\n/);
  assert.match(last, /\n\/\\ runs = 0\n/);
  assert.match(last, /mem = \[boot \|-> 1, st \|-> "accepted"/);
});
