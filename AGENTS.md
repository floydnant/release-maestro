# Release Maestro

Nx monorepo: Electron main process, Angular renderer, a Rust metadata-engine sidecar, and a shared
core lib. See [README.md](README.md) for the stack and project layout.

## Inspect the Electron app

Inspect the live UI only in this worktree's Electron window. Follow
[`inspect-running-app`](.agents/skills/inspect-running-app/SKILL.md) to check `make dev-status`,
start `make dev` if needed, and attach over CDP. Never open the renderer dev-server URL in an
external browser or browser preview, even if attachment fails. The renderer needs Electron APIs
and IPC. [Automated renderer E2E](docs/testing.md#renderer-scenario-harness) supplies mocked IPC.

## What to read

Load guidance for the task at hand; do not load every document by default.

| Work                                | Read                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| Product behavior or domain language | [CONTEXT-MAP.md](CONTEXT-MAP.md), then the relevant context glossary                         |
| Architectural behavior              | [ADR index](docs/adr/README.md), then only relevant ADRs                                     |
| Tests or verification               | [docs/testing.md](docs/testing.md) and the verification skill                                |
| Inspecting or capturing the app UI  | `inspect-running-app` for the Electron window, then `profiling` for CPU, traces, or memory   |
| Renderer TypeScript or templates    | `angular-patterns`; add `frontend-design` for user-facing UI                                 |
| Async pipelines in either process   | `rxjs-streams`                                                                               |
| Linear issues or PRDs               | [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) and the relevant workflow skill |

[docs/agents/domain.md](docs/agents/domain.md) explains the context layout and repository-specific
overrides for generic skills.

An ADR is a standing constraint. When a required change conflicts with one, stop and report the
specific ADR and conflict; do not implement the change until it is resolved.

## Issue tracker

Issues and PRDs live in **Linear**, not GitHub Issues — `#123` in a commit subject is a pull
request; Linear issues are `MAE-123`.
Access Linear tickets only through the Linear MCP. Never use computer use, a browser, or the
integrated browser to access them.
See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) for the workflow and
the `/triage` skill for the states and labels.

## Verification

Choose verification by change risk and delivery scope. During active collaboration, a focused check
can be enough for the current slice. For a completed task, cover the changed behavior; for a PR,
use CI for broad gates. Reuse valid results and rerun only when later edits could invalidate them.
The `Makefile` is authoritative for repo-wide commands; `pnpm exec nx show project <project> --web false`
is authoritative for the effective targets of one project. Command examples in docs and skills are
intentional convenience summaries.

- **`make` for repo-wide checks** — `make sure`, `make affected`, `make test`, `make lint`,
  `make format-check`, `make build-prod`, `db-*`, packaging.
- **`make install` or `make i` for dependencies** — installs the root package, fetches locked Rust
  crates, and installs Playwright Chromium with its system dependencies. Node, pnpm, and Rust must
  already be installed.
- **`nx` for single-project checks** — `pnpm exec nx test maestro-renderer`,
  `pnpm exec nx build maestro-core`. Prefer it for focused work; file/name-filtered examples are in
  [docs/testing.md](docs/testing.md#fast-iteration).
- `make sure` formats, lints, builds, unit-tests, and runs development Electron and renderer E2E. It
  also runs `make test-tools` and mutates formatting. Use `make e2e` or `make e2e-renderer` when only
  one E2E layer is relevant.
- `make typecheck-js` checks repository JavaScript. CI, `make lint`, `make test-tools`, and `make affected` run it.
- `make test-tools` runs the repository tools suite. `make test` includes it; `make agents-check`
  checks only agent skills and harness adapters.
- `make security` scans npm and Rust lockfiles against current advisories. `make sbom` generates
  dependency inventories; `make sbom-release` also scans an existing package. See
  [docs/security.md](docs/security.md) for tooling, exception policy, and output limitations.
- `make security-runtimes` inventories locked Electron, Playwright, and Puppeteer browser declarations
  against upstream releases. Stale or unknown versions require review, not an automatic CVE verdict.
  Supported runtime updates have a seven-day grace period; unsupported Electron lines have none.
  PRs use `INVENTORY_ONLY=1` to report freshness reviews while still failing on unknown inventory.
- `make e2e-production` packages the app for the host OS and runs the production-compatible Electron
  suite. Use it for file-URL, lazy-loading, packaging, and cross-platform behavior.
- `make affected` runs build, lint, unit tests, development Electron E2E, and renderer E2E for
  affected projects. It does not check or mutate formatting.
- `make dev-instance-self-test` starts two temporary worktrees and verifies the development instance
  manager. CI runs it separately from `make sure`.
- Never use package scripts directly. Use the Make or Nx commands documented here.

Details in [.agents/skills/verification-loop/SKILL.md](.agents/skills/verification-loop/SKILL.md).

Before placing a bug fix or changing module responsibilities or interfaces, use
[codebase-design](.agents/skills/codebase-design/SKILL.md#during-implementation).
For a review with fixes, use [review-loop](.agents/skills/review-loop/SKILL.md).

Extend the suite that owns the behavior and test observable contracts or regressions.
Keep temporary verification probes in ignored `tmp/`; avoid duplicate coverage and tests that mirror implementation.

## Code patterns

- [frontend-design](.agents/skills/frontend-design/SKILL.md) — how the UI looks. Required for any
  user-facing change in `apps/maestro-renderer`: controls from `shared/ui` or added there from
  Spartan, design-system tokens and Tailwind first, accessibility built in, no bespoke visual
  direction. Never hand-edit a `*.generated.*` file; design
  tokens are generated from three source JSON files. Class lists are written
  `descriptor | utilities` — a semantic name for the element, then the styling.
- [angular-patterns](.agents/skills/angular-patterns/SKILL.md) — how renderer code is built. Signals
  hold state; bridge into a pipeline with `toSignal`/`toObservable`, never by subscribing to `set()` a
  signal. Extract a component once a template block owns its own state.
- [rxjs-streams](.agents/skills/rxjs-streams/SKILL.md) — asynchronous pipelines in **both** processes.
  A stream is for work where time matters; plain `async`/`await` for one-shots. The flattening
  operator is a behavioral choice — `exhaustMap` and `concatMap` are load-bearing here, see ADR 0001.

## Rules

- Migrations always take a name: `make db-generate NAME=cool-migration`. `make db-check` confirms
  the schema needs no further migration
- Commit messages use Conventional Commits with a mandatory `type:` prefix on the subject line
- Tests: prefer shared fixture files for reusable fixtures; keep fixtures inline only when clearly
  one-off to that spec
- Pull requests follow [.github/pull_request_template.md](.github/pull_request_template.md).
  Read it before creating or editing a PR body, fill its required parts, and remove placeholders
  and instructional comments. Supplying a body bypasses automatic template insertion.
- Attach screenshots and recordings directly to the GitHub PR. Follow
  [PR evidence](.agents/skills/file-pr/SKILL.md#pr-evidence) to upload them and replace outdated captures.
- Draft pull requests are only for work that is knowingly not mergeable. When the task is ready to
  hand to a reviewer, open the pull request as ready for review

## Keeping the docs true

Repository documentation describes current behavior, supported workflows, domain terms, and lasting
design decisions. Keep dated research reports, status updates, verification logs, and investigation
trails in the conversation or related Linear issue or PR discussion. Use ignored `tmp/` for local
working notes.
Extract lasting conclusions into the existing documentation or code comments that own the behavior,
with source links where useful. A research request alone does not call for a repository document;
honor an explicitly requested file destination. Dates in ADRs or maintained reference docs are fine.

These documents are only worth loading if they still describe the repository. Update them as part of
the change that invalidates them, not afterwards.

- **Dependency and tool versions** — link to the manifest, lockfile, or configuration that sets
  the version. Include a number in prose only when it matters to the explanation, such as a
  compatibility boundary or evidence about a specific release.
- **A domain concept the glossary doesn't have** — add it to the relevant
  `docs/contexts/*/CONTEXT.md` in the same change that introduces it. A term you had to invent to
  name your work is exactly what the glossary is for. Renaming or retiring a concept means editing
  the existing entry, including its _Avoid_ list.
- **A decision that is hard to reverse, surprising without context, and the result of a real
  trade-off** — offer an ADR ([docs/adr/README.md](docs/adr/README.md)). All three must hold; most
  decisions fail at least one and need no ADR.
- **A changed command, target, or verification story** — the `Makefile` is the source of truth, but
  the summaries in this file, [README.md](README.md), [docs/testing.md](docs/testing.md), and
  `verification-loop` restate it. Grep for the old command name and fix every copy.
- **A new or moved code path cited by a skill** — skills name concrete files as worked examples. If
  you move or delete one, update the skill that points at it.
