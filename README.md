# Agent Harness Bisect

[简体中文](README.zh-CN.md)

Find the plugin or combination of plugins that prevents an agent harness from starting. Agent Harness Bisect runs the harness with different plugin sets, measures startup overhead, and saves failures for replay. The same CLI works with terminal (TUI), desktop (GUI), and headless harnesses.

- **With an adapter:** supply a command that loads the selected plugins and reports startup success or failure. Pi is not required.
- **With [Pi](https://pi.dev/):** the built-in integration discovers installed extensions and provides an interactive menu and reversible repairs.

The package and primary command are now `agent-harness-bisect`. Existing scripts can still call `pi-extension-bisect`, and the Pi command `/extension-bisect` remains an alias for `/agent-harness-bisect`.

## Quick start

Use Node.js 22.19 or newer. Download the `.tgz` package from [GitHub Releases](https://github.com/fallicewyeah/Agent-Harness-Bisect/releases) and install it from the download directory:

```sh
npm install -g ./agent-harness-bisect-0.2.0.tgz
agent-harness-bisect --help
```

Alternatively, run from a source checkout:

```sh
npm ci
node bin/agent-harness-bisect.js --help
```

### Try it without installing a harness

From the checkout, run the [headless demo](examples/headless/adapter.json):

```sh
node bin/agent-harness-bisect.js run --harness-adapter ./examples/headless/adapter.json
```

The [demo runner](examples/headless/probe.mjs) reads two JSON plugins. Each works alone, but both register `review`. Expect `isolated` with `review.json` and `toolkit.json` listed together. This demonstrates the adapter protocol; it does not inspect your installed plugins.

### Diagnose your project

To use the shorter command from any project, install the checkout with `npm install -g .`. Otherwise, replace `agent-harness-bisect` in the examples with `node /path/to/checkout/bin/agent-harness-bisect.js`.

In a **trusted** project, [configure an adapter](#connect-a-harness) or use the [Pi integration](#pi-integration). Check the selected harness and plugin list before launching probes:

```sh
agent-harness-bisect list
agent-harness-bisect run
```

Use `--cwd /path/to/project` to select a different project. The CLI looks for an adapter in this order:

1. `--harness-adapter /path/to/adapter.json`
2. `AGENT_HARNESS_ADAPTER` environment variable
3. `.agent-harness.json` in the selected project
4. `.agent-harness/extension-bisect.json` in the selected project
5. `~/.agent-harness/extension-bisect.json`

If none is present, the CLI looks for an installed Pi runtime. `--pi-root /path/to/pi-coding-agent` bypasses adapter discovery. An adapter is executable configuration: review its command, runner, and plugin paths before starting a diagnostic. Temporary profiles are **not** a security sandbox.

## Commands

| CLI action | What it does |
| --- | --- |
| `list` | Show the selected harness, plugin IDs, and missing paths. |
| `run [ids...]` | Find a plugin or combination that reproduces a startup failure. |
| `profile [ids...]` | Compare median startup times for an empty baseline, individual plugins, and the full set. |
| `check [ids...]` | Test individual plugins and the full set. Pi also checks declared Pi and Node version ranges. |
| `replay <repro.json>` | Run a saved plugin set again and report changes in versions or entry files. |

```sh
agent-harness-bisect run --match "duplicate command" --repeats 2
agent-harness-bisect profile --repeats 3 --timeout-ms 30000
agent-harness-bisect check --harness-adapter ./adapter.json -e ./plugins/a -e ./plugins/b
agent-harness-bisect replay ./reports/example/repro.json
```

Use IDs from `list` to limit a diagnostic. For adapters, repeated `-e` paths **replace** the configured `plugins` for that invocation. The default deadline is 20 seconds per probe and the default budget is 120 probes. `--workspace project` requests the actual project directory instead of a fresh scratch workspace.

## Connect a harness

An adapter describes **one startup trial**. For example, save this as `.agent-harness.json` next to your project's `scripts/` and `plugins/` directories:

```json
{
  "schemaVersion": 1,
  "name": "my-agent-harness",
  "version": "1.0.0",
  "uiMode": "gui",
  "protocol": "jsonl",
  "profileMode": "isolated",
  "command": "node",
  "args": ["./scripts/harness-probe.mjs"],
  "plugins": ["./plugins/a", "./plugins/b"],
  "successCodes": [0]
}
```

Replace the example paths and supply `scripts/harness-probe.mjs` for your harness. The command runs from the adapter directory. The runner must load **only** the paths in `AGENT_HARNESS_PLUGINS_JSON`, including **no plugins** when it receives `[]`. Disable the harness's normal plugin auto-loading during trials. Wait for initialization, report errors, shut down the application, and exit.

`uiMode` describes the target, not the diagnostic interface. A TUI runner might use RPC or a pseudo-terminal, a GUI runner might watch IPC or logs, and a headless runner might call a startup check directly. Choosing `gui` alone does not automate a desktop application.

### Runner input

| Environment variable | Value |
| --- | --- |
| `AGENT_HARNESS_PROBE` | `1` during a diagnostic trial |
| `AGENT_HARNESS_PLUGINS_JSON` | Ordered JSON array of absolute plugin paths for this trial |
| `AGENT_HARNESS_PROJECT_CWD` | Project under diagnosis |
| `AGENT_HARNESS_WORKSPACE` | `scratch` (default) or `project` |
| `AGENT_HARNESS_WORKSPACE_DIR` | Working directory to use when launching the target harness |
| `AGENT_HARNESS_PROFILE_DIR` | Temporary profile for this trial |
| `AGENT_HARNESS_UI_MODE` | `tui`, `gui`, or `headless` (default) |

By default, `profileMode: "isolated"` redirects common HOME, XDG, and AppData paths into the temporary profile. Use `"inherit"` only if the harness needs your normal profile. In both modes the runner receives a reduced environment and runs with your OS permissions.

### Runner output

- **`exit-code`** (default): exit with a code in `successCodes` (default `[0]`) on success. On failure, use another code and write a consistent error message to stderr.
- **`jsonl`**: emit one newline-terminated JSON record per line on stdout. A successful trial requires exactly one `ready` event, no `issue` or `error` events, and a success exit code. `warning` does not fail the trial. `progress` and `log` are accepted. A success exit code without `ready` is inconclusive. Send unstructured logs to stderr.

Example events from a trial that starts but reports a plugin error:

```jsonl
{"type":"ready","startupMs":420}
{"type":"warning","message":"Optional integration unavailable"}
{"type":"issue","kind":"plugin-load","message":"Plugin failed to initialize","path":"/path/to/plugin"}
```

### Connect a frontend

The CLI's output format is independent of the runner protocol. A GUI, TUI, or CI client can request one result with `--json`, or stream updates with:

```sh
agent-harness-bisect run --jsonl
```

Read `progress` records followed by a final `result` containing `data`, or an `error` containing `message` if the command fails. Send SIGINT or SIGTERM to cancel an active diagnostic.

## Interpret the results

`run` first tests the empty baseline and repeats the full set. It then tries subsets and their complements, matching the selected error rather than any failure. An `isolated` result means the reduced set was verified: removing any one member clears that error in the reduced set. The report also tests removals against the original set when budget permits. These are trials, **not configuration changes**.

`baseline-failed` means the harness failed even with no plugins selected. `not-reproduced` means the tested environment started successfully. Missing resources, unstable observations, cancellation, and exhausted budgets have separate statuses.

`profile` subtracts the median empty baseline from each plugin's median. Adapters can provide `startupMs` in `ready`; otherwise the measurement includes the runner's total runtime. Pi measures time to RPC readiness. System load and filesystem caches can affect the numbers. Generic adapters have `unknown` compatibility metadata; use the actual `check` results to assess startup.

### Reports and replay

Each diagnostic writes `report.json` under `<agent-dir>/extension-bisect/reports/`. The base directory defaults to `~/.agent-harness` for adapters or the Pi profile for Pi. Use `--out DIR` to override the report directory. When a reproducing set is available, `repro.json` records the ordered paths and selected error.

Replay uses **local files** and the currently selected harness. Use the same adapter or Pi installation as the original run. Reports include local paths and error excerpts; review them before sharing. The CLI still reads reproduction and Pi recovery records created under the previous name.

## Pi integration

For [Pi](https://pi.dev/), install directly from GitHub:

```sh
pi install git:github.com/fallicewyeah/Agent-Harness-Bisect
```

From a checkout, use `pi install .` for a persistent installation or `pi -e .` for one session. In Pi, enter `/agent-harness-bisect` for the menu or `/agent-harness-bisect run` to start directly. These slash commands diagnose Pi itself; use the standalone CLI for adapters.

If normal startup fails, run the CLI outside Pi or launch only the diagnostic extension with `pi --offline -ne -e .`. The native probe uses a temporary model configuration, requests RPC `get_state`, and checks loading, registration, session initialization, resource discovery, and shutdown. It does not exercise terminal-only interactions or model-driven tool calls.

Use `--agent-dir` for a specific Pi profile, `--only -e ./plugin.ts` to test explicit sources only, and `--no-mcp` to omit Pi's built-in MCP extension. `--trust-project` and `--ignore-project` control **Pi resource discovery**, not adapter selection. Interactive Pi respects the session's project trust decision.

### Repairs (Pi only)

After a verified run, press **D** in the Pi result screen to select an extension to disable. The CLI previews repairs by default. Review the preview, then repeat the command with `--yes` to apply it:

```sh
agent-harness-bisect disable <id>
agent-harness-bisect rollback <id> 1.2.3
agent-harness-bisect undo /path/to/repair.json
```

Pi's resolver verifies that disabling one entry preserves the other resolved resources. Repairs lock settings, check for concurrent edits, and save a recovery record under `<agent-dir>/extension-bisect/repairs/`. Rollback pins an exact version of a Pi-managed npm package; restoring it requires the original version in the registry or cache. Restart Pi after applying or undoing a repair.

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

The tests cover plugin interactions, timing, CLI aliases, the headless demo, a simulated GUI adapter, and native Pi RPC and recovery. Set `PI_BISECT_PI_ROOT` to an installed Pi package directory to run Pi integration tests when automatic discovery cannot find it.

[MIT license](LICENSE) · [Changelog](CHANGELOG.md)
