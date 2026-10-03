<div align=center>
<img src="./apps/maestro-renderer/src/assets/icons/app-icon.png" height="200px">

# Release Maestro

</div>

A desktop app for your music. Scan your local collection into a searchable library, and track new releases from Bandcamp by importing notifications from your inbox — browse both with cover art and full metadata, without leaving the app.

## Download

Download the latest installer from [GitHub releases](https://github.com/floydnant/release-maestro/releases):

- [macOS, Apple Silicon and Intel](https://github.com/floydnant/release-maestro/releases/latest/download/Release-Maestro-macOS-universal.dmg)
- [Windows, x64](https://github.com/floydnant/release-maestro/releases/latest/download/Release-Maestro-Windows-x64.exe)
- [Linux, x64](https://github.com/floydnant/release-maestro/releases/latest/download/Release-Maestro-Linux-x86_64.AppImage)

## Tech Stack

| Layer      | Technology                           |
| ---------- | ------------------------------------ |
| Frontend   | Angular, Tailwind CSS, Spartan UI    |
| Backend    | Electron, Node.js                    |
| Audio tags | Rust (metadata-engine sidecar)       |
| Database   | SQLite (better-sqlite3), Drizzle ORM |
| Validation | Zod                                  |
| Scraping   | Native fetch, Cheerio                |
| Build      | Nx (monorepo), electron-builder      |
| Testing    | Jest (unit), Playwright (E2E)        |

## Prerequisites

- Node.js (use the version in [`.node-version`](.node-version))
- pnpm (install it separately if the command is unavailable)
- Rust (`cargo` and `rustc`) at or above the minimum in
  [`rust-version`](apps/metadata-engine/Cargo.toml) for the metadata-engine sidecar.
  Development builds only the host architecture. `make dev` does not require `rustup`.
- `rustup` for macOS packaging, which builds the sidecar for both Apple Silicon and Intel
- macOS (required for Apple Mail email import; the app itself builds on all platforms)

## Getting Started

```bash
make install # or make i
make dev
```

Node.js, pnpm, and Rust are required. Electron downloads its binary on first use, so the first app
launch or Electron test run needs network access or a populated Electron download cache.

[`package.json`](package.json) declares the supported Node.js ranges in `engines.node` and the
pnpm release in `packageManager`. pnpm normally downloads and runs that release automatically.
If an older pnpm fails to switch versions with `ENOEXEC` on macOS, run this command from the
repository root and retry the install.

```bash
npm install --global --allow-scripts=pnpm "$(node -p 'require("./package.json").packageManager')"
```

`make install` installs the root package from the lockfile, fetches the locked Rust crates, and
installs Playwright Chromium with its system dependencies. Linux system dependencies may require sudo. Chromium
requires an OS supported by the installed Playwright version.

`make dev` builds the host metadata-engine binary and starts the Angular dev server and Electron
main process with hot reload. The host binary lives in `apps/metadata-engine/target-dev/release`,
separate from the packaging binary in `target/release`. Development always uses this host path.
The instance supervisor starts before Nx and tracks dependency builds as part of startup, so
`make dev-stop` remains available during startup. `make dev-list` also reports unregistered worktree
listeners and direct Nx dev servers on macOS and Linux with `lsof`.
If the host binary is missing, rebuild it with the command below; old release or debug builds are not used.

Each Git worktree gets stable debug ports and its own `.app-data.dev`. The Electron window title shows
the slot number when the bundle matches a standard slot, or the renderer port otherwise. Use `make dev-status` to inspect this worktree. The [development instance guide](docs/dev-instances.md)
covers the full command list, lifecycle, concurrency rules, and recovery.

Codex and Claude Code use the same advisory session hook. Codex asks you to review the project hook
in `/hooks` because it records trust against the command hash. Claude Code applies its normal project
settings approval. Declining either hook does not break allocation or cleanup. The MCP wrappers in
`.mcp.json` and `.codex/config.toml` resolve the current worktree's CDP endpoint when they start.

Use `pnpm exec nx build metadata-engine` to build only the host sidecar.

For live UI inspection and screenshots, use [`inspect-running-app`](.agents/skills/inspect-running-app/SKILL.md)
to attach to the Electron window that `make dev` opens. The Angular dev server supplies assets to
Electron. Opening its URL in a browser leaves the renderer without Electron APIs or IPC.

## Commands

`make` is the repo-wide interface — run `make help` for the full list. It is what CI runs.

```bash
make sure          # format, lint, build, unit test, development Electron/renderer E2E
make affected      # build, lint, unit/E2E tests for affected projects; no formatting
make format-check  # non-mutating formatting check
make e2e           # full Electron E2E against the development build
make e2e-production # package and test the production desktop app for this OS
make e2e-renderer  # renderer-only E2E (type-checks itself first)
make security     # scan npm and Rust dependencies for known vulnerabilities
make security-runtimes # inventory bundled Chromium/Node; fail on overdue updates or unknown inventory
make security-runtimes INVENTORY_ONLY=1 # report freshness reviews; fail on unknown inventory
make security-remediation-plan # preview eligible npm and Node security fixes
make security-remediate # apply verified fixes in a disposable checkout
make sbom         # generate repository and runtime CycloneDX inventories
make sbom-release # add an artifact inventory after make package
```

`make sure` mutates formatting. Electron E2E and renderer E2E may run together. Electron E2E uses
its own build output, so it can also run alongside `make dev` in the same worktree.

After installation, run `make agents-check` to validate the agent skills and harness adapters.
`make typecheck-js` checks repository JavaScript. CI, `make lint`, `make test-tools`, and `make affected` run it.

`make test-tools` runs the repository tools tests and is part of `make test` and `make sure`.

For focused work, use Nx; see the [fast-iteration examples](docs/testing.md#fast-iteration) for file
and test-name filters.

```bash
pnpm exec nx test maestro-renderer
pnpm exec nx lint maestro-electron
pnpm exec nx build maestro-core
```

There is no repo-wide typecheck target; `build` is the type gate for app code. See
[docs/testing.md](docs/testing.md) for testing strategy, E2E conventions, and fixture guidance.

## Documentation

- [CONTEXT-MAP.md](CONTEXT-MAP.md) — the two product contexts (music library, release feed), their
  glossaries in [docs/contexts/](docs/contexts/), and which projects each context spans
- [docs/adr/](docs/adr/) — architectural decisions and the reasoning behind non-obvious ones
- [docs/testing.md](docs/testing.md) — test layers, E2E conventions, fixtures
- [docs/security.md](docs/security.md) — vulnerability gates, exceptions, and SBOM outputs

## Renderer UI

Standard controls use Spartan UI. Its Brain runtime is an npm dependency; editable Helm components
live in [shared/ui](apps/maestro-renderer/src/app/shared/ui/). Their defaults use Release Maestro's
generated semantic tokens, system typography and desktop interaction states. Customize those shared
defaults once so buttons, fields, cards and overlays stay consistent across screens.

Product components still own music data, scan state, windowed grids and navigation. The UI library
does not change [browse windowing and selection](docs/adr/0004-browse-queries-are-windowed-and-selections-carry-a-query.md)
or [route history](docs/adr/0006-only-route-changes-are-history-steps.md). The design-system specimen
shows the shared components and their interaction states.

For new controls and component updates, follow
[frontend-design](.agents/skills/frontend-design/SKILL.md) and the
[shared UI maintenance guide](apps/maestro-renderer/src/app/shared/ui/README.md).

## Projects

Six Nx projects, each with a `runtime:*` tag:

- **`maestro-electron`**, `runtime:main` — Electron main process: backend services, the IPC API,
  the database.
- **`maestro-renderer`**, `runtime:renderer` — Angular frontend: feed UI, library import, audio
  player, settings.
- **`maestro-core`**, `runtime:shared` — shared Zod schemas and types. The contract for everything
  crossing the main/renderer and metadata-engine boundaries.
- **`metadata-engine`**, `runtime:sidecar` — Rust sidecar that reads and writes audio file tags.
- **`maestro-e2e`**, `runtime:test` — renderer and full-Electron E2E, including packaged-app coverage.
- **`eslint-plugin-design-system`**, `runtime:tooling` — renderer class validation and lint rules.

`apple-scripts/` holds the AppleScript that exports mail out of Apple Mail; `drizzle/` holds
migrations. A project's `project.json` declares its explicit configuration, but Nx can infer
additional targets. Use `pnpm exec nx show project <project> --web false` for the effective project and
target inventory.

Note that the project layout is not the product layout: both product contexts (music library, release
feed) cut across `maestro-electron`, `maestro-renderer`, and `maestro-core`. See
[CONTEXT-MAP.md](CONTEXT-MAP.md).

ESLint uses `runtime:*` tags to check imports between workspace projects. The renderer, main process,
shared contracts and tests can import only shared libraries. Tooling can import only tooling libraries.
An untagged project cannot import another workspace project. The sidecar tag limits imports to other
sidecars in ESLint, but the Rust project's lint target runs Clippy alone.

The renderer and main process share contracts through `maestro-core`. Neither imports the other's
implementation. Shared contracts can use `import type` for Node and Electron but cannot load them
at runtime. Use quoted paths with standard imports, `import type`, `import()` or `require()` for
workspace paths and aliases so Nx can check the target. Renderer-local Spartan aliases remain
supported. Violations fail ESLint.
Project declarations are lint cache inputs, so changing a runtime tag invalidates cached checks.

## Building for Distribution

```bash
make package
```

On macOS, packaging requires `rustup` to install both Rust targets and creates a universal sidecar.
`make package-dir`, `make package`, and `make build-engine` use the packaging-only
`metadata-engine:build-package` target and retain that requirement.

Produces platform-specific distributables in `dist/executables/`:

| Platform | Format               |
| -------- | -------------------- |
| macOS    | DMG (universal)      |
| Windows  | NSIS installer (x64) |
| Linux    | AppImage             |

Merge the release-please PR to publish a version. Quality runs the packaged Electron and renderer
E2E suites on the release PR. The release workflow builds the tagged commit on all three platforms
and attaches the installers to its GitHub release. Dependency changes produce patch bumps.
See [the release guide](docs/releasing.md) for App setup, commit types,
and retrying a failed publication.

## Database

Release Maestro uses SQLite with Drizzle ORM. Migrations live in `drizzle/` and are applied automatically on startup.

To generate a new migration after changing the schema — the name is required:

```bash
make db-generate NAME=add_users_table
```

`make db-check`, which CI runs, fails when the schema has changes without a migration or when
drizzle-kit cannot load the schema.

Not all state lives in SQLite. User settings are a `conf` file in the app's **config** dir; library
scan state (`library-state.json`) is a separate `conf` file in the **data** dir, because it is derived
state that belongs with the database rather than user configuration
([ADR 0001](docs/adr/0001-main-process-owns-scan-lifecycle.md)). To reset just the library — song
tables plus that sidecar, leaving migrations and the release feed intact:

```bash
make db-truncate-library
```

## License

Copyright (c) 2026 Floyd Haremsa. All rights reserved for the original,
project-specific code in this repository. A small set of scaffold-derived files
is excluded pending rewrite and/or third-party notice cleanup. See
[LICENSE.md](LICENSE.md).

Copied Spartan Helm components retain their upstream
[MIT license](apps/maestro-renderer/src/app/shared/ui/LICENSE).
