# Yorozu

Yorozu is an end-to-end-encrypted chat channel for OpenClaw: a native app for iPhone, iPad and Mac that talks to your own OpenClaw agent. OpenClaw runs the agent, sessions, memory and cron; Yorozu only carries messages.

## Components

- `plugins/openclaw-yorozu`: the TypeScript channel plugin inside the OpenClaw Gateway. Holds the host keys and connects out to the relay.
- `apps/relay`: the relay, a Cloudflare Worker that passes sealed frames between plugin and devices and sends push.
- `apps/ios`: the SwiftUI client for iPhone, iPad and Mac (Tuist project).
- `packages/YorozuWire`: the shared Swift wire package.
- `apps/mcp`: a read-only help MCP server for AI agents ([docs/help-mcp.md](docs/help-mcp.md)).
- `apps/web`: the website, yorozu.yumi.to (Astro on Cloudflare): `pnpm --filter @yorozu/web dev|build|test`; deploys on merge (`deploy-web.yml`).

## Install

Download the plugin package and its `.sha256` file (for version 0.18.0, `openclaw-yorozu-0.18.0.tgz` and `openclaw-yorozu-0.18.0.tgz.sha256`) from a [GitHub Release](https://github.com/izyuumi/yorozu/releases). Then, in that folder, with `VERSION` set to the version in the file name:

```sh
VERSION=0.18.0
shasum -a 256 -c "openclaw-yorozu-$VERSION.tgz.sha256" &&
  openclaw plugins install "./openclaw-yorozu-$VERSION.tgz" --accept-capabilities &&
  openclaw gateway restart
openclaw yorozu pair          # scan the QR, or paste the link, in the app
```

The install runs only when `shasum` answers `OK`.

No clone is needed. To develop the plugin, link a checkout instead: `openclaw plugins install --link plugins/openclaw-yorozu --force --accept-capabilities`.

Full steps, config keys and troubleshooting: [docs/setup.md](docs/setup.md).

## Build

```sh
mise install                                     # Tuist, pinned in mise.toml
swift build --package-path packages/YorozuWire   # the wire package
scripts/build_native.sh [--restart]              # the Mac app, into /Applications/Yorozu.app
pnpm install && pnpm --filter @yorozu/relay test # the relay's typecheck and tests
```

Compile checks, releases and CI: [docs/release.md](docs/release.md).

## Docs

- [Status](docs/status.md)
- [Architecture](docs/architecture.md)
- [Setup](docs/setup.md)
- [Release](docs/release.md)
- [Plugin reference](plugins/openclaw-yorozu/README.md)
- [Help MCP server](docs/help-mcp.md): lets an AI agent answer Yorozu setup and usage questions
- [OpenClaw channel SDK facts](docs/openclaw-channel.md)
- [Wire contract](docs/ios-relay-contract.md), including `push_preview_key` (a per-session preview key sent over a pq1 session; [Push](docs/ios-relay-contract.md#push))
- [Owner decisions](OWNER_DECISIONS.md)
- [Working rules](AGENTS.md)

## License

MIT, see [LICENSE](LICENSE).
