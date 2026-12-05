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

HostClaims covers every no-record claim (HostClaimsLate is folded in). PrepareRun then AgentRunStart models onPreparedAgentRunStart (openclaw agent-run-start.ts:6).

## Marker-first requeue

Requeue is marker first (`ledger.ts` `mark`, used by the start-up sweep and by a duplicate claim of an earlier boot's accepted record). The sweep or claim writes `requeued` and waits for that write (`turn = "marking"`).

- `MarkerLanded`: the marker is on disk. Only now does the code register the retry copy and hand the message to admission (`turn' = "handing"`).
- `MarkerFailed`: the marker write failed. No copy is registered and nothing runs. Memory is put back to the disk record and the record is written as owed Interrupted (`turn' = "closing"`).
- `CloseLanded`: that write is on disk. Interrupted is owed and no later boot requeues.
- `CloseFailed`: that write failed too. Memory is the disk record again, and the store is what it was before this boot. A later claim or boot can requeue it once, and again only after its own marker landed.

The table above and the `.log` files in this directory were recorded before these four steps were added to `RunLedger.tla`. The maintained copy of the model, its configs and its check are in `.claude/skills/verify-yorozu-run-ledger/`.

A failed accepted write resolves `bounded()` immediately (`persist()` logs the error and fulfills the promise). That is the same residual family as a slow accepted write whose 2 s deadline fires, then a restart before the write lands: delivered can go out, and the record may not be on disk to sweep. That slow-store-plus-restart case is the pinned residual, covered by the behavioural test in plugins/openclaw-yorozu/test/hub-ledger.test.ts (`residual: a slow accepted write can be delivered, then lost across a restart before it lands`), not by weakening OfficialF2.

## Delivery promise for Interrupted

The Interrupted report goes only to the device that sent the message, only to a capable app (one whose `peer_info` lists `session-report`), and only within 24 hours of the original send. The send is best-effort: the entry is settled once the report is handed to the relay, and the relay does not buffer frames to the app, so a session that drops at that moment loses the row and falls back to the awaiting window. An owed notice survives later host restarts until then (`restart-sweep.test.ts`, `an owed Interrupted survives a later host restart …`). An owed notice dropped by age (24 h, at `load` or at the claim prune) or evicted at the 10,000-entry cap is logged as `yorozu: turn interrupted expired <messageId> too old` or `… trimmed`; records that were not owed are dropped without a line. The report's `turnStatus` check has the same 1.5 s timeout as the transcript check; on a timeout it logs `yorozu: turn report check slow <messageId>`, leaves the entry owed and moves on.

## Residual: every ledger write fails

If every ledger write fails, PrepareRun has already put the user message in the transcript, and then the host restarts and the client resends, `claim` finds no record but finds the message in the transcript. The claim is a settled duplicate, so the message is never run again and never reported as Interrupted: the device sees ✓✓ and the awaiting window ends the row. This is the existing no-record + `found` path, named here as a residual (`restart-sweep.test.ts`, `residual: with every ledger write failing …`).

## Later work (not this PR)

- A Report liveness property: fair Report, `acked ~> runs > 0 \/ reported`.
- An incremental transcript scan past the cached rev. The claim path still rescans the transcript per message, and the timeout cannot cancel a synchronous read.
- A behaviour test in place of the `relay.ts` source grep in `keyed-queue.test.ts`.
