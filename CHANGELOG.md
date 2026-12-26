# Changelog

## Unreleased

- Rename the npm package and CLI to `agent-harness-bisect` and the Pi command to `/agent-harness-bisect`. Keep `pi-extension-bisect` and `/extension-bisect` as aliases.
- Write `agent-harness-bisect-repro` and `agent-harness-bisect-repair` records while continuing to read records from the previous release.
- Ship English and Simplified Chinese guides with a runnable headless example that demonstrates a two-plugin conflict without requiring Pi.
- Add a startup-probe adapter for bisect, profile, check, and replay, with automatic adapter discovery from environment, project, or user configuration.
- Add a stable JSONL probe-event contract for GUI/TUI harness wrappers, including readiness, structured issue/warning reporting, workspace/profile locations, and optional profile isolation.
- Add a JSONL CLI progress/result stream so desktop and terminal frontends can render the same diagnostics and cancel through standard process signals.
- Keep native extension discovery and reversible configuration repairs specific to Pi.

## [0.1.0]

- Add isolated Pi startup probes and delta debugging for extension failures and interactions.
- Add median startup profiling, Pi and Node compatibility checks, and replayable JSON reports.
- Add interactive and standalone CLI commands, including confirmed extension disabling, npm version rollback, and recovery records.
- Add unit tests and integration tests against the installed Pi runtime.
