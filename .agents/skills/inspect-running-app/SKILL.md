---
name: inspect-running-app
description: Inspect the running Electron window through its CDP endpoint for UI checks, bug reproduction, console, network, or screenshots. Use for all live app inspection, including renderer UI work. For CPU, trace, and memory work use `profiling`; for committed Playwright specs use `e2e-testing`.
---

# Inspect the running app

Attach to the existing Electron window for all live UI inspection. Never open the renderer
dev-server URL in an external browser or browser preview. The page would lack Electron APIs
and IPC. The [renderer E2E harness](../../../docs/testing.md#renderer-scenario-harness) mocks
IPC for automated tests.

`make dev` opens two worktree-specific debug ports. Use the ports from `make dev-status`.

| Status field | Protocol                 | Answers                                                              |
| ------------ | ------------------------ | -------------------------------------------------------------------- |
| CDP          | Chrome DevTools Protocol | renderer DOM, clicks, console, network, renderer traces, screenshots |
| inspector    | Node inspector           | main-process CPU and heap profiles, Electron APIs, native dialogs    |

[`profiling`](../profiling/SKILL.md) covers choosing a process and what to measure once attached.

Both ports listen on loopback. The development-instance wrapper passes them to the
`serve-internal` target, which runs only in development.
Debugging stays enabled in dev so an agent can attach to an existing session without restarting
the app and losing the state it needs to inspect. Packaged builds do not use this executor.

## Find or start the app

Run `make dev-status` first. An MCP wrapper alone can keep the allocation `active` while the
app is stopped. Check this worktree's holders.

- If `dev-electron` is running, attach to it. If `dev-supervisor` is still starting the app,
  recheck status until `dev-electron` appears or the supervisor exits.
- If there are no `dev-*` holders and no unverified listeners, start `make dev` in a separate
  terminal and watch for its startup summary.
- If the renderer outlives both Electron and the supervisor, a listener is unverified, or startup
  fails, check `make dev-log` and follow [instance recovery](../../../docs/dev-instances.md#recovery).
  If recovery would interrupt another session, leave it running and report the blocking holder or port.

Check the debug endpoints directly if you need to diagnose a connection.

```bash
dev_status="$(make --silent dev-status JSON=1)"
cdp_port="$(node -p 'JSON.parse(process.argv[1]).bundle.cdp' "$dev_status")"
inspector_port="$(node -p 'JSON.parse(process.argv[1]).bundle.inspector' "$dev_status")"
curl -fsS "http://127.0.0.1:${cdp_port}/json/list"
curl -fsS "http://127.0.0.1:${inspector_port}/json/list"
```

## Drive the Electron window through the MCP server

`.mcp.json` and `.codex/config.toml` launch the repository MCP wrapper. It resolves this worktree's
CDP port when the server starts, so separate worktrees need no config rewrites. Prefer its tools over
hand-written protocol calls. `take_snapshot` returns an accessibility tree with stable `uid` refs, a
steadier handle on the UI than a DOM query.

Call `list_pages` on this worktree's Electron CDP endpoint. Use `select_page` on the existing
page whose URL matches the renderer port. Confirm the app UI with `take_snapshot`.

If the page is missing or attachment fails, try these steps.

- During startup, retry `list_pages` while Electron initializes. The debug ports can open before
  the window appears. Recheck `make dev-status` if startup stalls.
- If the last window was closed on macOS, Electron stays running. Reactivate this worktree's
  app from the Dock to recreate the window, then retry `list_pages`.
- Check `make dev-status` and `make dev-log`. Compare the wrapper's CDP endpoint with the current
  CDP port. Restart the wrapper after port reallocation. If MCP is unavailable, use
  [direct CDP](#reach-a-port-directly). If Electron still has no reachable app page, report
  the failed connection or missing window.

These constraints cost time when you meet them cold:

- `pageId` is a number. `list_pages` reports it.
- Electron has no tabs, so `new_page` fails with `Target.createTarget: Not supported`. One page
  exists and it is already open.
- `list_network_requests` reports traffic from the moment it attached. Attach first, then trigger
  the request, or reload the page.
- Browse snapshots can contain hundreds of grid nodes. Filter first, or use `evaluate_script` for
  one narrow fact.
- Screenshots are DPR 2 on Retina, so one CSS pixel is two image pixels.

### Client configuration

Claude Code uses `.mcp.json`; Codex uses `.codex/config.toml` after the project is trusted.
Both configs include the memory tools used by `profiling`. Restart the client after changing
its server configuration. Codex's `/mcp` shows the active servers.

Run `make install` before starting an agent client from the repository root. Both wrappers use
`pnpm exec` to run the installed MCP package, so the dependency manifest and lockfile control its
version. Dependency updates take effect after reinstalling and restarting the client.
If dependencies are missing, startup fails without downloading a fallback package.

Keep `--usageStatistics=false`. The server reports usage data to Google by default.
Both clients enable this server for the project, including its extra heap tools. Those tool
definitions cost context even when the app is not running; Electron attachment is lazy.

For interaction-heavy work, opt into the repository's pinned Playwright MCP server. Codex disables
it in `.codex/config.toml` so its tools do not consume context by default; start a session with
`codex -c mcp_servers.playwright.enabled=true`. Claude asks each user to approve project servers
from `.mcp.json`; leave Playwright unapproved until a task needs it. Other clients can run the same
repository wrapper:

```text
node tools/dev-instance/mcp-wrapper.mjs playwright
```

Keep Chrome DevTools MCP as the default because Playwright MCP does not provide performance traces.

Prefer exact accessible names for navigation links, such as
`getByRole('link', { name: 'Tracks', exact: true })`; result cards can include the same word.

The upstream skills ship under `node_modules/chrome-devtools-mcp/skills/`. These local skills
adapt them for Electron: attach to the existing window, use the separate Node inspector for
main-process work, and stub native dialogs. Upstream browser launch, new-tab, and extension
workflows do not apply to this app.

## Audit the current screen

Use [`frontend-design`](../frontend-design/SKILL.md) for the accessibility requirements.
Inspect names and reading order with `take_snapshot`, then exercise keyboard navigation with
`press_key` and check focus after each step.

`list_console_messages` with `types: ["issue"]` adds Chrome's reported issues. Set
`includePreservedMessages: true` only when issues from the last three navigations are relevant.
It reads the renderer console; startup and main-process logs stay in the `make dev` terminal.
For a Lighthouse accessibility audit, use `lighthouse_audit` with `mode: "snapshot"` to audit
the current state without reloading. Read failures from the JSON report path returned by the
tool; `outputDirPath` specifies a directory, not a report filename. Automated audits supplement
the keyboard and focus checks.

## Reach a port directly

Node 22 has a global `WebSocket`, so raw protocol access needs nothing installed. Use it when no
MCP server is available, and for main-process work, which no MCP server drives.

```js
const page = (await (await fetch('http://127.0.0.1:<CDP>/json/list')).json()).find(t => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
// Runtime.enable, then Runtime.evaluate with returnByValue and awaitPromise
```

The main process answers the same way at `http://127.0.0.1:<inspector>/json/list`. For CPU profiles, heap
snapshots, and performance traces, see [`profiling`](../profiling/SKILL.md).

**`Runtime.evaluate` on the main process needs `includeCommandLineAPI: true`.** Without it
`require` is undefined, `process.mainModule` is undefined too because the main process is a webpack
bundle, and every `require('electron')` throws a `TypeError` that points nowhere near the cause.

## Get past the folder picker

CDP cannot drive a native dialog, and `library:pick-folders` opens one that blocks onboarding.

Leave a reused session's native dialogs intact. In a session you started for this test,
stub the picker in the main process.

```js
const { dialog } = require('electron') // needs includeCommandLineAPI: true
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['/abs/path/to/library'], bookmarks: [] })
```

Click **Add folders** and confirm the folder appears. Click **Continue** to save the folders
and start the scan. For songs in a supported format, wait for **Your library is ready**.

Invoking `library:start-scan` from the renderer looks faster and costs more. It skips
`saveFolders`, so the folder never reaches settings and onboarding never finishes, leaving a state
the app cannot reach on its own. Save direct IPC for reading state, such as
`library:get-scan-status` and `get-settings`.

## Finish the session

Leave a pre-existing app session running. If you started `make dev` just for inspection, stop
it in its own terminal when finished. If the supervisor exited first, check `make dev-status`
and `make dev-list` before [recovery](../../../docs/dev-instances.md#recovery). `make dev-stop`
can also stop MCP wrappers, direct Nx servers, and orphaned E2E processes in this worktree.

A finding worth keeping belongs in a committed Playwright spec. See `e2e-testing`.

## Gotchas

- `make e2e` can run alongside `make dev`. Electron E2E uses a separate build output.
- The window is frameless. The window controls are custom DOM, not OS chrome.
- The renderer holds state in Angular signals. After a click, wait for stability before you
  evaluate, or you read the pre-update DOM.
