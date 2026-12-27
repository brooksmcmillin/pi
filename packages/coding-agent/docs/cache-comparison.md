# Inspect prompt-cache misses

Use `/session` to find the current session file. To print only the comparisons:

```sh
jq -Rc 'fromjson? | select(.type == "custom" and .customType == "pi.cache-miss") | .data' "$session_file"
```

Pi compares successive successful foreground requests in one live session. It records a local [custom entry](session-format.md) when the smaller prompt minus current cache reads exceeds 1,024 tokens, once the session has reported cache activity. Cache warming and summaries are not baselines. Missing or zero prompt totals break the comparison; providers reporting only zeros for cache activity cannot be distinguished from unsupported caching. Restarting, switching sessions or changing providers starts fresh. A `cacheReadStatus` of `zero-or-unreported` means the adapter may have normalized an absent read count to zero: treat `missed` as an estimate, not proof of a total loss. Entries are not model messages.

- `previous` and `current` give prompt tokens, `cacheRead`, `uncached` (input plus cache writes), and whether Pi forced the leading prompt. `missed` excludes ordinary prompt growth.
- `prefix` compares the payload after request hooks: leading instructions, top-level tools, then zero-based items in `input`, `messages` or `contents`. An unchanged prefix may have appended items; the first one's index and kind are shown. A changed prefix identifies the first differing field or item, with `end` for truncation. Missing or unsupported projections are `unknown`.
- `tools` counts additions, removals and changed definitions in Pi's active tool set before provider serialization, or is null if unavailable. `newReasoningMismatches` counts distinct reasoning IDs newly reported removed for `prefix_mismatch` since observation began, not repeated reports. Zero means none observed; null means a report lacked an ID.

This compares JSON representations, not provider cache keys. Key ordering, provider-specific fields outside the projection, and transport changes can affect interpretation. A difference does not establish a cause. Only counts and fixed labels are recorded; fingerprints stay in memory.

For an offline measurement in a prepared fork checkout, run from `packages/coding-agent`:

```sh
node ../../node_modules/vitest/dist/cli.js --run --silent=false --reporter=verbose test/cache-comparison.test.ts
```

The test checks a cached continuation, a large miss, and recovery, then times 50 synthetic comparisons separately from model and disk I/O.
