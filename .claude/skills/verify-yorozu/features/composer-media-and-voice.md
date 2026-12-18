# Composer, attachments and voice

The composer keeps the user's draft while adding or removing media, and inserts or sends recognized speech only when requested.

## Sub-features

- Add and remove an attachment before send; compare the sent attachment with its synthetic source.
- Display a remote file on an incoming reply.
- Reply to an existing message and follow its quoted target.
- Enable voice input, dictate, insert text, cancel, and check that a failed transcription preserves a retry path.

## How to get to it (user POV)

Open a paired test conversation. Use the composer attachment button or paste, reply through the message menu, or enable Voice Input in Settings and tap the mic.

## Driving it with bin/drive

- **Automated component proof:** the `app` check includes [attachment flow](../../../../apps/ios/Tests/AttachmentFlowTests.swift) and [voice sends](../../../../apps/ios/Tests/VoiceSendsTests.swift). `swift test --package-path packages/YorozuVoice` covers transcript handling independently.
- **System gap:** the default simulator smoke does not drive the file picker, share extension, microphone or downloadable models. Exercise those manually on an isolated device with a public fixture image or synthetic audio; otherwise report them as not run.
- Capture draft before/after and the sent fixture or cancellation state, plus host receipt when the scenario sends.

### Inbound file display candidate

Start each trial with `bin/up --fake-host`, `bin/doctor` and `bin/drive pair-paste-code`. Use the reported run ID for `bin/down <run id>` at the end of each trial.

1. Run `bin/drive turn reply-with-attachment`. Expect exit 0. In the numbered host log, check `conv_update` → `reply` with one session each. Match the conversation and message IDs, timestamp, and the single attachment ID, name, MIME type and size to the completed host transcript. The checkpoint screenshot and AX tree must show `See attached.`, the button `report.txt, 42 bytes · Tap to download`, then `Reply`, `Copy as Markdown` and `React`.
2. On a fresh paired run, run `bin/drive turn reply-with-attachment --drop-reply-attachment`. Require exit 1 and the action JSON error `Error: Missing attachment report.txt`. Keep the checkpoint screenshot and AX tree showing the same text and actions with the file absent. The host log must show `drop-reply-attachment` with one recipient, unchanged reply fields and the omitted file still in the completed host transcript.
3. On another fresh paired run, drive `reaction-both-ways`, `rename-archive-round-trip`, then `reply-with-attachment` twice with `bin/drive turn <id>`. Check that the rename log retires the reaction conversation and the second attachment log retires the first attachment conversation by mapped ID. The runner waits for the retired `Reports` row to disappear before it opens the next replay.
4. Run `bin/ci` with no arguments for the vanilla smoke. Check its usual `delivered`, `typing`, `reply`, `typing-gone` and `quiet` screenshots.

For both trials the fake host withholds the mapped reply from history until the display checkpoint is validated and `/finish` succeeds. The `trace-done` log records `historyRowsWithheld`. The negative trial continues to omit the mapped file from history after finish. An unfinished replay blocks requests to start another replay on the same host. Release that run with `bin/down <run id>` and start a fresh one to retry.

Keep the numbered host excerpts, action JSON, `*-attachment-ui.json` and `*-attachment-screen.png` under `evidence/send-and-reply/`. The simulator proof is pending. Its scope is inbound display. The 15-minute tail belongs to the virtual-clock unit replays, and downloading the file requires a separate proof.

### Missing uploaded file (focused simulator trial)

On a fresh `bin/up --fake-host` run, use `bin/doctor`, `bin/drive pair-paste-code` and `bin/drive turn attachment-missing`. Always release that run with `bin/down <run id>`. The trace is also included in `--all-traces`; the [expanded iOS 27.2 simulator run](https://github.com/izyuumi/yorozu/pull/1078) passed.

The runner stages a 42-byte synthetic `report.txt` in the owned simulator’s temporary app directory and pastes its file URL through the composer. In `evidence/send-and-reply/`, check the numbered host log for matching bytes and attachment metadata, the delivered message ID, its `attachment_missing` warning and the subsequent live reply. The fake host discards only that uploaded file and withholds history until both UI checks pass. Check the screenshots and both `*-upload-ui.json` trees for the local file, caption and warning without Resend, then the same rows plus “Please attach the report again.” The virtual-clock suite covers the 15-minute tail. The trial exercises paste and upload only, leaving the Files chooser and real agent behavior unverified.

## Gotchas

- A compile does not prove microphone permission or model availability. The [compile guide](../../../../docs/release.md#compile-checks) documents simulator exclusions.
- Do not use the owner's photo library, recordings or clipboard.
