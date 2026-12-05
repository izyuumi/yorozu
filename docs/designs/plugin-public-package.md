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
- The tag is the release the workflow resolved: the newest `v<version>-beta` prerelease, or the newest stable `v<version>` when there is no beta.
- A beta's files change with each plugin build, under the same names. The `.sha256` file is uploaded with its archive and names the bytes beside it.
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

- **`release`** (`contents: read`): the plugin tests, the old source-archive workflow artifact, then the target release, the package build and a workflow artifact holding the two files. It builds `main` as checked out by the run.
- **`attach`** (`contents: write`, the only job with it): downloads that artifact, checks the checksum and runs `gh release upload <tag> … --clobber`. It checks out nothing and runs no repository code.

Triggers: a push to `main` that touches the plugin, every finished Release Mac run on `main`, and manual dispatch.

- **Why the second trigger:** `scripts/release_mac.sh --publish` deletes the beta release and creates it again, which drops every file attached before. The run that follows Release Mac puts the package back. It runs for failed Release Mac runs too, because a run can fail after it has already recreated the release (attestation, the Windows installer); only cancelled runs are skipped.
- **Finding the release:** the newest prerelease named `v<x.y.z>-beta`, else the newest stable `v<x.y.z>`, asked up to 10 times, 30 seconds apart. With none after 5 minutes the job warns, still builds and keeps the workflow artifact, and passes. The workflow never creates a release.
- **Losing the race:** if the release disappears between the two jobs, the upload is tried 6 times over 100 seconds. If the tag is then gone, the job warns and passes, because the run after Release Mac attaches to the new release. If the tag exists and still refuses the files, the job fails.
- **Order:** runs share one concurrency group, so they attach one at a time in the order they started, and an older build cannot land after a newer one. A run that is still waiting gives way to a newer one, which builds a later `main`.
- **Stable releases:** `release_mac.sh --promote` copies every file of the beta to the stable release, so the package arrives there with the DMG. A host-only push while no beta exists attaches to the newest stable release and replaces its package with a newer build of the same version.
- **Pull requests:** the `plugin` job of `checks.yml` runs the package test and one build, and uploads nothing.

Nothing here publishes to npm or ClawHub.

## ClawHub (manual)

Not done by any workflow. When the owner wants the plugin listed, an operator signed in to ClawHub (`clawhub login`, an account that may publish `openclaw-yorozu`) runs, from a clean checkout of the released commit:

```sh
node plugins/openclaw-yorozu/scripts/build-package.mjs --version <version>
clawhub package publish artifacts/openclaw-yorozu/package --dry-run
clawhub package publish artifacts/openclaw-yorozu/package
```

After that `openclaw plugins install openclaw-yorozu` works and needs no `--force`. The user docs do not mention it until it is true.

## Switching from a linked checkout

State is not in the plugin folder, so pairing survives the switch ([setup](../setup.md#from-a-linked-checkout-to-the-package)):

- Host keys: `path.join(resolveOAuthDir(), "yorozu", "host-keys.json")` (`src/keys.ts`).
- Device allowlist and the other keyed stores: `runtime.state.openKeyedStore` under plugin id `yorozu` (`src/devices.ts`, `src/runtime.ts`).
- Upload spool, Live Activity records, the local pairing file: under `resolveStateDir()` (`src/attachments.ts`, `src/relay.ts`).
- No file in the package reads its own location (`import.meta`, `__dirname`); `test/package.test.ts` checks that, and that the keys path and the device store are the same from the package as from `src/`.

A linked path outranks an installed package, so the link has to go first (`openclaw plugins uninstall yorozu`). In OpenClaw 2026.12.1 uninstall removes the plugin's settings, install record, allow and deny entries, load path and `channels.yorozu` config; it does not touch the credentials folder or the state store. No storage schema changes.

## Not verified

- `openclaw plugins validate`, `openclaw plugins pack` and a real install of the archive in an isolated profile: not run where this was built.
- The switch from a link, end to end, with a paired device.
- `clawhub package publish`: the command is from OpenClaw's docs and was not run.
- `cron-store-runtime` is on OpenClaw's private list ([openclaw-channel.md](../openclaw-channel.md)); whether an installed package may import it decides whether the Automations tab lists jobs or answers `error`.
