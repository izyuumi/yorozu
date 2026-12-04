# Hybrid X25519 + ML-KEM-768 Noise handshake (pq-hybrid-kex)

Author: Yorozu, 2026-12-04. Status: engineering calls decided; 2 product questions with Yumi (see section 12).

## 1. Problem
Every Yorozu session runs Noise_IK_25519_ChaChaPoly_SHA256. The host is the TS plugin (`plugins/openclaw-yorozu/src/wire.ts`, the responder). The initiators are YorozuWire `Wire.swift`, the browser `apps/web/browser/src/wire.mjs`, and Windows `apps/windows/core/src/wire.rs` (snow 0.10). The confidentiality of every session rests only on X25519. An attacker who records relay traffic today (Cloudflare edge, the 24 h relay buffer, a LAN on the direct path) can decrypt it once X25519 falls. Outer TLS to relay.yumi.to already negotiates X25519MLKEM768 through Cloudflare, but TLS ends at Cloudflare and doesn't cover the direct path. So the E2E layer has to be PQ on its own.

## 2. Handshake: Noise IK with a KEM step
- Name: `Noise_IKhfs_25519+MLKEM768_ChaChaPoly_SHA256`. The name goes into h at init, so a PQ transcript can never share keys with a classical one.
- Prologue: `yorozu-pq1|{room}|{b64u(deviceSigningPub)}`. The browser uses `yorozu-browser-pq1|...`.
- Pattern (I = device, R = host, R's static key known in advance):
  - pre-message R to I: s
  - msg 1, I to R: e, es, e1, s, ss, payload
  - msg 2, R to I: e, ee, ekem1, se, payload
- Token `e1`: I generates a fresh ML-KEM-768 keypair for every handshake and sends `EncryptAndHash(ek)` (1184 bytes plus a 16-byte tag, under the es key).
- Token `ekem1`: R runs `(ct, ss_kem) = Encaps(ek)`, sends `EncryptAndHash(ct)` (1088 + 16 bytes), then runs `MixKey(ss_kem)`. I runs `DecryptAndHash`, then `Decaps`, then `MixKey(ss_kem)`.
- Effect: the chaining key, and so both split keys, depends on es, ss, ee, se and ss_kem, with the whole transcript (ek and ct included) in h. Breaking X25519 later leaves ss_kem unknown, because dk never leaves I and is dropped right after msg 2. Breaking ML-KEM alone still leaves today's X25519 security. This is the Noise HFS construction, with ML-KEM-768 in place of Kyber.
- Why not X-Wing: Noise already runs ephemeral X25519 (ee), so X-Wing would do X25519 twice. Plain ML-KEM-768 folded into the chaining key is the standard hybrid (Noise HFS, and the same idea as PQXDH and PQ3), and every platform library ships ML-KEM-768.
- Payloads: msg 1 keeps `{ts, proof?}`. msg 2 gets `{kex:"pq1"}`, so the transcript confirms the mode on both sides.
- Session layer: unchanged. The box frame stays 0x13 with the same ChaCha20-Poly1305 counter nonces, so nothing above the handshake changes.

## 3. Frames
- New init 0x15 and response 0x16. The browser PQ init is 0x25.
- Bodies follow the 0x11 and 0x12 layout (deviceSigningKey plus the Noise message, or sid plus the Noise message). The new minimum lengths are init 32 + 32 + 1200 + 48 + 16 and response 8 + 32 + 1104 + 16, with the maximum still 65,535 per Noise message.
- Old decoders reject an unknown first byte (`decodeFrame` in TS returns null, Swift accepts only 0x11 to 0x13, Rust matches on 0x11). So an old host silently drops a PQ init, and an old client never sees 0x16.
- The relay is untouched: it only checks the Ed25519 sig over the opaque payload.

## 4. Negotiation and downgrade protection
- Capability: the host lists `pq-kex-1` in `peer_info` (ADR 0002) once it accepts PQ inits. The QR pairing payload adds `pq=1` and keeps its version (`v=3`, and `v=4` for browser invites): `v=4` already means a browser invite, and the Swift and Windows readers refuse any other `v`. Readers ignore unknown params, so the payload keeps working everywhere.
- Client decision: if the host has been seen with `pq-kex-1` (from an authenticated peer_info or a QR with `pq=1`), the client pins the host's static key to `pq1` and from then on sends only PQ inits. A pinned client never falls back to classical. If PQ fails, it shows "Your Mac's Yorozu plugin is older than this app. Update it to reconnect." and retries the PQ handshake on its normal backoff.
- Unpinned clients (first connect after upgrading the app, against a host that might be old) send the classical init, read peer_info, pin, then right away close and reconnect over PQ, so the upgrade happens on the same launch.
- Host decision: when a device key completes its first PQ handshake, the host records `kex: "pq1"` on that device's entry (the same store as the allowlist, ADR 0004). From then on it refuses classical inits from that key and logs `classical refused (pinned)`.
- Strict mode: the host setting `yorozu.strictPq` (default false) refuses every classical init. A later release flips the default when Yumi says so.
- Why this beats "try PQ, fall back on timeout": a fallback that works for anyone who can drop packets is exactly a downgrade. Pins are learned only from authenticated channels: the encrypted peer_info, which an active attacker can't forge today, or the QR scanned in person.
- Visibility: the device list (`yorozu devices` CLI and the app's device screen) shows kex per device, so it's clear when strict mode is safe to turn on.

## 5. Libraries (decided)
- TS plugin and browser: `@noble/post-quantum` (ml_kem768), exact version pinned. It's the same author and audit line as the `@noble/ciphers` already in the browser, it's pure JS, and it doesn't depend on the Node version the user's OpenClaw runs. Node's `crypto.encapsulate` exists only on newer Node, and a second code path isn't worth it.
- Swift: CryptoKit `MLKEM768` behind `if #available(iOS 26, macOS 26, *)`. On iOS 18 to 25 and macOS 15, vendor pq-code-package `mlkem-native` (C, Apache-2.0/MIT, the same code AWS-LC uses) as a SwiftPM C target inside YorozuWire, with one Swift `MLKEM768Backend` protocol over both. Don't use a single-maintainer pure-Swift ML-KEM package. swift-crypto's `_CryptoExtras` ML-KEM has the same 26+ availability, so it doesn't help.
- Rust (Windows): RustCrypto `ml-kem`, exact version pinned, in the same family as the chacha20poly1305, hkdf and sha2 crates already used. snow 0.10 can't do ML-KEM-768 HFS, so write the PQ handshake by hand over those primitives, mirroring the TS SymmetricState. Keep snow for the classical path until classical goes away.
- Randomness: the platform CSPRNG only (getRandomValues, SecRandom, getrandom). Deterministic seeds are for tests only, behind test-only APIs.

## 6. Migration of paired devices
- There's no re-pair and no key change. Device and host static and signing keys stay. The PQ secrecy comes from the per-handshake ML-KEM keypair, so existing pairings just upgrade on their next connect (see 4).
- Sessions already open stay classical until they reconnect. Every app launch, network change and relay reconnect already does a fresh handshake, so no forced teardown is needed.

## 7. Push previews (Part D)
- Today the preview key is HKDF over static-static X25519 (`push.ts` `previewKey`, `PushPreview.swift`). The previews go through APNs, so they can be harvested.
- After a PQ handshake, both sides derive `pk = HKDF(ck_final, "yorozu-push-preview/pq1")` and an 8-byte id `kid = SHA256(pk)[0..8]`.
- The host keeps the latest pk per device. The device keeps its last 2 in the shared keychain for the notification service.
- PQ previews carry `k: kid`. Devices without a PQ pk keep the classical preview key, so the change is backward compatible.

## 8. Non-goals and why
- PQ signatures (ML-DSA) for Ed25519 frame signatures, relay auth and identity: harvest-now-decrypt-later is a confidentiality threat, and signatures only matter while they're being checked. A future quantum attacker can't go back and forge a session that already happened. ML-DSA-65 signatures are 3.3 KB on every frame, and the relay verifies Ed25519, so switching would break relay compatibility. Revisit when Apple, Cloudflare and Node all ship ML-DSA and a relay protocol v2 is planned anyway.
- Device-code pairing letters (ephemeral X25519 through the relay mailbox, 10 min TTL): they carry short-lived pairing material whose value is its authenticity at the moment of pairing. Decrypting it years later gives nothing usable, because the token has expired and the static keys are public anyway. Low harvest value, so it's left as is.
- At-rest data: the Windows store and the keychains use 256-bit symmetric keys (ChaCha20-Poly1305), which are already PQ-adequate. The relay's 24 h buffer holds E2E ciphertext, so it becomes PQ once the sessions are.
- Windows outer TLS: rustls uses the `ring` provider, so TLS from the Windows client to the relay is classical. It doesn't matter once the E2E layer is PQ. Switching to aws-lc-rs plus prefer-post-quantum is a separate, optional follow-up.
- Periodic in-session rekey: sessions last one connection. Not needed for PQ.

## 9. Rollout
1. PR 1, plugin (responder): it accepts PQ and classical and advertises `pq-kex-1`. Released with the next Mac beta and host build after Yumi's go. Clients are unchanged, so nothing breaks.
2. PR 2, Swift clients: they pin and upgrade on next connect. Mac and iOS release after Yumi's go.
3. PR 3, Windows and browser: Windows installer and deploy-web after Yumi's go.
4. PR 4, push previews.
5. Later: flip the `strictPq` default to true when every one of Yumi's devices shows pq1 and Yumi decides. Remove the classical code in a release after that.

The relay is never redeployed for this work.

## 10. Tests
See section 11. Add one more: a test that every handshake message 1 has a distinct ek (no keypair reuse), and that the dk is zeroed or dropped once msg 2 is done (Rust: zeroize; Swift and TS: no reference kept).

## 11. Acceptance checks
- Shared vectors: one JSON fixture, consumed by the TS plugin, Swift, Rust and browser tests, with fixed X25519 ephemerals, a fixed ML-KEM-768 seed (d, z) and fixed encapsulation randomness m. Each initiator reproduces the init frame bytes, and the TS responder reproduces the response bytes, h and both split keys. Run with `npm test` in plugins/openclaw-yorozu, `swift test` in packages/YorozuWire, `cargo test -p` on the Windows core crate, and the apps/web/browser tests. All green.
- ML-KEM KATs: each ML-KEM backend (noble in TS and browser, RustCrypto ml-kem, CryptoKit, mlkem-native) passes the FIPS 203 / ACVP ML-KEM-768 keygen, encaps and decaps vectors in its own test suite.
- Interop: a live handshake plus 100 box frames each way between the new TS host and (a) the Swift client, (b) the Rust Windows core (apps/windows/conformance/host), (c) the browser client. All of these run in CI.
- Downgrade-attack tests (each fails closed with a typed error, never a silent classical session):
  1. A client pinned to pq1 whose PQ init gets no answer, or gets a classical (0x12) response, refuses, and never sends a classical init on its own.
  2. A host refuses a classical init (0x11, 0x03 or 0x21) from a device key pinned to pq1.
  3. A flipped byte in ek, ct or the PQ prologue breaks the handshake (AEAD failure).
  4. Splicing a classical message 1 with a PQ message 2, or the other way round, fails.
  5. With strict mode on, the host refuses every classical init.
- Old-client compatibility: the existing compat fixtures and tests pass unchanged, and a new test shows a classical client (both the legacy v3 and unversioned 0x11 formats, plus browser 0x21) still pairs and syncs with the new host when strict mode is off. An old host (the current origin/main plugin, pinned in a fixture) ignores the 0x15 init, and an unpinned new client connects to it classically.
- No re-pair: an already-paired device upgrades to pq1 on its next connect, with the same room, device keys and pairing entry. There is a test for this on Swift and on Rust.
- Relay: the `npm test` (vitest) suite in apps/relay is green, with no files under apps/relay changed. Add a conformance test only if it lives outside apps/relay, or Yorozu has okayed it.
- Rate and timing: on an iPhone simulator, a PQ handshake adds under 20 ms compared with classical (log the measurement in the PR).

## 12. Open product questions
- minimum OS. The default is to keep iOS 18 and macOS 15, using CryptoKit MLKEM768 on 26+ and a vendored mlkem-native C target on 18 to 25. Yorozu is asking Yumi and will send the answer in a follow-up handoff. If he picks raising to 26, drop the fallback.
- when to turn on strict PQ-only. Yorozu is asking Yumi. Build the setting with default off either way.

## 13. Implementation notes
- Packaging (found while implementing, 2026-12-04): the host plugin has no runtime dependencies and release-host ships it as a source archive (index.ts, setup-entry.ts, openclaw.plugin.json, package.json, README.md, src) with no node_modules. So `@noble/post-quantum` 0.7.1 (and the `@noble/hashes` SHA-3 code it needs) is vendored under the plugin's src/vendor with its MIT license, instead of an npm dependency: only the files ml_kem768 needs, unchanged except that package import specifiers become relative paths. The library and version are the decided ones; only the delivery changes. The browser takes it as a normal pinned npm dependency.
- Shared vectors live in packages/YorozuWire/Tests/YorozuWireTests/Fixtures/pq-hybrid-kex.json, next to the existing shared wire fixtures.
- QR version (found while implementing, 2026-12-04): the first draft said "QR pairing payload v4". `pairingQuery` already emits `v=4` for browser invites, `QrPayload.decode` in Swift accepts only `v=1` and `v=3`, and the Windows link parser only `v=3`, so a v4 bump would break pairing on every app. Section 4 now keeps the version and adds `pq=1`.
- Delivery: four PRs (A plugin responder, vectors and this doc; B Swift initiator; C Windows Rust core and browser initiators; D push previews). None is merged without Yumi's go, because each merge starts a release or deploy.

## 14. Spec review (EGM, 2026-12-04) and what was done with it
The EGM review of this document (0 tool violations) raised 7 blockers and 10 majors. Dispositions:
- Applied in PR A because the code proved them: the QR version stays and only `pq=1` is added (A1, see section 13); the browser's confirmation `peer_info` lists `pq-kex-1` (A4); the vendored noble files pass the comments and standalone type checks (A5); the setting is `channels.yorozu.strictPq` in the plugin schema, default false, with a row in docs/setup.md (A11, first half); refusals use the hub's drop path, never the relay revoke, and never close a live session (A3, minimum form).
- Applied in tests: a FIPS 203 encapsulation-key check failure is a typed handshake error (A12), length boundaries, strict default off, no revoke on refusal, re-pair clears the pin, and each Swift ML-KEM backend is tested directly so CI exercises the one that ships on iOS 18 to 25 (A9) as well as CryptoKit.
- Blocked, needs Yorozu's call: Part D as written needs a relay change. The relay's preview parser keeps only `n` and `c` per device and drops any other field, so `k: kid` never reaches the device. A no-relay-change option is to drop `kid` and have the notification service try its stored PQ keys, then the classical key (AEAD trial decryption). The review proposed a device-generated preview key sent once over a pq1 session instead (A2). PR D waits for the decision.
- Left as decided, for Yorozu to reopen if wanted: the per-device host pin (A3), the same-launch reconnect for unpinned clients (A8), the `{kex:"pq1"}` msg 2 payload (A12), showing kex in the apps' device screens (A16), and the plan to flip the strict default later (A11, second half).
- Document-quality items not applied, since this is Yorozu's design text: per-PR file lists (A6), goals and accepted risks (A7), corrections to the security reasoning in sections 2 and 8 (A10), the fixture schema and intermediate values (A13), library audit notes (A14), and readability (A17, A20). The full report is kept with the review run.


## 15. Push previews (as built)
Yorozu chose the device-generated key (option b), so section 7's `kid` design is replaced and the relay stays unchanged.
- Capability: the host lists `pq-push-1` in `peer_info`.
- Device (iPhone and iPad, the platforms whose notification service decrypts previews): on every new pq1 session with a host listing `pq-push-1`, the app draws a fresh random 32-byte key from the system CSPRNG, writes it to the keychain item the notification service reads (the new key becomes `current`, the old `current` becomes `previous`, with the rotation time), and only then sends it once as `push_preview_key` `{key: b64u}`. It never sends one over a classical session. Unpairing and re-pairing delete the stored keys.
- Host: the hub refuses `push_preview_key` on a classical session with `unsupported` and stores nothing. On a pq1 session the key goes on the device's entry in the `devices` store (next to the kex pin), each new key replacing the last; re-pairing writes a fresh entry without it. That device's previews are sealed with HKDF-SHA256(ikm = device key, salt = "yorozu-v1", info = "yorozu-push-preview/pq1", 32 bytes) in the existing `{n, c}` format. Devices without a PQ key keep the classical key; a device with one never gets a classical-key preview.
- Notification service: AEAD trial decryption with `current`, then `previous` while less than 72 hours have passed since the rotation, then the classical key; the first that authenticates wins.
- Unchanged: the relay (it still forwards `{n, c}` only), Windows and the browser (no APNs previews).
- Tests: `test/pq-push.test.ts` and `test/push-preview.test.ts` in the plugin; `PushPreviewTests` and `PQRelayTests` in YorozuWire, with a pq case in `Fixtures/push-preview.json` generated by the TS side and opened in Swift.
