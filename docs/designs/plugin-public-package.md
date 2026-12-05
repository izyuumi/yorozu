# Public plugin package

- **Status:** built in this change; the install on a real Gateway and the ClawHub listing are open (see [Not verified](#not-verified)).
- **Owner's go:** "Make sure it's publicly available too": someone who has not cloned this repository must be able to install the host plugin.

## Problem

Until now the plugin could only be installed by linking a checkout (`openclaw plugins install --link plugins/openclaw-yorozu`).

- `package.json` was `private` and its entries were TypeScript. OpenClaw 2026.12.1 refuses a package whose entries are TypeScript (`package install requires compiled runtime output for TypeScript entry …`); only linked and source-checkout paths may load TypeScript.
- `release-host.yml` made a `git archive` of that TypeScript and kept it as a workflow artifact, which expires and which nothing could install.
- `openclaw plugins install git:github.com/izyuumi/yorozu` cannot work: OpenClaw looks for `openclaw.plugin.json` at the root of the clone, and the plugin is in `plugins/openclaw-yorozu`.

## Asset contract

Every release that has the package carries exactly these two files. Other work depends on the names; do not rename them.

| Asset | Content |
|---|---|
| `openclaw-yorozu-<version>.tgz` | The package: a gzipped tar in `npm pack` layout, everything under `package/`. |
| `openclaw-yorozu-<version>.tgz.sha256` | One line, `<64 hex digits>  openclaw-yorozu-<version>.tgz` and a newline: the form `shasum -a 256 -c` and `sha256sum -c` read. |

- `<version>` is the version of the release the files are attached to: `0.18.0` on both `v0.18.0-beta` and `v0.18.0`. It is also `version` in the package's `package.json`.
- The releases are the ones the workflow resolved: the newest `v<version>-beta` prerelease and the newest stable `v<version>`.
- The content is the plugin at the release's own commit, the one its tag names: the same source the Mac app of that release was built from.
- A beta's files change when the beta is published again from a later commit, under the same names. A stable release's files never change once it has them. The `.sha256` file names the bytes beside it, and GitHub's own digest of each file is what the workflow compares.
- The OpenClaw plugin id stays `yorozu` and the package name stays `openclaw-yorozu`.

## Package

Built by `plugins/openclaw-yorozu/scripts/build-package.mjs` ([plugin README](../../plugins/openclaw-yorozu/README.md#package)).

```
package/
  package.json            openclaw.extensions ["./dist/index.js"], setupEntry "./dist/setup-entry.js"
  openclaw.plugin.json
  README.md
  LICENSE
  dist/index.js
  dist/setup-entry.js
  dist/src/…              one .js per .ts, the vendored noble .js files and their licenses
```

- **Compiler:** none installed. Node 26's `module.stripTypeScriptTypes` removes the types file by file, which is what Node already does to run the plugin's tests. The plugin's sources import each other as `./x.js`, so the output needs no specifier rewriting. The full plugin cannot be typechecked without OpenClaw's SDK, so the build does not typecheck; `plugin-typecheck.yml` and the linked typecheck stay as they are.
- **No bundling:** `openclaw/plugin-sdk/…` imports stay as written. OpenClaw links the host package into an installed plugin that names `openclaw` in `peerDependencies`, which the package keeps (`>=2026.9.8`, unchanged). The compiled output asks for nothing newer. Installing a package was read against OpenClaw 2026.12.1 only.
- **The source folder is unchanged for linking:** its `package.json` still names `./index.ts` and `./setup-entry.ts`, the Mac app still bundles the source, and the build writes to `artifacts/openclaw-yorozu/` or `--out`, never into the plugin folder. For a linked path OpenClaw prefers `dist/index.js` over `index.ts`, so a `dist` folder left there would shadow the source.
- **Reproducible:** sorted paths, a fixed date, no owner names. The same Node build gives the same bytes; a different zlib may not, so the `.sha256` file, not a rebuild, is what a user checks.
- **The script's interface is fixed:** the release workflow runs the script as it is at each release's commit, so `--out`, `--version` and the two output file names must keep working for every commit that has the script.

## Release workflow

`release-host.yml` builds each package from the release's own commit, never from `main`. The same commit and version give the same bytes, so any run, a re-run of an old one included, gives a release the same package; no run has to be the newest.

It has two jobs.

- **`build`** (`contents: read`): finds the targets, runs the plugin tests of the run's commit and keeps the old source-archive workflow artifact, then checks out each target's commit beside the main checkout (`release/beta`, `release/stable`, no credentials kept) and runs that commit's `scripts/build-package.mjs --version <the release's version>`. The files go into a workflow artifact, one folder per target.
- **`attach`** (`contents: write`, the only job with it): downloads that artifact and uploads with `gh release upload`. It checks out nothing and runs no repository code. The target list comes from the `build` job's first step, which runs before any release commit's code.

Triggers: a push to `main` that touches the plugin, every finished Release Mac run on `main`, every finished Promote run for the release PR, and manual dispatch on `main`.

- **Targets:** the newest prerelease named `v<x.y.z>-beta` or `v<x.y.z>-beta.<n>` and the newest stable `v<x.y.z>`. The release list is read in full (`gh api --paginate`). Versions are ordered by their numbers, `-beta.<n>` by `<n>`, and `v<x.y.z>-beta` without a number counts as the newest beta of its version. The workflow never creates a release; with none it says so in a notice and passes.
- **The commit:** the one the release's tag names (`git rev-parse refs/tags/<tag>^{commit}` in a full checkout). `release_mac.sh` creates a beta on the commit it built the Mac app from and a stable release on the commit of the beta it promotes, so the package and the app of one release come from one commit. A release whose commit has no `scripts/build-package.mjs` predates packaging (v0.17.0, for one): it is skipped with a notice.
- **When a plugin change becomes public:** with the first beta whose commit contains it. The push run cannot attach it earlier, because no release commit holds it yet; the run that follows Release Mac attaches it once the beta is published. A push marked `Release-Target: host-only` publishes no Mac beta, so its plugin change is in no release and waits for the next beta or stable release. This is accepted. A push run whose commit is in neither target's history logs a notice that says so.
- **Beta:** a missing file is uploaded, and when either file differs from the build both are replaced (`--clobber`). A beta that already has both files of the build is left alone.
- **Stable:** a package that is already there is never replaced. The pair is checked against the build of the release's commit through GitHub's own digest of each file: the archive's digest must be the built archive's, and the checksum file's digest must be the built checksum file's, which is the one canonical line naming that archive's hash. Both right: nothing to do. One missing and the other right: the missing one is uploaded. Any file that differs, also in a pair that agrees with itself or a file with no digest recorded: the job fails and names both digests, and a person repairs the release.
- **Proof:** after each upload the job lists the releases again and fails unless both files are there with the digests of the build.
- **A release that moves mid-run:** before it uploads, `attach` checks that the release is still listed and that its tag still names the commit the package was built from. If not, Release Mac or Promote replaced it; the job logs a notice and attaches nothing there, and the run that follows either one attaches the package of the new release.
- **Why the Release Mac trigger:** `scripts/release_mac.sh --publish` deletes the beta release and creates it again on a new commit, which drops every file attached before. The run that follows attaches the new beta's package. It runs whatever the result, cancelled included, because a run can stop after it has already recreated the release.
- **Why the Promote trigger:** `release_mac.sh --promote` copies every file of the beta to the stable release and deletes the beta. The copied package is the build of the same commit and version, so the run that follows finds it correct. When promotion ran before a package reached the beta, that run attaches one to the stable release.
- **Which finished runs count:** a `workflow_run` event starts the jobs only when the finished run belongs to this repository (`head_repository.full_name`) and its branch is the expected one: `main` for Release Mac, `release` for Promote. The same test is in the concurrency group, so a pull request from a fork with a branch named `release` neither runs the jobs nor joins the group.
- **Order:** real runs share one concurrency group and attach one at a time. A run that is still waiting gives way to a newer one, which loses nothing because every run does the same work. A run that the test above skips (Promote runs for every closed pull request) gets a group of its own, so it cancels nothing.
- **GitHub API failures fail the job:** the release list and the tag lookup are `gh api` calls, tried 5 times, 15 seconds apart. A list that succeeds and is empty means no release; a call that keeps failing fails the job.
- **Pull requests:** the `plugin` job of `checks.yml` runs the package test and one build, and uploads nothing.

Known limits:

- The plugin tests that gate the job are those of the run's commit on `main`, not of the release commits. A failing test on `main` stops the run before it attaches; the next run does the work.
- The stable check rebuilds the package. If a later Node 26 release changes what its zlib writes, the rebuilt archive differs from the one attached, and the job fails on the stable release although nothing is wrong with it. Compare the unpacked trees; if they are the same, pin `node-version` in the workflow to the Node release that built the attached archive.

Nothing here publishes to npm or ClawHub.

## ClawHub (manual)

Not done by any workflow. When the owner wants the plugin listed, an operator signed in to ClawHub (`clawhub login`, an account that may publish `openclaw-yorozu`) runs, from a clean checkout of the released commit, with the release's version in place of 0.18.0:

```sh
node plugins/openclaw-yorozu/scripts/build-package.mjs --version 0.18.0
clawhub package publish artifacts/openclaw-yorozu/package --dry-run
clawhub package publish artifacts/openclaw-yorozu/package
```

`package/` also holds the build's `.openclaw-yorozu-build` marker, which is not in the archive and not in the `files` list of `package.json`; check that the dry run does not list it. After the publish `openclaw plugins install openclaw-yorozu` works and needs no `--force`. The user docs do not mention it until it is true.

## Switching from a linked checkout

State is not in the plugin folder, so pairing survives the switch ([setup](../setup.md#from-a-linked-checkout-to-the-package)):

- Host keys: `path.join(resolveOAuthDir(), "yorozu", "host-keys.json")` (`src/keys.ts`).
- Device allowlist and the other keyed stores: `runtime.state.openKeyedStore` under plugin id `yorozu` (`src/devices.ts`, `src/runtime.ts`).
- Upload spool, Live Activity records, the local pairing file: under `resolveStateDir()` (`src/attachments.ts`, `src/relay.ts`).
- None of these paths comes from where the plugin's files are. `test/package.test.ts` checks that the keys path and the device store are the same from the package as from `src/`.

A linked path outranks an installed package, so the link has to go first (`openclaw plugins uninstall yorozu`). In OpenClaw 2026.12.1 uninstall removes the plugin's settings, install record, allow and deny entries, load path and `channels.yorozu` config; it does not touch the credentials folder or the state store. It leaves `plugins.entries.yorozu` as `enabled: false`. From `plugins.allow: ["other", "yorozu"]` it leaves `["other"]`, and `plugins enable` refuses a plugin that a restrictive allow list leaves out; `--no-enable` on the install adds nothing to the allow list and takes nothing off the deny list.

The setup steps therefore:

1. Save `channels.yorozu`, `plugins.allow` and `plugins.deny`, each with its own `config get <path> --json`. An unset path answers with a JSON failure and exit status 1; the step shows it and keeps no file.
2. Record `plugins.entries.yorozu.enabled`, disable the plugin, then save `plugins.entries.yorozu`. The saved entry so carries `enabled: false`, and putting it back cannot start the plugin.
3. Uninstall, then install the package with `--no-enable`.
4. Put the channel config, the two lists and the entry back while the plugin is off.
5. Run `plugins enable` only when the recorded value was `true`, then restart the Gateway.

A plugin that was disabled or denied before stays so. The two lists go back whole, as saved, so they must not change between the save and the restore. No storage schema changes.

## Not verified

- `openclaw plugins validate`, `openclaw plugins pack` and a real install of the archive in an isolated profile: not run where this was built.
- The switch from a link, end to end, with a paired device. The steps were written from the CLI reference shipped with OpenClaw 2026.12.1 (`docs/cli/config.md`, `docs/cli/plugins/*.md` in its package) and were not run: the `openclaw` command was not available where this was written. Open points: that `config set channels.yorozu` is accepted while the plugin is installed and disabled, and that `plugins enable --accept-capabilities` after the restore needs nothing more.
- `release-host.yml` on GitHub: nothing ran there before merge. Its shell steps were run locally against a stand-in for `gh` (target order across pages, a release that predates the script, the beta and stable rules, a moved or deleted release, API failures). The two extra checkouts, the `workflow_run` conditions and the artifact layout were not.
- `clawhub package publish`: the command is from OpenClaw's docs and was not run.
- `cron-store-runtime` is on OpenClaw's private list ([openclaw-channel.md](../openclaw-channel.md)); whether an installed package may import it decides whether the Automations tab lists jobs or answers `error`.
