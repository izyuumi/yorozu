# RunLedger coverage

TLC2 2026.11.28.004411, `-workers 1`, 2026-11-30 23:51 JST.

| Config | Invariants | Result | States (gen / distinct / depth) |
|---|---|---|---|
| f1.cfg (MaxBoots=2, writes may fail, deadlines may fire) | TypeOK, RunsAtMostOnce | PASS | 44634 / 10058 / 24 |
| f1b3.cfg (MaxBoots=3, same flags) | TypeOK, RunsAtMostOnce | PASS | 105807 / 22208 / 26 |
| f2.cfg (official F2, MaxBoots=2, durable writes, no accept deadline) | TypeOK, OfficialF2 | PASS | 10795 / 3076 / 22 |
| f2b3.cfg (official F2, MaxBoots=3, same flags) | TypeOK, OfficialF2 | PASS | 22613 / 6429 / 23 |
| silently-lost-witness.cfg (MaxBoots=3, durable writes) | TypeOK, NoSilentSettle, NotSilentlyLost | PASS | 22613 / 6429 / 23 |
| not-lost-after-delivered.cfg (original-strength NotLostAfterDelivered, durable writes, no accept deadline) | TypeOK, NotLostAfterDelivered | Expected violation before sweep | 237 / 119 / 7 |
| signin-f1.cfg (MaxBoots=3, writes may fail) | TypeOK, RunsAtMostOnce, SignInNeverAccepted | PASS | 3613 / 907 / 14 |
| signin-not-f2.cfg (MaxBoots=2, durable writes) | TypeOK, OfficialF2 | Expected violation after sweep | 285 / 137 / 8 |

OfficialF2 is `~swept \/ mem.st = "interrupted" \/ NotLostAfterDelivered`. The original-strength `NotLostAfterDelivered` (`~(acked /\ runs = 0 /\ turn = "idle")`) still fails after a restart, before the start-up sweep, with a durable accepted record. That window is unreachable as a product state (the sweep always runs before the relay accepts messages). `Earlier \/ NotLostAfterDelivered` covers that gap, but still fails after the sweep owes Interrupted (turn stays idle and runs stays 0). OfficialF2 treats an owed Interrupted as recovery and therefore passes.

HostClaims covers every no-record claim (HostClaimsLate is folded in). PrepareRun then AgentRunStart models onPreparedAgentRunStart (openclaw agent-run-start.ts:6). Requeue is not atomic; the persisted `requeued` flag makes it idempotent.

A failed accepted write resolves `bounded()` immediately (`persist()` logs the error and fulfills the promise). That is the same residual family as a slow accepted write whose 2 s deadline fires, then a restart before the write lands: delivered can go out, and the record may not be on disk to sweep. That slow-store-plus-restart case is the pinned residual, covered by the behavioural test in plugins/openclaw-yorozu/test/hub-ledger.test.ts (`residual: a slow accepted write can be delivered, then lost across a restart before it lands`), not by weakening OfficialF2.

## Sign-in (`/login`)

A new sign-in goes straight to `settled` and waits for the write. A durable write lets the hub dispatch. If the write fails, the hub broadcasts `delivered`, then sends `run_failed` without dispatch. The model counts dispatch once and abstracts the conversation handler's reply or failure. The design requires a sign-in to stay out of temporary-failure retries and restart replay. Tests cover durable settlement, a rejected write, and the duplicate and sweep decisions after restart. [Design](../../../docs/designs/in-app-llm-login.md#L115) · [Sign-in tests](../../../plugins/openclaw-yorozu/test/signin.test.ts#L225)

In the `signin-not-f2.cfg` trace, settlement lands and the client receives `delivered`. The Gateway restarts before dispatch. The sweep leaves the record `settled` with zero runs and no Interrupted debt, which violates `OfficialF2` as expected for sign-in.

The model starts with an empty ledger. Older plugins can have left an earlier-boot `accepted` sign-in or a sweepable record with a sign-in body. The claim and sweep branches settle those legacy records. Both branches remain outside the model and existing sign-in tests. The model also abstracts early delivery acknowledgments from a duplicate claim while settlement is pending, delivery of `run_failed`, and coalescing across message IDs. [Ledger](../../../plugins/openclaw-yorozu/src/ledger.ts#L193)

## Delivery promise for Interrupted

The Interrupted report goes only to the device that sent the message, only to a capable app (one whose `peer_info` lists `session-report`), and only within 24 hours of the original send. The send is best-effort: the entry is settled once the report is handed to the relay, and the relay does not buffer frames to the app, so a session that drops at that moment loses the row and falls back to the awaiting window. An owed notice survives later host restarts until then (`restart-sweep.test.ts`, `an owed Interrupted survives a later host restart …`). An owed notice dropped by age (24 h, at `load` or at the claim prune) or evicted at the 10,000-entry cap is logged as `yorozu: turn interrupted expired <messageId> too old` or `… trimmed`; records that were not owed are dropped without a line. The report's `turnStatus` check has the same 1.5 s timeout as the transcript check; on a timeout it logs `yorozu: turn report check slow <messageId>`, leaves the entry owed and moves on.

## Queue eviction on reconnect

A late queue eviction does not add any model transition: the turn becomes `settled` and the sweep still skips it. The committed ledger row records the input mode atomically with settlement. Only a durable row can be reported. Reports go to the sender with both input-mode and session-report support and remain subject to the ledger age limit and the channel's live-generation filter. Previously committed rows without an eviction marker are not repaired retroactively.

The transport behavior is checked outside TLC in [input-modes.test.ts](../../../plugins/openclaw-yorozu/test/input-modes.test.ts): the Hub reconnects using a committed ledger snapshot while the separate outcome write is still blocked, and returns the drop without dispatching again. A different device or a peer lacking input modes sees no replay. A rejected settling write must not be replayed. This is not a guarantee of native UI hydration or delivery beyond ledger retention.

## Residual: every ledger write fails

If every ledger write fails, PrepareRun has already put the user message in the transcript, and then the host restarts and the client resends, `claim` finds no record but finds the message in the transcript. The claim is a settled duplicate, so the message is never run again and never reported as Interrupted: the device sees ✓✓ and the awaiting window ends the row. This is the existing no-record + `found` path, named here as a residual (`restart-sweep.test.ts`, `residual: with every ledger write failing …`).

## Later work

- A Report liveness property: fair Report, `acked ~> runs > 0 \/ reported`.
- An incremental transcript scan past the cached rev. The claim path still rescans the transcript per message, and the timeout cannot cancel a synchronous read.
- A behaviour test in place of the `relay.ts` source grep in `keyed-queue.test.ts`.

## Generation and erase

`GenerationLedger` projects one durable ordinary message ID onto two conversations. Conversation A starts live at 1, erases at 2 and recreates at 3. B stays live at 1 so a conversation-only collision has the same generation. A bound claim may target the next generation after a tombstone. Interrupted reports require a live row. Turn 0 represents an absent turn ID. Claim admission and the effect target record what happened at the time of the action so an erase after a valid emission cannot retroactively invalidate it.

| Actions | Implementation and bounds |
|---|---|
| `Claim` | The hub awaits `GenerationHost.bind` before ledger claim. The journal persists the first (conversation, generation, optional turn ID) for the message ID and checks the entire tuple on subsequent binds. A matching resend gets past binding. Duplicate dispatch decisions remain in `RunLedger`. |
| `Start`, `RestartAndSweep`, `OfferInterrupted` | The ordinary accepted write takes its stamp from the body. Bodyless writes inherit it from the prior record. A restart loses callbacks and loads durable rows and bindings. The sweep can requeue an accepted body or owe Interrupted. The ledger takes the report identity from the row. The channel refreshes under serialization and settles a stamped report that no longer matches a live generation. |
| `AdvanceGeneration`, `EmitCallback` | Journal observation of a removed or replacement session advances the generation. A callback can remain runnable across erase. Serialized emit/effect refreshes and checks the bound generation when the callback executes. |
| `Park`, `DrainRetry` | A parked message survives restart. A sweep can also copy an accepted body to the retry store. Draining binds the stored message, consumes the entry and dispatches only on a match. The retry effect records dispatch admission. Later output must still pass the callback check. |
| `Schedule`, `OriginlessSendText` | With no delivery origin the host requires a live conversation and stamps the generation at delivery. The stronger schedule-generation invariant fails for schedule at 1, erase, recreate, deliver at 3. [Contract and #942](../../../docs/ios-relay-contract.md) |

This projection assumes successful durable writes and an already generation-bound ordinary message. It combines reload and sweep, abstracts a successful park, and omits unbound pre-upgrade records, journal rollback, transcript revisions, client filtering and transport delivery. The original model separately explores write failures, deadlines, multiple boots, at-most-once execution and the official recovery gate.

### Proof attempt on implementation head `faf4034c`

The standard `bin/check` verified the pinned 1.7.4 jar. TLC 2.19 with Java 27 and one worker exited 255 on all ten breadth-first searches before generating states. Its fingerprint store tried to open an RMI listener and received `java.net.SocketException: Operation not permitted`. Node 26.12.1 produced the expected missing-transcript replay assertion (two runs, expected one). Overall checker exit was 1. The table at the top records the earlier breadth-first run.

A separate run used the same jar with `-workers 1 -dfid 80` for RunLedger and `-workers 1 -dfid 40` for GenerationLedger. Each positive search reported completion before the level limit. Each negative search exited 12 on its named invariant.

| Config | Depth-first verdict | States generated / distinct |
|---|---|---:|
| f1 | PASS | 506430 / 10058 |
| f1b3 | PASS | 1307629 / 22208 |
| f2 | PASS | 108938 / 3076 |
| f2b3 | PASS | 231725 / 6429 |
| silently-lost-witness | PASS | 231725 / 6429 |
| not-lost-after-delivered | NotLostAfterDelivered violated | 528 / 142 |
| signin-f1 | PASS | 21778 / 907 |
| signin-not-f2 | OfficialF2 violated | 769 / 160 |
| generation | PASS | 39763 / 2015 |
| originless | OriginlessKeepsScheduleGeneration violated | 2063 / 600 |

Six independent scratch mutations produced TLC exit 12 with the production invariants intact. Skipping the existing journal binding check admitted a conflicting identity (`ClaimIdentity`). Losing the turn ID on the started write violated `LedgerIdentity`. Omitting the live-generation filter or dropping the turn ID from an offered report each violated `InterruptedIdentity`. Skipping the callback check or draining a retry without binding each admitted work from generation 1 after erase (`BoundEffectsCurrent`).
