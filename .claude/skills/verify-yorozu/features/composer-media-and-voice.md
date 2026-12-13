# Composer, attachments and voice

The composer keeps the user's draft while adding or removing media, and inserts or sends recognized speech only when requested.

## Sub-features

- Add and remove an attachment before send; compare the sent attachment with its synthetic source.
- Reply to an existing message and follow its quoted target.
- Enable voice input, dictate, insert text, cancel, and check that a failed transcription preserves a retry path.

## How to get to it (user POV)

Open a paired test conversation. Use the composer attachment button or paste, reply through the message menu, or enable Voice Input in Settings and tap the mic.

## Driving it with bin/drive

- **Automated component proof:** the `app` check includes [attachment flow](../../../../apps/ios/Tests/AttachmentFlowTests.swift) and [voice sends](../../../../apps/ios/Tests/VoiceSendsTests.swift). `swift test --package-path packages/YorozuVoice` covers transcript handling independently.
- **System gap:** the default simulator smoke does not drive the file picker, share extension, microphone or downloadable models. Exercise those manually on an isolated device with a public fixture image or synthetic audio; otherwise report them as not run.
- Capture draft before/after and the sent fixture or cancellation state, plus host receipt when the scenario sends.

## Gotchas

- A compile does not prove microphone permission or model availability. The [compile guide](../../../../docs/release.md#compile-checks) documents simulator exclusions.
- Do not use the owner's photo library, recordings or clipboard.
