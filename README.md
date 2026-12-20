# pi-extension-bisect

Find the extension or combination of extensions that breaks [Pi](https://pi.dev/). Diagnose startup failures by repeatedly launching the installed Pi version with smaller extension sets. Measure startup overhead, inspect compatibility metadata, replay a failure, and apply reversible configuration changes.

## Quick start

Requirements: Node.js 22.19+ and a Node-based Pi installation. Tested with Pi 1.10.0 on Windows. The standalone CLI detects managed Pi installations and common npm installation layouts. Use `--pi-root` for a specific installed Pi package directory.

Install directly from GitHub.

```sh
pi install git:github.com/fallicew/pi-extension-bisect
```

From a source checkout:

```sh
npm ci
pi -e .
```

Enter `/extension-bisect` in Pi to open the diagnostic menu. Choose **Run automatic conflict bisect** to test the configured extension entries. Each trial starts a fresh child process, with an independent temporary profile and a working directory created for the diagnostic.

Install the checkout as a Pi package with `pi install .`. The package manifest includes the `pi-package` keyword for the Pi package gallery.

### When Pi fails to start

The standalone CLI works independently of the extension runtime:

```sh
node bin/pi-extension-bisect.js list
node bin/pi-extension-bisect.js run
```

Use `--cwd` to select the affected project and `--agent-dir` to select its Pi profile. `--trust-project` includes project resources for that invocation when you trust the project. With an interactive Pi session, the diagnostic respects the session's project-trust decision.

You can also launch the extension by itself:

```sh
pi --offline -ne -e .
```

The menu then inspects the configured extensions for the selected profile. Pi's `--approve` flag includes trusted project resources in a recovery launch.

## Commands

| Pi command | Function |
| --- | --- |
| `/extension-bisect` | Open the menu |
| `/extension-bisect list` | List extension IDs, state, scope, package version, and compatibility status |
| `/extension-bisect run [ids...]` | Isolate the selected startup failure |
| `/extension-bisect profile [ids...]` | Measure the median standalone startup overhead of each entry and the full set |
| `/extension-bisect check [ids...]` | Check declared Pi/Node version ranges and perform startup probes |
| `/extension-bisect replay <repro.json>` | Rerun a saved reproduction and report detected version or entry-point drift |
| `/extension-bisect disable [id]` | Preview and confirm a configuration change |
| `/extension-bisect rollback [id version]` | Install and pin an exact npm package version |
| `/extension-bisect undo [repair.json]` | Restore an earlier extension configuration or package version |

The standalone binary accepts the same action names, without the leading slash. For a local checkout, replace `pi-extension-bisect` with `node bin/pi-extension-bisect.js`. Run `pi-extension-bisect --help` for every option. The `--json` flag provides structured CLI output.

```sh
pi-extension-bisect run --match "conflicts with" --repeats 2
pi-extension-bisect profile --repeats 3 --timeout-ms 30000
pi-extension-bisect run --only -e /path/to/a.ts -e /path/to/b.ts
```

Use the IDs from `list` to select a subset. `--only` restricts the inventory to the explicitly supplied sources. `--no-mcp` omits Pi's built-in MCP extension. The default per-process deadline is 20 seconds and the default probe budget is 120 runs. `--workspace project` runs the selected extension code with the project's actual working directory.

## Diagnosis and results

The bisect starts with an empty baseline and repeats the full-set probe. Delta debugging tests subsets and their complements against the chosen error signature, with fresh confirmation runs and removal checks. The result is a 1-minimal reproducing set for the observed error. Individual failing extensions and interactions between multiple entries are both supported. The report also records full-set probes with individual culprits removed, when the run budget permits.

```text
Pi 1.10.0 · bisect · isolated
Verified culprit entries
  e-…  fixture-a / extensions/index.ts
  e-…  fixture-b / extensions/index.ts
Disable preview: fixture-a / extensions/index.ts → passed
```

A baseline failure, incomplete resource discovery, inconsistent observations, cancellation, or exhausted run budget has its own result status. A clean run indicates that the selected failure could not be reproduced in the diagnostic environment.

Profile results measure the elapsed time from process launch to RPC readiness. Individual startup overhead is estimated by subtracting the median empty baseline from the median single-entry startup time. Filesystem caches, machine load, shared initialization, and concurrent work can influence these measurements.

The compatibility check combines the installed Pi and Node versions, declared peer and engine ranges, and actual startup results. Packages without declared Pi constraints receive an `unknown` metadata status.

### Reports and replay

Reports are saved under `<agent-dir>/extension-bisect/reports/` by default. Use `--out` to choose a different directory. The JSON report contains selected entry points, versions, observed errors, per-probe outcomes, timings, and the diagnostic scope. A reproducing set also produces `repro.json`, which stores the ordered local extension paths and the target error.

```sh
pi-extension-bisect replay /path/to/repro.json
```

Replays use the installed extension files on your machine. Entry-point hashes and Pi/Node versions help identify changes since diagnosis. Review reports before sharing them because they contain local paths and diagnostic error excerpts.

## Disable, rollback, and recovery

After a verified bisect, press **D** in the result screen to select an extension to disable. Pi's resource resolver checks that the proposed filter removes the chosen entry and preserves the other resolved resources. The change is applied after confirmation.

The standalone CLI previews changes by default and applies them with `--yes`:

```sh
pi-extension-bisect disable <id> --yes
pi-extension-bisect rollback <id> 1.2.3 --yes
pi-extension-bisect undo /path/to/repair.json --yes
```

Repairs save a local recovery record under `<agent-dir>/extension-bisect/repairs/`, lock the affected settings, check for concurrent edits, and preserve unrelated settings fields. Undo restores the recorded field. Rollback supports configured packages in Pi's managed npm storage. It uses Pi's package manager and pins the requested version. Reinstallation requires that the version is available from the configured npm registry or cache. The recovery record stores both top-level versions and the affected settings field.

Restart Pi to load the repaired configuration. When recovering from a startup error, start a normal Pi process after applying the repair.

## Diagnostic scope

This release exercises extension loading, registration conflicts reported by Pi, RPC session initialization, resource-discovery hooks, and process shutdown. It runs an offline Pi process with a temporary model configuration and sends a `get_state` request. Terminal-only UI behavior and model-driven tool interactions are outside the probe's coverage. Plugins that depend on custom profiles, credentials, MCP configuration, or project state can behave differently in these trials.

Child processes run with your operating-system permissions. Diagnose extension code and replay files you trust. Temporary profiles, a reduced environment, deadlines, output limits, and process termination keep diagnostic trials separate from the active Pi process. The standalone discovery worker uses Pi's resource resolver and may invoke the configured package manager to locate installed packages.

## Development

```sh
npm ci
npm test
npm pack
```

The test suite covers single and multi-entry interactions, failure-signature matching, run limits, timing, discovery and filtering, actual Pi RPC startup, reproduction, configuration recovery, and npm version changes through a deterministic test package manager. Set `PI_BISECT_PI_ROOT` to the installed Pi package directory if the integration tests cannot locate Pi.

MIT licensed.
