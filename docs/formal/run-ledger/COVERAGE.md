# RunLedger coverage (PR #790 re-review)

TLC2 2026.11.28.004411, `-workers 1`, 2026-11-29 17:47 JST.

| Config | Invariants | Result | States (gen / distinct / depth) |
|---|---|---|---|
| f1.cfg (MaxBoots=2, writes may fail, deadlines may fire) | TypeOK, RunsAtMostOnce | PASS | 44634 / 10058 / 24 |
| f1b3.cfg (MaxBoots=3, same flags) | TypeOK, RunsAtMostOnce | PASS | 105807 / 22208 / 26 |
| f2.cfg (official F2, MaxBoots=2, durable writes, no accept deadline) | TypeOK, OfficialF2 | PASS | 10795 / 3076 / 22 |
| f2b3.cfg (official F2, MaxBoots=3, same flags) | TypeOK, OfficialF2 | PASS | 22613 / 6429 / 23 |
| silently-lost-witness.cfg (MaxBoots=3, durable writes) | TypeOK, NoSilentSettle, NotSilentlyLost | PASS | 22613 / 6429 / 23 |
| not-lost-after-delivered.cfg (original-strength NotLostAfterDelivered, durable writes, no accept deadline) | TypeOK, NotLostAfterDelivered | fails in the pre-sweep gap (not the official gate) | 237 / 119 / (counterexample at restart, swept=FALSE, mem.st=accepted, acked, turn=idle) |

OfficialF2 is `~swept \/ mem.st = "interrupted" \/ NotLostAfterDelivered`. The original-strength `NotLostAfterDelivered` (`~(acked /\ runs = 0 /\ turn = "idle")`) still fails after a restart, before the start-up sweep, with a durable accepted record. That window is unreachable as a product state (the sweep always runs before the relay accepts messages). `Earlier \/ NotLostAfterDelivered` covers that gap, but still fails after the sweep owes Interrupted (turn stays idle and runs stays 0). OfficialF2 treats an owed Interrupted as recovery and therefore passes.

HostClaims covers every no-record claim (HostClaimsLate is folded in). PrepareRun then AgentRunStart models onPreparedAgentRunStart (openclaw agent-run-start.ts:6). Requeue is not atomic; the persisted `requeued` flag makes it idempotent.

A failed accepted write resolves `bounded()` immediately (`persist()` logs the error and fulfills the promise). That is the same residual family as a slow accepted write whose 2 s deadline fires, then a restart before the write lands: delivered can go out, and the record may not be on disk to sweep. That slow-store-plus-restart case is the pinned residual, covered by the behavioural test in plugins/openclaw-yorozu/test/hub-ledger.test.ts (`residual: a slow accepted write can be delivered, then lost across a restart before it lands`), not by weakening OfficialF2.
