# RunLedger coverage (PR #790 review)

TLC2 2026.11.28.004411, 2026-11-29 17:03 JST.

| Config | Invariants | Result | States (gen / distinct / depth) |
|---|---|---|---|
| f1.cfg (MaxBoots=2, writes may fail, deadlines may fire, includes HostClaimsLate) | TypeOK, RunsAtMostOnce | PASS | 33207 / 6644 / 23 |
| f1b3.cfg (MaxBoots=3, same flags) | TypeOK, RunsAtMostOnce | PASS | 73719 / 14138 / 25 |
| silently-lost-witness.cfg (MaxBoots=3, durable writes flushed before restart) | TypeOK, NoSilentSettle, NotSilentlyLost | PASS | 16246 / 4221 / 22 |
| not-lost-after-delivered.cfg (official F2 gate, durable writes, no accept deadline) | TypeOK, NotLostAfterDelivered | KNOWN FAILING | 1004 / 377 / 12 |

NotLostAfterDelivered (`~(acked /\ runs = 0 /\ turn = "idle")`) fails after a restart while a durable accepted record is still waiting for the start-up sweep to requeue it (trace: acked, boot=2, turn=idle, mem.st=accepted). That is a gap in the state invariant, not a lost durable record. The official gate is kept as this known-failing config rather than weakened. The witness config records that the sweep still recovers the message.

HostClaimsLate (a claim after the 10-minute awaiting window) now checks the transcript, so RunsAtMostOnce holds. PrepareRun then AgentRunStart models onPreparedAgentRunStart (openclaw agent-run-start.ts:6). Requeue is not atomic; the persisted `requeued` flag makes it idempotent.

The known-failing counterexample is pinned by plugins/openclaw-yorozu/test/run-ledger-f2-pin.test.ts against not-lost-after-delivered.log.
