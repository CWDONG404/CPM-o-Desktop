# Contributing to CPM-o Desktop

Thanks for being here. Bug reports, reproductions, documentation fixes and code are welcome.

## Before you start

CPM-o Desktop is a large application with several independently testable packages. For a change larger than a focused fix, open an issue first and describe the problem, the expected behaviour and the area it affects.

Small pull requests are easier to review and integrate. Please keep each pull request focused, avoid unrelated formatting, and avoid moving files unless the change requires it.

After changing configuration fields, rebuild the core and its dependencies with `pnpm --filter @cpmo/core... build`, then run `pnpm config:reference`. Commit both generated files: [config-reference.md](docs/config-reference.md) and [config.example.json](docs/config.example.json).

## Development environment

| Requirement | Version |
| --- | --- |
| Node.js | 22.23.3 recommended |
| pnpm | 11.7.0 (pinned in package.json) |

No database server is needed. SQLite is created on first run.

```sh
pnpm i
pnpm -r build
pnpm dev
```

The development server starts the admin UI and local API. The exact ports are printed by the command.

See the [developer index](docs/index.md) for architecture, configuration and packaging. Use `bash scripts/dev-isolated.sh` for screenshots, demos and destructive experiments. It runs against temporary data and keeps your normal data directory untouched.

Model endpoints and API keys belong in local settings. Do not commit them.

## Repository layout

| Path | What lives there |
| --- | --- |
| `packages/protocol` | shared types and schemas |
| `packages/core` | the application core, storage and plugins |
| `packages/admin-server` | the local REST and WebSocket server |
| `apps/admin-web` | the main interface |
| `apps/coding-web` | the coding front door |
| `desktop/` | the Tauri shell and packaging scripts |
| `tools/dynamic/` | hot-registered runtime tools |
| `scripts/` | development utilities, model downloads and probes |
| `docs/` | architecture and user-facing documentation |

## Tests and checks

Run the checks that cover your change before opening a pull request.

```sh
pnpm -r test
pnpm e2e
pnpm lint
```

`apps/coding-web` uses `typecheck` as its package check. If you touched that application, also run:

```sh
pnpm --filter @cpmo/coding-web typecheck
```

A bug fix should include a regression test when practical. If a test is not practical, describe the manual verification in the pull request.

Product code should report real errors. Keep stubs, fakes and fixtures under test directories. Use synthetic conversations, IDs and timestamps in regression tests.

## Pull requests

Please include:

- what changed and why;
- how you verified it;
- any user-visible strings or configuration keys that were added;
- screenshots or a short recording for interface changes;
- a note about audio-path verification when the change can affect real-time voice handling.

Never include credentials, private endpoint parameters, private transcripts or unrelated generated files in a pull request.

## Reporting bugs

Use the issue templates. Include the operating system, app version, relevant model or provider, and whether the issue reproduces with the isolated development stack. Redact endpoint URLs, tokens and conversation content before posting logs.

For security issues, do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), the same terms that cover this project.
