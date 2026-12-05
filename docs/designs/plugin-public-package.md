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
- A beta's files change with each plugin build, under the same names. A stable release's files never change once it has them. The `.sha256` file is uploaded with its archive and names the bytes beside it.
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

## Release workflow

`release-host.yml` has two jobs.

- **`release`** (`contents: read`): the plugin tests, the old source-archive workflow artifact, then one package build per target version and a workflow artifact holding the files. It builds `main` as checked out by the run.
- **`attach`** (`contents: write`, the only job with it): downloads that artifact, checks the checksums, finds the targets again and uploads with `gh release upload`. It checks out nothing and runs no repository code.

Triggers: a push to `main` that touches the plugin, every finished Release Mac run on `main`, every finished Promote run for the release PR, and manual dispatch.

- **Targets:** the newest prerelease named `v<x.y.z>-beta` and the newest stable `v<x.y.z>`, each with a package named for its own version. The beta's two files are replaced (`--clobber`). A stable release gets them only when it has none: one that has both is left alone, and one that has the archive without its checksum file gets the checksum only when the archive's digest on GitHub is this build's, else the job fails. With no release at all the job warns and passes. The workflow never creates a release.
- **Why the Release Mac trigger:** `scripts/release_mac.sh --publish` deletes the beta release and creates it again, which drops every file attached before. The run that follows Release Mac puts the package back. It runs whatever the result, cancelled included, because a run can stop after it has already recreated the release.
- **Why the Promote trigger:** `release_mac.sh --promote` copies every file of the beta to the stable release and deletes the beta. When it runs before a package reached the beta, the stable release has none; the run that follows Promote finds the stable release without a package and attaches one built from `main`, under that release's version.
- **Only the tip of `main` attaches:** before it uploads, `attach` compares the run's commit with `main`. If they differ (a re-run of an old run, or `main` moved on while the tests ran), it warns, attaches nothing and passes; the package stays a workflow artifact. A later push that does not start this workflow leaves the release one plugin build behind until the next run or a manual one.
- **GitHub API failures fail the job:** the release list and the `main` lookup are `gh api` calls, tried 5 times, 15 seconds apart. A list that succeeds and is empty means no release; a call that keeps failing fails the job.
- **Proof:** after each upload the job lists the releases again and passes only when the archive's digest on GitHub is this build's and the checksum file is beside it. The upload is tried 6 times, 20 seconds apart. If the tag is gone from a successful list, Release Mac or Promote deleted it mid-run; the job warns and goes on, because the run that follows either one attaches to the release that replaced it. If the tag exists without both files, the job fails. A target whose version appeared after the build has no file in the artifact, and the job fails.
- **Order:** runs share one concurrency group, so they attach one at a time in the order they started. A run that is still waiting gives way to a newer one, which builds a later `main`. A run that the job condition skips (Promote runs for every closed pull request) gets a group of its own, so it cancels nothing.
- **Pull requests:** the `plugin` job of `checks.yml` runs the package test and one build, and uploads nothing.

Nothing here publishes to npm or ClawHub.

## ClawHub (manual)

Not done by any workflow. When the owner wants the plugin listed, an operator signed in to ClawHub (`clawhub login`, an account that may publish `openclaw-yorozu`) runs, from a clean checkout of the released commit, with the release's version in place of 0.18.0:

```sh
node plugins/openclaw-yorozu/scripts/build-package.mjs --version 0.18.0
clawhub package publish artifacts/openclaw-yorozu/package --dry-run
clawhub package publish artifacts/openclaw-yorozu/package
```

After that `openclaw plugins install openclaw-yorozu` works and needs no `--force`. The user docs do not mention it until it is true.

## Switching from a linked checkout

State is not in the plugin folder, so pairing survives the switch ([setup](../setup.md#from-a-linked-checkout-to-the-package)):

- Host keys: `path.join(resolveOAuthDir(), "yorozu", "host-keys.json")` (`src/keys.ts`).
- Device allowlist and the other keyed stores: `runtime.state.openKeyedStore` under plugin id `yorozu` (`src/devices.ts`, `src/runtime.ts`).
- Upload spool, Live Activity records, the local pairing file: under `resolveStateDir()` (`src/attachments.ts`, `src/relay.ts`).
- None of these paths comes from where the plugin's files are. `test/package.test.ts` checks that the keys path and the device store are the same from the package as from `src/`.

A linked path outranks an installed package, so the link has to go first (`openclaw plugins uninstall yorozu`). In OpenClaw 2026.12.1 uninstall removes the plugin's settings, install record, allow and deny entries, load path and `channels.yorozu` config; it does not touch the credentials folder or the state store. The setup steps therefore save `channels.yorozu` and `plugins` first, install with `--no-enable` so the package cannot start on default settings, put the saved settings back and only then enable the plugin. No storage schema changes.

## Not verified

- `openclaw plugins validate`, `openclaw plugins pack` and a real install of the archive in an isolated profile: not run where this was built.
- The switch from a link, end to end, with a paired device: `config get --json`, what `--no-enable` leaves on an install that follows an uninstall, and `config set channels.yorozu` before the plugin is enabled.
- `release-host.yml` on GitHub: the Promote trigger, the tip check and the stable-release rules ran nowhere before merge.
- `clawhub package publish`: the command is from OpenClaw's docs and was not run.
- `cron-store-runtime` is on OpenClaw's private list ([openclaw-channel.md](../openclaw-channel.md)); whether an installed package may import it decides whether the Automations tab lists jobs or answers `error`.
