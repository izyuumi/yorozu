# Yorozu for Windows

The Windows client for Yorozu: a Tauri 2 app with a Rust core (`core`) that owns sockets, crypto and keys. Its v1 is cut down to pairing by pasted link and chat over the relay. So far the app is a shell: it installs, opens one window and shows the pairing screen, which isn't wired yet.

## Install

Every pull request and every merge to `main` that touches this directory, `.github/workflows/windows-installer.yml` or `scripts/version.sh` builds an unsigned installer.

1. On GitHub, open the pull request's checks or the repository's Actions tab, and pick the newest "Windows installer" run (of the pull request, or of `main`).
2. Under Artifacts, download `yorozu-windows-<commit>` and unzip it. It holds `Yorozu_<version>_x64-setup.exe` (see [Version](#version)). Artifacts are kept for 90 days; "Run workflow" on `main` builds a fresh one at any time. On a pull request build the app's footer shows the first 7 characters of the merge commit GitHub builds, not the head commit in the artifact name.
3. Run the setup. The installer isn't signed, so Windows SmartScreen stops it: choose "More info", then "Run anyway".

The app needs Windows 10 version 1803 or later and the WebView2 runtime. Windows 11 has the runtime built in; on Windows 10 the setup downloads it if it's missing. The app installs for the current user only, into `%LOCALAPPDATA%\Yorozu`, without asking for administrator rights.

Uninstalling keeps the app's data folder (it holds the pairing once pairing lands), so a reinstall is still paired. To remove it too, tick "Delete the application data" in the uninstaller.

## Download the Mac desktop build

1. On GitHub, open a successful **Mac desktop artifact** run from the pull request's checks or the repository's Actions tab.
2. Under **Artifacts**, download and unzip `yorozu-desktop-mac-<sha>`, then unzip the included `Yorozu.app.zip`. This test build runs on Apple silicon.
3. Keep the extracted `Yorozu.app` in its own folder, then right-click it in Finder and choose **Open**. If Gatekeeper blocks the app, go to **System Settings → Privacy & Security** and choose **Open Anyway**.

## Signed Mac build

The **Desktop Mac signed** workflow (`.github/workflows/desktop-mac-signed.yml`) builds a Developer ID signed, notarized and stapled macOS DMG of the Tauri desktop beta (`to.yumi.yorozu.desktop`) on `macos-15`. It runs on `workflow_dispatch` only — never on pull requests, pushes or schedules.

To dispatch a build:

1. Only after the owner approves a build from reviewed `main` and the signing-secret boundary below is enforced, select **Desktop Mac signed** in GitHub Actions and **Run workflow** using `main`.
2. When the run finishes, download the workflow artifact `yorozu-desktop-mac-signed-<commit>` (retained for 90 days).

The job builds with the `ci/macos-signed.json` overlay and `ci/macos-desktop.entitlements` (hardened runtime with microphone and network client entitlements only), verifies the bundle with `ci/macos-signed-check.sh`, notarizes a ZIP of the signed app, and staples the app before replacing the app payload in a temporary writable copy of the Tauri DMG template. It converts that copy back to the original read-only format, preserving the volume, Finder layout, and Applications link. The final image is signed, separately notarized and stapled, and assessed with `spctl`; its app is validated through a private read-only mount before the artifact is uploaded. The source-only and synthetic image fixtures run in the existing Mac artifact PR job without signing credentials. It creates no GitHub release, no tag and no Sparkle update feed. Publishing the DMG anywhere (a GitHub prerelease, the website or an update feed) needs the owner's separate go.

**Remaining gates before real distribution:**

- Approved-ref enforcement is a repository-level secret boundary, not a workflow `if`. A branch may edit its own manually dispatched workflow. Configure a protected deployment environment restricted to the approved `main` ref (not an identically named tag), require an authorized reviewer and prevent self-review/bypass as appropriate, and make the signing credentials available exclusively through that environment or a separately protected release workflow. Coordinate the other release workflows that share the repository's signing/ASC credentials; a job-level ref check alone does not secure those repository-wide secrets. No such settings change is made here. Do not dispatch arbitrary branches with production credentials. See [GitHub deployment environments](https://docs.github.com/en/actions/concepts/workflows-and-actions/deployment-environments).
- The image and embedded bundle checks are not an offline first-launch test. After an authorized real build, test the downloaded artifact on a fresh, isolated Mac with no cached notarization ticket: verify the DMG can be opened and the app can be copied and launched while offline. Do not weaken Gatekeeper. See [Apple notarization workflow guidance](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow/).

## Docs live here

Windows documentation belongs in this directory. `apps/mcp/scripts/generate.ts` builds `apps/mcp/src/content.json` from the root `README.md`, the top-level `docs/*.md` and the plugin README, and a change to that file deploys the website.

## Run

From the repository root:

```sh
pnpm install --frozen-lockfile --filter @yorozu/relay
bash apps/windows/ci/core.sh
```

The install is for the conformance test (`conformance/host/`), which runs the real Node relay from `apps/relay` under Node 24 or later. The script also needs the toolchain pinned in `rust-toolchain.toml`, which rustup installs on first use. The pull request job `windows-core` in `.github/workflows/checks.yml` runs the same script.

The app itself (`app/`: the React UI, and the Tauri shell in `app/src-tauri`) is built, tested, installed and smoke-run on Windows by `ci/app.ps1`, which the "Windows installer" workflow runs. To check the shell on macOS or Linux:

```sh
cd apps/windows/app && pnpm install --frozen-lockfile && pnpm build
cd .. && cargo test -p yorozu-windows
```

The UI has to be built first: the shell embeds `app/dist` at compile time.

## macOS

The same app builds for macOS 15 or later. `app/src-tauri/tauri.macos.conf.json` gives it its own bundle id, `to.yumi.yorozu.desktop`, so it never shares data, Keychain items or updates with the Swift Mac app; `app/src-tauri/Info.plist` adds the Local Network, Bonjour (`_yorozu._tcp`) and microphone descriptions. There is no URL scheme and no updater.

```sh
cd apps/windows/app && pnpm install --frozen-lockfile && pnpm tauri build --bundles app
bash ../ci/macos-dev-sign.sh
```

The build lands in `apps/windows/target/release/bundle/macos/Yorozu.app`; run it from there. Its pairing lives in `~/Library/Application Support/to.yumi.yorozu.desktop`, encrypted with a key stored in the user's default keychain (normally the login keychain; `security default-keychain` shows it) as a generic password, service `to.yumi.yorozu.desktop`, account `pairing-key-v1`. Tests use the service `to.yumi.yorozu.desktop.test.<uuid>` and delete their items. Nothing here writes or deletes the Swift app's data or Keychain items, and nothing reads its data directory.

The login keychain ties that key to the app's code signature. An ad-hoc-signed build gets a new signature on every rebuild, so macOS asks for the keychain password each time. `ci/macos-dev-sign.sh` re-signs the build with a stable self-signed identity, "Yorozu Desktop Dev" (override with `YOROZU_DEV_IDENTITY`), so "Always Allow" survives rebuilds. It refuses any app whose `Contents/Info.plist` does not declare the bundle id `to.yumi.yorozu.desktop`, and signs by certificate fingerprint, stopping if more than one identity has that name. On first run it creates that certificate and key in the login keychain, always the login keychain regardless of the default; it only adds them and never changes or deletes other items. Concurrent runs take turns through a lock file, `~/Library/Caches/to.yumi.yorozu.desktop.dev-sign.lock`, that macOS releases when a run exits. Pass another app path as its first argument. To remove the identity, delete "Yorozu Desktop Dev" in Keychain Access. The identity is for local builds only.

### Using the Mac app's pairing

When the Mac desktop app launches with no pairing of its own, it checks read-only for a completed pairing from the Swift Mac app in the login keychain and offers to copy it into its own store (`~/Library/Application Support/to.yumi.yorozu.desktop`, encrypted by its own `to.yumi.yorozu.desktop` Keychain key). It never modifies or deletes the Swift app's Keychain item, never edits its ACL, and never touches the Swift app's Application Support folder.

- **Allow vs. Always Allow**: If macOS asks for permission to read the Swift app's Keychain item, Yorozu first explains why and only triggers the prompt after you choose **Continue**. Choosing **Allow** once is enough: Yorozu immediately copies the pairing into its own store and will not need to read the Swift item again. Choosing **Always Allow** asks macOS to add this app to the Swift item's ACL, which is unnecessary. Self-signed local builds (`ci/macos-dev-sign.sh`) have no Apple team ID and will prompt again after every rebuild.
- **Fallback and retry**: Skipping the offer or denying the macOS prompt records `{"state":"declined"}` in `import.json` in the desktop data directory so future launches go straight to new-device pairing without re-prompting. Use the **Use Mac app's pairing** button on the new-device pairing screen to try again on demand.
- **Forget, Pair again and Revoked**: Forget and Pair again wipe only the desktop app's copy and rewrite `import.json` as `{"state":"forgotten","fp":"…"}`; when the host answers Revoked (or refuses the pairing) after an import, the app wipes its copy, writes `{"state":"revoked","fp":"…"}` and shows the new-device screen. `fp` is the first 8 bytes of SHA-256 over the signing public key, in hex, so the file holds no secret. A launch never imports or offers a fingerprint recorded that way again; if the Swift item cannot be read without a prompt, the launch offer is skipped while such a record exists, because the fingerprint cannot be compared quietly. Pairing the Swift Mac app again gives it a new fingerprint, which is imported as before. **Use Mac app's pairing** stays available as an explicit retry. Forget leaves the device listed on the host, where it is still the Swift Mac app's device.
- **Revoke signs out both apps**: an imported pairing is the same device as the Swift Mac app, so Settings › Devices warns that revoking it signs out both apps.
- **One session at a time**: Importing reuses the Swift Mac app's device identity on the host. The host keeps one live session per device key and closes the older session with `4102 replaced`, so both Mac apps cannot stay connected at once. When the other app takes the session, the desktop app stops reconnecting and shows an "in use by the other app" banner with a **Retry** button.

### Pair with the Gateway on this Mac

On the Mac, a build with Direct enabled shows **Pair with the Gateway on this Mac** on the new-device screen ([contract](../../docs/ios-relay-contract.md#local-mac-pairing)). The button is hidden while Direct is off, which is the shipping default (`DIRECT_ENABLED` is `false` in `core/src/direct/mod.rs`). The app asks only `ws://127.0.0.1:8738` and then `ws://[::1]:8738`, 5 seconds each: it sends a probe, checks the answered key's signature for the room that key hashes to, and only then sends `local_pair`. The host answers with a path, never the link. The app reads that file only if the path is absolute and names a regular file (no symlink, opened with `O_NOFOLLOW` and matched to the same inode), owned by the current user, with no group or other permission bits, of at most 4096 bytes, holding a `v=3` link with a secret whose room is the probed one. It then asks "Pair with this host?" with the fingerprint, as for a pasted link, and on Confirm pairs over the loopback address that answered. Any failure shows a notice and leaves the new-device screen as it was.

## Direct and the relay

Every connection is a race between the relay and the Direct candidates the host's hints allow, with the Swift app's policy (`packages/YorozuWire/Sources/YorozuWire/RacePolicy.swift`; `core/src/race.rs`): candidates start 50 ms apart, a remembered Direct winner goes first and the relay waits 300 ms, a Direct handshake gets 3 s before the relay takes over, and a candidate whose handshake stalled is skipped for 10 minutes on that kind of network. After a session is lost the next race starts at once, then after 1, 2, 4, 8, 16 and 30 s while sessions keep dying inside 10 s. The last winner and the stalls are kept per room and network kind (`wifi`, `wired`, `cellular`, `other`, `none`) in `race.json` in the app's data directory, and are forgotten with the pairing. Without hints there is no Direct candidate, and the relay's own reconnect backoff is unchanged.

Candidates on the local network are used only once "Direct on Local Network" is on (Connection dialog). That switch and the first-session question described next are shown only in a build with Direct enabled; both are hidden while Direct is off, which is the shipping default (`DIRECT_ENABLED` is `false` in `core/src/direct/mod.rs`). On macOS the app asks first, the first time a session is ready, because the system asks for Local Network access when the first such connection is made; "Not Now" leaves it off. Windows has no such prompt, so the app does not ask there and the switch stays off until it is turned on. The choice is kept in `local-network.json`, apart from the pairing. On macOS the app treats "no route to host" on a host address in its own subnet as Local Network access being off, says so under the switch, and checks again when its window comes forward.

## Version

The app's version is the same as the Mac and iOS apps'. It lives in four places: `app/package.json`, `app/src-tauri/tauri.conf.json`, `Cargo.toml` and `Cargo.lock`; `ci/version.sh` reads, writes and checks them. The installer job stamps the output of `scripts/version.sh` into all four at build time, as the Mac and iOS scripts pass it to xcodebuild, so an installer built from a commit carries the version a Mac beta of the same commit would get. Between releases that is the next version, for example 0.15.1 after v0.15.0.

There is no stable Windows release artifact: once a beta is promoted, `main`'s builds already carry the next version.

The checked-in files hold the latest stable version, for local builds. The installer job warns, without failing, when they are behind the latest stable tag. After a release, a `chore(windows): …` pull request runs `bash apps/windows/ci/version.sh set <version>`. Nothing under `scripts/` changes, so this starts no Mac or iOS release.

## CI isolation

Nothing under `apps/windows/` triggers a release or a deploy. Release Mac covers `apps/**`, so it excludes this directory with `'!apps/windows/**'`; no other push workflow matches it. Nothing for Windows goes under `scripts/`, because a push there starts Release Mac. Windows reads `scripts/version.sh` but never edits it, and a change to that file rebuilds the installer.

## Commit and PR titles

A pull request scoped `(windows)`, or one whose every changed file is under `apps/windows/` or is `.github/workflows/windows-installer.yml`, must not raise the app's minor or major version or reach the release notes. In `scripts/version.sh` a `feat` raises the minor; a `!` or a `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer raises the major, or the minor while the major is 0. `scripts/release_notes.sh` lists `feat`, `fix` and `perf`.

Its title and every non-merge commit subject must be one of:

- `chore(windows): …`, `build(windows): …`, `ci(windows): …`, `test(windows): …` or `docs(windows): …`;
- `Revert "…"`, which matches none of those patterns.

Forbidden: `!` in the title or a subject, and a line starting `BREAKING CHANGE: ` or `BREAKING-CHANGE: ` in the pull request body or a commit message.

The `release-guards` job runs `ci/commit-type.sh` on every pull request except Dependabot's, which the step's `if:` skips. It runs on the pull request's push events, not on a title or body edit, so the merger checks the title again before merging. `ci/commit-type.test.sh` tests the script.

## Rollback

W0 to W3 are the four stacked pull requests that added this client, titled with the suffixes (W0) to (W3).

1. Revert W3, then W2, then W1, one PR each, titled `Revert "<original title>"`.
2. One PR removes the `windows-core` job, the `windows_core` output and the `commit-type.sh` step from `checks.yml`, and deletes `.github/workflows/windows-installer.yml` if W1 was not reverted.
3. One PR deletes `apps/windows/**`. The directory is still excluded from Release Mac, so there is no release.
4. One PR removes the `'!apps/windows/**'` exclusion from `release-mac.yml` and W0's `OWNER_DECISIONS.md` and `docs/history/decisions-log.md` edits.

Never revert W0 as one commit: that would delete `apps/windows/**` in the same push that removes the exclusion and start Release Mac.
