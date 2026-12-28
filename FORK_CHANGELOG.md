# Fork changelog

## [Unreleased]

### Added

- **Maintenance:** Added `scripts/prepare-upstream-sync` to prepare a release merge for review in a separate worktree.
- **coding-agent:** Added a `pi-fork` launcher and persistent fork identity in the terminal title and default footer, without changing configuration or session storage paths.
- **coding-agent:** Added default-disabled `session.guardedOwner` / `ctx.guardedOwner` capabilities for host-attested cooperative submission, with session/generation binding, prompt-scoped cancellation and independent settlement acknowledgements.
- **coding-agent:** Record [local cache-miss comparisons](packages/coding-agent/docs/cache-comparison.md) without storing request content.

### Changed

- **coding-agent:** Harness documentation guidance now permits targeted API/topic and example reads, retains relevant safety and cross-reference requirements, and reuses unchanged documentation coverage instead of requiring full manuals by default. See the [local selection comparison](packages/coding-agent/docs/doc-loading-benchmark.md).

### Fixed

- **ai:** Fixed Fireworks tests referencing a removed catalog model, preserving budget-thinking, unsigned-thinking replay, and mid-conversation system-message capability coverage.
- **coding-agent:** Fixed Git package resources loading from an older checkout when the selected checkout is under a symlinked directory, such as `/var` on macOS.
- **coding-agent:** Kept tool changes in place when extensions override the system prompt, preserving the cached prefix on providers that support incremental tool declarations.
- **env:** Preserve all `process` output when pipe-reader delivery is delayed after the child exits; readers now drain buffered bytes before applying the idle-pipe cutoff.
- **coding-agent:** Interrupt runaway repeated tool arguments before execution and retry the response once when session retries are enabled.
- **coding-agent:** Listeners can cancel every automatic retry, including rate-limit and network retries, from `auto_retry_start` onward; disposing a session during a retry no longer lets the run continue.

### Removed

- **p2:** Removed `apps/p2`, its Mac app and the fork's p2 patches with upstream v1.12.0, along with Chord's app kit and `createWorkers` (including the fork's `WorkerFork` launcher option). Pi Roam replaces p2; there is no data migration.
