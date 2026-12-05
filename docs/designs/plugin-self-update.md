# Updating the host plugin when the app reconnects

The Apple app and share extension send `PeerInfo.requiredPluginVersion` as the optional SemVer string `min_plugin_version` in the encrypted `peer_info`. The first hello from an authenticated, paired native device starts a background check on either the relay or direct path. Normal protocol negotiation and message delivery proceed independently. Browser sessions cannot trigger updates. Old apps omit the field. Older plugins ignore it and need an initial installation of an updater-capable plugin to participate.

The host reads its plugin version from its own `package.json`. An absent or malformed minimum, or an installed version that already satisfies it, requires no action. The host serializes attempts from all devices. Before fetching, it records the requirement and attempt time in the retained `gateway` keyed store. SemVer build metadata is ignored for throttling. After a failure, a reconnect can retry the same requirement once six hours have passed, even in the same Gateway process. A successful install and restart satisfies the requirement. There is no timer.

## Managed and linked installs

OpenClaw can run code from a snapshot, so the host checks the package root supplied at registration. Its real path must be in OpenClaw's `extensions` or `npm` directory under the active config directory. Any `.git` file or directory in its ancestry excludes it. The local `openclaw plugins inspect yorozu --json` install record must identify the running package as an archive or npm install at the same path. For other installs, the Gateway notice gives the required version and directs the owner to update through the original installation method. For a checkout, that means running `git pull` and restarting the Gateway. The host skips release discovery for these installs.

## Release verification

The host lists pages of published GitHub Releases for `izyuumi/yorozu`. Package asset names determine plugin versions independently of app tags. The highest stable plugin meeting the minimum wins. If only prereleases qualify, the highest qualifying prerelease wins. Drafts are ignored.

Download URLs are built from the fixed repository, release tag and asset name. Every hop must use HTTPS on the default port and one of `api.github.com`, `github.com`, `objects.githubusercontent.com` or `release-assets.githubusercontent.com`. Requests share a two-minute deadline. Streaming byte counts cap the package at 20 MiB and the checksum file at 1 KiB.

Before install, the SHA-256 of the downloaded bytes must agree with both the GitHub API asset digest and the digest and filename in the sibling `.tgz.sha256` file. OpenClaw's bounded archive reader checks all paths and entry types, rejects traversal and links, and reads only the two manifests from the npm tarball. The package name must be `openclaw-yorozu`, the version must match the selected asset, and the plugin ID must be `yorozu`. This trusts GitHub and the repository's release publishers. There is no separate package signature scheme yet.

## Install and failure handling

The host rechecks install ownership, then invokes `openclaw plugins install <verified.tgz> --accept-capabilities --force` with an argument array. OpenClaw 2026.12.1 requires `--force` to replace an existing package from a local archive noninteractively. The host removes its private temporary directory on success or failure. Only a successful install proceeds to `openclaw gateway restart --safe`, which allows active work to drain.

A failed download or verification leaves the running package in place. An install failure leaves the current process serving without requesting a restart. If the safe restart fails after installation, the notice identifies that stage and the next eligible reconnect can retry the restart alone. The Gateway posts at most one failure notice per required version in the most recent unarchived conversation. If delivery fails or no conversation is available, a later eligible attempt can post the notice. Updater bookkeeping uses its own attempt keys. Pairings, device records, host keys and relay registration stay under their existing owners.
