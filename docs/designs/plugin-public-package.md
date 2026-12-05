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
- **No bundling:** `openclaw/plugin-sdk/…` imports stay as written. OpenClaw links the host package into an installed plugin that names `openclaw` in `peerDependencies`, which the package keeps. The compiled output asks for nothing the source does not. Installing a package was read against OpenClaw 2026.12.1 only.
- **Oldest OpenClaw:** `peerDependencies.openclaw` is `>=2026.10.5`. It was `>=2026.9.8`, which was wrong: `src/relay.ts` imports `captureEffectAuthority` from `openclaw/plugin-sdk/fetch-runtime`, and the npm packages of 2026.9.8 through 2026.10.4 do not export it, so the plugin could not load there. 2026.10.5 is the first stable release that does. `scripts/check-sdk-floor.mjs` keeps the number true: it reads the floor from `package.json`, collects the `openclaw/plugin-sdk/…` imports of the shipped sources after the same type stripping as the build (so type-only imports do not count), downloads that release with `npm pack`, and fails when a subpath is not in its `exports` or a name the plugin takes is not among the runtime exports of `dist/plugin-sdk/<subpath>.js`. Names taken through `Promise.all` are matched to their imports by position, and a namespace gives the names the file reads from it (`ns.name`, `const { name } = ns`); a use the check cannot read names from is reported, not passed. An allow list in the script (`OPTIONAL`) names the exports the plugin takes only when they are there, which may be missing at the floor; a second list (`HANDED_ON`) names the two modules that are passed whole to the sign-in health code, which tests each function before use, and those are checked for the subpath only. A small tokenizer blanks comments, strings, template text and regular expressions before `export` statements are matched, so `export` text inside them does not count. An entry file it cannot read fully (`export *`) fails the check when the name is not found, instead of passing. The `plugin-sdk-floor` job of `checks.yml` runs it on pull requests, in a job of its own so that the `plugin` job stays offline; `test/sdk-floor.test.ts` tests its parsing offline.
- **The source folder is unchanged for linking:** its `package.json` still names `./index.ts` and `./setup-entry.ts`, the Mac app still bundles the source, and the build writes to `artifacts/openclaw-yorozu/` or `--out`, never into the plugin folder: an `--out` inside it is refused. For a linked path OpenClaw prefers `dist/index.js` over `index.ts`, so a `dist` folder left there would shadow the source, and a folder under `src/` would go into the next build and the Mac bundle.
- **Symbolic links:** before it writes anything, the build looks (`lstat`) at `--out`, `package/`, the marker file and the two asset files, and stops, naming the path, if one of them is a symbolic link; a link above `--out`, as `/tmp` is on macOS, is fine. An ordinary file or the build's own earlier output is replaced as before. The two asset files, the archive and its checksum, are opened with `O_NOFOLLOW`, so a link put at one of them after the look fails the write (`ELOOP`) instead of truncating its target. That is the whole guarantee. A directory that someone swaps for a link while the build runs is not covered: `--out`, `package/` and the folders inside it are looked at once and not held, so a write into them then follows the link. `package/` is removed, created anew, and every file in it is created with `wx`, which refuses a path that already exists. Build into a folder that nothing else writes to.
- **Conversation access:** `openclaw.plugin.json` declares `contracts.conversationAccess: ["read"]`, and the build copies the manifest unchanged. OpenClaw 2026.12.1 blocks the `before_prompt_build` hook of a plugin that is not bundled unless the manifest declares this and the operator approves the plugin's capabilities, which `--accept-capabilities` on the install does. The hook adds the card guidance (`index.ts`). OpenClaw 2026.9.8, the oldest supported when this was read, ignores `contracts` keys it does not know; this was not read again at 2026.10.5, the oldest supported now.
- **Reproducible:** sorted paths, a fixed date, no owner names. The same Node build gives the same bytes; a different zlib may not, so the `.sha256` file, not a rebuild, is what a user checks.
- **The script's interface is fixed:** the release workflow runs the script as it is at each release's commit, so `--out`, `--version` and the two output file names must keep working for every commit that has the script.

## Release workflow

`release-host.yml` builds each package from the release's own commit, never from `main`. The same commit and version give the same bytes, so any run, a re-run of an old one included, gives a release the same package; no run has to be the newest.

It has two jobs.

- **`build`** (`contents: read`): finds the targets, runs the plugin tests of the run's commit and keeps the old source-archive workflow artifact, then checks out each target's commit beside the main checkout (`release/beta`, `release/stable`, no credentials kept) and runs that commit's `scripts/build-package.mjs --version <the release's version>`. The files go into a workflow artifact, one folder per target.
- **`attach`** (`contents: write`, the only job with it): downloads that artifact and uploads each file to its release by the release's numeric ID (`POST https://uploads.github.com/repos/<repo>/releases/<id>/assets`). It checks out nothing and runs no repository code. The target list comes from the `build` job's first step, which runs before any release commit's code.

Triggers: a push to `main` that touches the plugin, every finished Release Mac run on `main`, every finished Promote run for the release PR, and manual dispatch on `main`.

- **Targets:** the newest prerelease named `v<x.y.z>-beta` or `v<x.y.z>-beta.<n>` and the newest stable `v<x.y.z>`. The release list is read in full (`gh api --paginate`). Versions are ordered by their numbers, `-beta.<n>` by `<n>`, and `v<x.y.z>-beta` without a number counts as the newest beta of its version. The workflow never creates a release; with none it says so in a notice and passes.
- **The commit:** the one the release's tag names (`git rev-parse refs/tags/<tag>^{commit}` in a full checkout). `release_mac.sh` creates a beta on the commit it built the Mac app from and a stable release on the commit of the beta it promotes, so the package and the app of one release come from one commit. A release whose commit has no `scripts/build-package.mjs` predates packaging (v0.17.0, for one): it is skipped with a notice.
- **When a plugin change becomes public:** with the first beta whose commit contains it. The push run cannot attach it earlier, because no release commit holds it yet; the run that follows Release Mac attaches it once the beta is published. A push marked `Release-Target: host-only` publishes no Mac beta, so its plugin change is in no release and waits for the next beta or stable release. This is accepted. A push run whose commit is in neither target's history logs a notice that says so.
- **Beta:** a missing file is uploaded, and when either file differs from the build both are replaced: the old assets are deleted by asset ID, then both files are uploaded. A beta that already has both files of the build is left alone.
- **Stable:** a package that is already there is never replaced. The pair is checked against the build of the release's commit through GitHub's own digest of each file: the archive's digest must be the built archive's, and the checksum file's digest must be the built checksum file's, which is the one canonical line naming that archive's hash. Both right: nothing to do. One missing and the other right: the missing one is uploaded. Any file that differs, also in a pair that agrees with itself or a file with no digest recorded: the job fails and names both digests, and a person repairs the release.
- **One release ID:** `attach` takes the release's numeric ID from the release list and from then on reads, uploads to and checks that ID only. It never asks GitHub for the release of a tag name again, so a release that was deleted and created again under the same tag is a different release to it.
- **A release that moves mid-run:** before it uploads, `attach` reads the release by ID and resolves its tag through the tag ref (`git/ref/tags/<tag>`, an annotated tag followed to its commit). The release must still be published under that tag, and the tag must name the commit the package was built from. If not, Release Mac or Promote replaced it; the job logs a notice and attaches nothing there, and the run that follows either one attaches the package of the new release. The same holds for a release that is gone: its tag is no longer in the list, or the read by ID answers 404 (`gh` reports `HTTP 404`), which is an answer and is not tried again. After the notice the job goes on to the next target, so a beta that disappears does not keep the stable release from its package. Any other failed read before the upload fails the job. A release deleted after that check makes the upload to its ID or the read that follows fail, and the job with it.
- **A release that changes kind mid-run:** a beta is a GitHub prerelease (`release_mac.sh --publish` creates it with `--prerelease`) and a stable release is not. The beta rule replaces files and the stable rule does not, so each is meant for a release of its own kind. The job reads the release by ID and checks `prerelease` (`true` for the beta target, `false` for the stable target) before it deletes or uploads anything. A mismatch seen then skips that target with a notice, and the job goes on to the next target; the next run picks its targets from the releases as they are then. A flip that lands between that first read and the first delete or upload can slip through. The job reads the release again after the uploads, and a mismatch seen then fails the job, so that someone repairs the release by hand: the error says to set the release to the kind it should be and to compare its two files with the build of the commit.
- **Proof:** once per release, after all of its files are uploaded, the job reads the release by ID again and resolves the tag again. It fails unless the release still exists under the same tag, is still of the same kind, the tag still names the build's commit, and both files are there with the digests of the build. So a package of one commit cannot sit on a release of another without the job failing.
- **Why the Release Mac trigger:** `scripts/release_mac.sh --publish` deletes the beta release and creates it again on a new commit, which drops every file attached before. The run that follows attaches the new beta's package. It runs whatever the result, cancelled included, because a run can stop after it has already recreated the release.
- **Why the Promote trigger:** `release_mac.sh --promote` copies every file of the beta to the stable release and deletes the beta. The copied package is the build of the same commit and version, so the run that follows finds it correct. When promotion ran before a package reached the beta, that run attaches one to the stable release.
- **Which finished runs count:** a `workflow_run` event starts the jobs only when the finished run belongs to this repository (`head_repository.full_name`) and its branch is the expected one: `main` for Release Mac, `release` for Promote. The same test is in the concurrency group, so a pull request from a fork with a branch named `release` neither runs the jobs nor joins the group.
- **Order:** real runs share one concurrency group and attach one at a time. A run that is still waiting gives way to a newer one, which loses nothing because every run does the same work. A run that the test above skips (Promote runs for every closed pull request) gets a group of its own, so it cancels nothing.
- **GitHub API failures fail the job:** the release list, the release and tag reads, the asset deletes and the uploads are `gh api` calls, tried 5 times, 15 seconds apart. A list that succeeds and is empty means no release; a call that keeps failing fails the job. The one exception is the read of a release by ID: a 404 ends it at once, as a skip before the upload and as a failure after it.
- **Pull requests:** the `plugin` job of `checks.yml` runs the package test and one build, and uploads nothing. The `plugin-sdk-floor` job runs `scripts/check-sdk-floor.mjs` ([Package](#package)).

Known limits:

- The plugin tests that gate the job are those of the run's commit on `main`, not of the release commits. A failing test on `main` stops the run before it attaches; the next run does the work.
- The stable check rebuilds the package, and another Node release may strip types or compress differently. The workflow therefore pins `node-version` to one exact release (26.14.0). Raise it on purpose: if the rebuilt archive then differs from the one attached, the job fails on the stable release although nothing is wrong with it. Compare the unpacked trees; if they are the same, go back to the Node release that built the attached archive until the next stable release.

Nothing here publishes to npm or ClawHub.

## ClawHub (manual)

Not done by any workflow. When the owner wants the plugin listed, an operator signed in to ClawHub (`clawhub login`, an account that may publish `openclaw-yorozu`) runs, from a clean checkout of the released commit, with the release's version in place of 0.18.0:

```sh
node plugins/openclaw-yorozu/scripts/build-package.mjs --version 0.18.0
clawhub package publish artifacts/openclaw-yorozu/package --dry-run
clawhub package publish artifacts/openclaw-yorozu/package
```

`package/` also holds the build's `.openclaw-yorozu-build` marker, which is not in the archive and not in the `files` list of `package.json`; check that the dry run does not list it. After the publish `openclaw plugins install openclaw-yorozu` works and needs no `--force`. The user docs do not mention it until it is true.

## State

The package has the same plugin id as a linked checkout, and the plugin keeps no state in its own folder:

- Host keys: `path.join(resolveOAuthDir(), "yorozu", "host-keys.json")` (`src/keys.ts`).
- Device allowlist and the other keyed stores: `runtime.state.openKeyedStore` under plugin id `yorozu` (`src/devices.ts`, `src/runtime.ts`).
- Upload spool, Live Activity records, the local pairing file: under `resolveStateDir()` (`src/attachments.ts`, `src/relay.ts`).
- None of these paths comes from where the plugin's files are. `test/package.test.ts` checks that the keys path and the device store are the same from the package as from `src/`.

No storage schema changes. Steps for moving a Gateway that links a checkout over to the package are not part of this change.

## Not verified

- `openclaw plugins validate` and `openclaw plugins pack`: not run. The 0.18.0 archive was installed into an isolated OpenClaw 2026.12.1 profile and its Gateway started: the plugin loaded and the channel started; before the manifest declared `contracts.conversationAccess`, that run logged `before_prompt_build` as blocked, and after it the warning was gone.
- `release-host.yml` on GitHub: nothing ran there before merge. Its shell steps were run only offline, against a stand-in for `gh`: target order across pages, a release that predates the script, the beta and stable rules, API failures, and for the `attach` step by release ID a clean upload, a release deleted before the list, a release that answers 404 on its first read (skipped, and the next target still attached), a tag moved before and after the upload, a recreated release, a read that fails with a server error before the upload (fatal), a 404 on the read after the upload (fatal), a stable mismatch and a beta replacement. Never run against GitHub: the upload through `gh api` to `uploads.github.com`, the delete by asset ID, the tag read through `git/ref/tags`, and the `HTTP 404` line of `gh` that the skip looks for. The two extra checkouts, the `workflow_run` conditions and the artifact layout were not run either. The `prerelease` check of the read by ID was never run against GitHub either.
- The oldest OpenClaw (2026.10.5): `captureEffectAuthority` was looked up in the npm packages (missing in 2026.9.8 through 2026.10.4, present from 2026.10.5). No run of the plugin on OpenClaw 2026.10.5 is recorded here, so the floor rests on the exports alone.
- `clawhub package publish`: the command is from OpenClaw's docs and was not run.
- `cron-store-runtime` is on OpenClaw's private list ([openclaw-channel.md](../openclaw-channel.md)); whether an installed package may import it decides whether the Automations tab lists jobs or answers `error`. `src/cron.ts` imports it only when the list is asked for, so a host that withholds it still loads the plugin; `test/package.test.ts` checks that against a stand-in for OpenClaw. On a real install in an isolated OpenClaw 2026.12.1 profile the packaged module listed the store's real jobs, so the tab works there; OpenClaw 2026.9.8 exports the helpers it uses, but no job list was read on it.
