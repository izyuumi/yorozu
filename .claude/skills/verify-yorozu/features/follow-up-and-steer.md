# Follow-up queue and steer

The user sends another message while the agent is still working on the first. The host does not start a second run beside the first: OpenClaw defers the message to the active run, either as a follow-up, which runs after the first turn ends and gets its own reply, or as a steer of the running turn (the plugin's ledger records which, `deferredToActiveRun`). In the app both messages show as sent and delivered at once; typing follows the host through both turns and is gone after the last reply.

This is the host's queue for messages. `apps/ios/Tests/RequestQueueTests.swift` tests something else: the app's queue of `history` requests.

Proof status: nothing here is proven. No recipe below has been run to green.

## Sub-features

- `follow-up-delivered` marks the second message delivered while the first turn still runs.
- `follow-up-runs-after` shows the first reply, then typing again, then the second reply, in that order.
- `follow-up-typing-clears` shows no typing indicator after each reply until the host raises it for the next run, and none after the last reply.
- `steer` shows the steering message delivered, no failed row for it, and no typing indicator after the turn's last reply. What else a steered turn must show is not written down yet; settle that with the owner before proving it.

## How to get to it (user POV)

- Send a message. While the three dots show, type a second message and tap Send.
- Both rows show Delivered. The first answer arrives, the dots return, the second answer arrives.

## Driving it with bin/drive

Preconditions:

- Paired (`bin/drive pair`).

- **Blocked on the fake host.** `testdata/chat-turn/follow-up-while-turn-runs.json` is the trace for `follow-up-delivered`, `follow-up-runs-after` and `follow-up-typing-clears`. `bin/drive turn` refuses it: the trace has a second `send` step, and a `turn` sends once and then only watches. It needs a `turn` that sends the trace's second message when the trace says so and asserts the checkpoints between the two replies.
- **Blocked on the isolated gateway.** The fixed reply backend answers in about 4 seconds and the order of two fixed replies cannot be told apart. It needs a reply backend that holds the first run open and answers each message with its own text. Whether OpenClaw queues or steers a mid-run message is its own setting; record which one the profile uses with the evidence.
- **Not a substitute.** One drive runs at a time, so a second message cannot be sent while `bin/drive turn` watches the first. Do not report a follow-up as driven from two separate turns.

## Gotchas

- A reply carries no turn id. A late reply of the first turn clears the second turn's typing until the host's next keepalive (accepted limit, `late-reply-of-previous-turn.json`). Do not fail a follow-up proof on that gap.
- The follow-up's `run_started` comes only when its run starts. Until then the app shows the message delivered and nothing else; that is not a stall.
- No trace covers steer yet. A steer bug gets its own trace first ([ADR 0034](../../../../docs/adr/0034-test-conventions-and-fixtures.md)).
