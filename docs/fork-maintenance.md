# Syncing the Pi fork

Configure a clone once. Check `git remote -v` first: `origin` must be `brooksmcmillin/pi`. If `upstream` already exists, verify its URL instead of replacing it.

```sh
git remote add upstream https://github.com/earendil-works/pi.git
git config --local remote.pushDefault origin
git config --local rerere.autoupdate false
git config --local rerere.enabled true
git config --local merge.conflictStyle zdiff3
```

These settings apply to all worktrees of this clone. Git records resolutions and may reuse them in the working tree, but leaves them unstaged. Review `git rerere diff` and `git diff` before staging individual paths.

## Prepare a release

From the fork checkout with Node 22, npm and authenticated `gh` on `PATH`, choose a published stable tag. For example:

```sh
tag=v1.12.0
scripts/prepare-upstream-sync "$tag"
```

The helper checks the remotes and GitHub release, fetches the tag and fork `main`, verifies the upstream commit and requires the target to be the newest local release tag (used by the changelog check). It creates `sync/upstream-$tag` in `~/.worktrees/brooksmcmillin/pi/sync-$tag` and attempts a non-fast-forward merge without committing. It won't reuse a branch or directory. It never pushes or changes Git settings.

A conflict returns nonzero. If a worktree was created, continue there rather than rerunning the helper. Inspect `git status`, the reported conflicts and `git diff --cached`. The report compares both sides with their merge base. It flags overlapping paths, workflow permission and credential lines, instructions, pin files, direct numeric npm major changes and matching npm lockfile paths. This is a review aid, not clearance: inspect full workflow and dependency diffs, including added, moved and non-npm dependencies. Check fork behavior against the table below even when the merge is clean.

Keep fork notes in [FORK_CHANGELOG.md](../FORK_CHANGELOG.md), not package changelogs. Prefer sibling test files for independent fork regressions; keep fixes to existing upstream assertions and fixtures with their consumers.

## Validate before opening the PR

Review and stage the helper's unstaged `nix/release-model-data.json` update. If the pin or manifest needs manual resolution, use the imported `packages/ai/package.json` version and its published `dist.integrity` (`npm view --registry=https://registry.npmjs.org @earendil-works/pi-ai@<exact-version> dist.integrity`). CI, local sync validation and Nix verify that tarball and its provider-data manifest. Do not substitute a pi.dev revision or commit generated data.

From the integration root, install the locked workspace dependencies with `npm ci --include-workspace-root --ignore-scripts`. Use Node 22 on `PATH` for the package suite, a Node 26 executable for p2, a working Rust toolchain and a local Chromium executable (or `chromium-docker` on `PATH`). Then run:

```sh
P2_NODE=/path/to/node26/bin/node CHROMIUM_BIN=/path/to/chrome scripts/check-upstream-sync
```

The command hydrates the pinned catalog, builds offline and builds the daemon, checks changelogs and both workspaces, then exercises p2 restart/locking, agent ownership, Git package selection and Chord stylesheets before running `./test.sh`. The browser must actually be available. Pin hydration can need network; root `npm run check` may format files, so review the diff afterward. The Git package suite also checks selected resources under a symlinked storage directory, independent of the host’s `TMPDIR` spelling. The full isolated suite covers packages, not all p2 features or other platforms.

Commit the integration preserving the tag as a parent. Open the PR against **fork** `main` and use a merge commit, not a squash. Check `git merge-base --is-ancestor "$tag" HEAD` after delivery.

## What the fork maintains

Generate the path inventory when needed; do not refresh a checked-in list. After committing, compare the tag **directly** with the fork tip (not the previous fork release). Before committing, omit `HEAD` to include resolutions in tracked files; check `git status` separately for new files.

```sh
git diff --no-renames --name-status "$tag" HEAD
```

| Keep this behavior | Owner | Regression or check |
| --- | --- | --- |
| Upstream signing, publishing and branch writes stay off in the fork; non-tag CI uses the release catalog. | `.github/workflows/`, `scripts/hydrate-release-model-data.mjs` | Inspect job guards and permissions; hydrate the release data and run the provider model tests. |
| A separate launcher shares Pi settings without replacing managed Pi. | `packages/coding-agent/package.json` and `src/config.ts` within that package | `fork-branding.test.ts`; smoke-test the installed CLI when packaging changes. |
| Human input, pending searches and background work retain the correct session owner and status. | `packages/coding-agent/src/core/` and `src/modes/interactive/`, `packages/agent/` | `agent-session-owner-admission.test.ts`, `managed-search-process-live.test.ts`, `program-status-reporter.test.ts` |
| Updating a Git package selects a prepared checkout without moving a running session; resource discovery and trust follow that selection. | `packages/coding-agent/src/core/{package-manager,resource-loader}.ts` | `git-update.test.ts`, `git-update-fork.test.ts`, `trust-manager-git.test.ts`, `project-trust-saved-decision.test.ts` |
| Prompt documentation selection, model fixtures and pipe-drain behavior survive upstream churn. | `packages/coding-agent/`, `packages/ai/test/`, `packages/env/daemon/` | `system-prompt.test.ts`, `system-prompt-updates-fork.test.ts`, `fireworks-model-generation.test.ts`, `process.test.ts` and native daemon tests |
| Restart waits at most 20 seconds for teardown without abandoning cleanup or starting a replacement early. Startup and reload have no such deadline. | `apps/p2/src/hosts/dev-workers.ts`, called by `apps/p2/scripts/dev.mjs` | `apps/p2/test/p2/{dev,server-lock}.test.ts` |
| Logout revokes the right local owner; Discord, terminal and upload cleanup and voice activation preserve session boundaries. | `apps/p2/src/runtime/`, `apps/p2/plugins/` | p2 `devices`, `discord-confinement`, `terminal-service`, `session-files` and `voice-ui` tests; run affected files beyond the sync command. |
| Chord watcher marks and stylesheet swaps are tested independently of stray events and unrelated links. | `packages/chord/test/node/{plugins,web}/` | `watcher.test.ts`, `styles.test.ts` with Chromium. Prefer upstreaming these portable fixture fixes over carrying them indefinitely. |

The [v1.8.0 maintenance map and historical validation limits](https://github.com/brooksmcmillin/pi/blob/15970671c6355b73ebbd3b6badcea59c7cfe9151/docs/fork-maintenance.md) remain available in history. Neither that snapshot nor this map certifies a later sync or expands support for imported applications.
