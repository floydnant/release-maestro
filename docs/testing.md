# Testing Guide

Use Nx for focused work and Make for repo-wide verification. The `Makefile` is the public interface
used by CI; `pnpm exec nx show project <project> --web false` is authoritative for one project's targets.
The [`e2e-testing`](../.agents/skills/e2e-testing/SKILL.md) skill adds Playwright authoring guidance.

## Choose the layer

Run `make install` or `make i` to install the pnpm packages, fetch Rust crates, and install Playwright
Chromium with its system dependencies before running the checks below.

- Unit tests cover renderer components, Electron services, core schemas, and metadata-engine behavior
  close to the code under test.
- Metadata-engine E2E tests run its compiled Rust worker over JSONL against independently authored
  audio fixtures. They run with `pnpm exec nx test metadata-engine`, alongside its unit and protocol tests.
  See [the metadata fixtures](../fixtures/metadata/README.md) for coverage and regeneration.
- Renderer E2E uses a browser with mocked Electron IPC. Use it for UI state matrices—loading, empty,
  error, retry, settings, and progress—that are awkward to arrange through the real app.
- Electron E2E launches the full app and covers renderer, IPC, filesystem, SQLite, and the metadata
  worker together. Use it for critical happy paths and integration boundaries, not every UI branch.
- Scale checks seed SQLite directly and assert query plans rather than wall time. Browse surfaces are
  designed for 50k–500k songs ([ADR 0004](adr/0004-browse-queries-are-windowed-and-selections-carry-a-query.md));
  adding a sortable column means adding its index and a case to `library-browse.scale.spec.ts`.

Development Electron E2E runs `prepare-electron.ts` once through Playwright global setup before
starting its workers. The installer checks the pinned version and refreshes a missing or stale binary.
This prevents parallel workers from initiating the same download. Production E2E uses the packaged
executable, prepared by its packaging dependency. Renderer E2E needs no Electron binary.

Both application E2E layers live in `apps/maestro-e2e/`. Do not use renderer E2E for routing smoke tests or happy
paths that need real IPC, files, database state, or the sidecar.

### Renderer scenario harness

`apps/maestro-e2e/src/renderer/scenario-harness.ts` installs a browser-side Electron IPC fake before
Angular starts. Scenario responders can run in Node when an answer depends on the request, such as a
windowed query. See [the harness README](../apps/maestro-e2e/src/renderer/README.md) for builders,
presets, pending handlers, sequences, and computed responders.

Pure scenario helpers have Jest tests in `src/renderer/**/*.test.ts`. Run them with
`pnpm exec nx test maestro-e2e`; `make test` and `make sure` include this target. Playwright owns
`*.spec.ts`, including the browser integration contract in `harness/scenario-ipc.spec.ts`.

Do not mock Node modules such as `fs` or `child_process` in renderer E2E; renderer behavior should use
typed IPC. The default scenario has a configured library folder so unrelated tests are not redirected
to onboarding. Override `get-settings` when onboarding is the scenario under test.

## Fast iteration

Filtered runs are useful during iteration and can be enough for a handoff during active collaboration.
Choose any broader check by the changed behavior and delivery scope in
[`verification-loop`](../.agents/skills/verification-loop/SKILL.md).

Jest-based unit test, filtered by file and test name:

```bash
pnpm exec nx test maestro-renderer --runInBand \
  --testPathPatterns=app.routes.spec.ts \
  --testNamePattern="includes debug"
```

Repository tools tests, filtered by file:

```bash
make test-tools TOOLS_TEST_ARGS=--testPathPatterns=security
```

Playwright spec and title filtering through Nx:

```bash
# Renderer E2E
pnpm exec nx run maestro-e2e:e2e-renderer -- \
  apps/maestro-e2e/src/renderer/feed/feed-playback.spec.ts \
  --grep "plays and seeks"

# Full Electron E2E against the development build
pnpm exec nx run maestro-e2e:e2e -- \
  apps/maestro-e2e/src/electron/library-import.spec.ts \
  --grep "library routes are available"

# Full Electron E2E against the packaged production app
pnpm exec nx run maestro-e2e:e2e-production -- \
  apps/maestro-e2e/src/electron/library-import.spec.ts \
  --grep "library routes are available"
```

## Checks for completed work

Choose from these checks according to the changed boundary and the handoff. The list is not a
sequence to run in full. For a PR, CI supplies broad gates for the pushed commit; run local checks
for risks that need earlier feedback or are outside CI.

```bash
pnpm exec nx test maestro-renderer     # one project's unit suite
pnpm exec nx build maestro-electron    # build/type gate for one project
make e2e-renderer                      # renderer scenario suite
make e2e                               # full development Electron suite
make e2e-production                    # cached package + production Electron suite
make dev-instance-self-test            # two-worktree instance-manager check
make format-check                      # non-mutating repo formatting check
make affected                          # affected build/lint/unit/development-Electron/renderer checks
make sure                              # formats, then lint/build/unit/development Electron/renderer E2E
```

`make sure` mutates formatting. `make e2e-production` remains separate because it packages the app,
excludes the development-only debug-console spec, and checks file-URL routing, lazy chunks, and
cross-platform packaging behavior.

CI runs `make dev-instance-self-test` as a separate job. Run it locally after committing changes to
`tools/dev-instance`; it starts two complete development stacks in temporary worktrees from `HEAD`,
so uncommitted changes are not included. It prepares the shared Electron binary before starting either stack.
`make test-tools` runs the focused repository tools suite. `make test` and `make sure` include it.
It also exercises the real ESLint configuration with allowed and forbidden process imports,
including type-only imports and shared-contract restrictions.
It includes the security gate, exception expiry, checksum verification, SBOM dependency scope, and
GitHub dependency-snapshot graph tests.
The tools suite also covers remediation freshness, rollback, complete advisory removal, and PR
retry behavior. Node runtime tests cover release selection, LTS status, monotonic updates, preview
isolation, combined rollback, failure cleanup, and publication through the existing bot PR.
Use `make security-remediation-plan` for a live advisory preview without changing dependency inputs.

Run `make security` separately for current npm and Rust vulnerability advisories, and `make sbom`
for dependency inventories. See [security checks](security.md) for setup, CI, and exception policy.
`make security-runtimes` separately inventories locked Electron, Playwright, and Puppeteer browser
declarations against current upstream releases. A review-required result is not a confirmed CVE.
PRs use `make security-runtimes INVENTORY_ONLY=1` to report freshness reviews and fail on unknown
inventory. Main and scheduled scans enforce a seven-day upstream update grace period.
Unsupported Electron lines get no grace. See `docs/security.md` for release timing and quarantine.
The tools suite covers runtime freshness, missing inventories, stale feeds, and network failures.

Production packaging is cached. The launcher resolves electron-builder's unpacked layout on macOS,
Windows, and Linux, and CI runs the production suite on all three. E2E windows remain visible but
unfocused by default, so a screenshot of a test run never steals focus; set
`RELEASE_MAESTRO_E2E_BACKGROUND=0` to activate the window while debugging.

To inspect the development app rather than a test run, attach to the worktree-specific debug ports
that `make dev` opens. `make dev-status` prints them.
The [`inspect-running-app`](../.agents/skills/inspect-running-app/SKILL.md) skill owns that
workflow. Reach for it before you write a throwaway spec to look at something.

Electron creates its browser context outside Playwright Test's managed browser fixtures, so
`launch-release-maestro.ts` starts context tracing explicitly and attaches the archive when the app
closes. The trace includes timeline screenshots, DOM snapshots, network activity, and sources. A test
that relaunches the app has one trace attachment per launch. Use `make e2e-show-report` to inspect
them. Standalone screenshots are for on-demand visual review of the running app, not routine E2E
diagnostics; keep one-off captures out of committed behavioral specs.

### Which CI jobs run

On every PR and main push, the Quality workflow runs `make typecheck-js` and `make format-check`
in the format job. The agents job checks the agent harness.
The [job selector](../tools/ci/select-checks.mjs) compares the checkout with the PR base or the previous
main commit. A new commit cancels the previous Quality run for that PR, including its installer builds.

- Docs and skill edits can finish after the format and agents jobs.
- Edits to application and core unit specs, Rust integration tests, and metadata fixtures run
  lint and tests without packaging the app. Tailwind excludes renderer unit specs from generated
  styles. Repository tool fixtures run the tools suite.
- Edits to Jest tests in the E2E project's renderer and support directories run lint, unit tests,
  and `make typecheck-e2e`. When a Playwright suite runs, its Nx target handles the type check.
- Changes specific to the packaged Electron or renderer suite run that suite with lint and unit tests.
  Edits specific to development Electron E2E run lint, unit tests, and the E2E type check.
- Security workflow, runtime scanner, and exception edits run the repository tools tests. Changes
  to the SBOM generator also build installers so CI exercises artifact scanning.
- Shared build inputs such as lockfiles select all job types. Release PRs, manual Quality runs,
  and unavailable diffs run all Quality tests. To produce installers manually, run Build.

For renderer UI changes, PRs run the Chromium suite on Linux and packaged Electron tests on all
three platforms. Windows lists the renderer tests through the development-instance manager to check
process startup. Changes to the manager, renderer Playwright configuration, port helper or its shared
parser, proxy, E2E project settings, or renderer `serve` target run the full browser suite on all
three platforms.
Main pushes that select renderer E2E also run the full suite on all three platforms.

### Type checking

Run `make typecheck-js` to check repository JavaScript with TypeScript and JSDoc. The root `jsconfig.json` supplies the compiler options to editors and CI. It checks tracked files and new, unignored files with a `.js`, `.cjs`, `.mjs`, or `.jsx` extension. This includes scripts, configs, fixtures, and tests. Node runs the original files directly.

For buildable projects—renderer, Electron, and core—the build is the type gate. A green Jest run is
not a type check. Projects with nothing to build expose a `typecheck` target; all E2E targets depend on
`maestro-e2e:typecheck`, and `make typecheck-e2e` runs it alone.

## E2E conventions

Use locators in this order:

1. Role and accessible name.
2. Label.
3. Visible text when the text is the user contract.
4. `data-testid` only for non-user-facing hooks or values that cannot be made accessible cleanly.

Use web-first assertions such as `await expect(locator).toBeVisible()`. Each test must run alone, with
fresh state arranged in `beforeEach` or the test itself.

### Wait for outcomes, not time

Playwright returning from an action does not mean the application has settled. Wait for the outcome:

- Use retrying locator assertions for DOM state and `expect.poll` for IPC calls, query windows,
  geometry, or values from `evaluate`. Polling callbacks should return an incomplete value, not
  throw, while work is pending.
- Send input through its locator, for example `tile.press('ArrowRight')`, because rendering may
  replace a focused node before a later `page.keyboard.press`.
- For virtualized lists, assert the visible item and requested data window. Assert `scrollTop` only
  when the pixel offset is the contract.
- Let the source page settle before baselining recorded calls, then filter them to the route or entity
  under test.

Do not hide races with `waitForTimeout`, longer timeouts, retries, or reduced motion. The suites use
`no-preference`; reduced-motion tests must opt in and restore it. Wait for animation outcomes, not
durations. To reproduce a CI failure, repeat the smallest slice with retries disabled:

```bash
pnpm exec nx run maestro-e2e:e2e-renderer -- \
  apps/maestro-e2e/src/renderer/library/albums.spec.ts \
  --grep "arrows moving between tiles" --repeat-each=10 --retries=0
```

Electron E2E must isolate filesystem inputs and app state:

- Copy committed media into a fresh temporary library; never mutate source fixtures.
- Launch with a fresh `RELEASE_MAESTRO_APP_DATA_DIR` so database, config, cache, logs, and temp files
  cannot leak between tests.
- Keep full-app tests broad but few.

The Electron and renderer suites obtain transient port bundles from the same instance manager as
development. They release those bundles after Playwright exits and the transient renderer port is
free, including in CI. Electron E2E
and renderer E2E claim different mutable resources and can still run together. Electron E2E conflicts
with a live development stack because both rebuild the Electron development output. If a run is
rejected, `make dev-list` names the workflow holder and `make dev-log` shows the orchestration event.
Use `make dev-status` for this worktree's development allocation. Set `JSON=1` on
`make dev-log` for JSONL output.

## Fixtures

Reusable fixtures live in `fixtures/`. Generate tagged scan libraries with
`apps/maestro-e2e/src/fixtures/tagged-library.fixture.ts` rather than committing similar binaries.
Renderer playback serves the committed MP3 through `audio.fixture.ts`; do not replace it with a remote
URL because the playback regression deliberately puts Chromium offline.
