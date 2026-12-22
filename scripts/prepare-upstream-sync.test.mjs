import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./prepare-upstream-sync", import.meta.url));
const pin = "nix/release-model-data.json";
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;

// Only remote identity and registry/GitHub responses are stand-ins. Fetch and merge use real local repositories.
function fixture(t, forkFile) {
	const root = mkdtempSync(join(tmpdir(), "pi sync "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = {
		HOME: root,
		PATH: `${root}:${process.env.PATH}`,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: devNull,
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.org",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.org",
	};
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
	const upstream = join(root, "upstream");
	const fork = join(root, "fork");
	const worktree = join(root, ".worktrees/brooksmcmillin/pi/sync-v2.0.0");
	const put = (cwd, name, text) => {
		mkdirSync(dirname(join(cwd, name)), { recursive: true });
		writeFileSync(join(cwd, name), text);
	};
	git(root, "init", "-q", "-b", "main", upstream);
	put(upstream, "shared", "original");
	put(upstream, "package-lock.json", '{"packages":{"node_modules/lib":{"version":"1.0.0"}}}');
	put(upstream, "package.json", '{"dependencies":{"direct":"2.1.0"}}');
	git(upstream, "add", "shared", "package-lock.json", "package.json");
	git(upstream, "commit", "-qm", "base");
	git(root, "clone", "-q", upstream, fork);
	git(fork, "remote", "rename", "origin", "upstream");
	git(fork, "remote", "add", "origin", fork);
	put(fork, pin, "original pin");
	put(fork, forkFile, "fork");
	git(fork, "add", pin, forkFile);
	git(fork, "commit", "-qm", "fork");
	put(fork, "untracked", "keep");
	if (forkFile === pin) {
		put(upstream, pin, "upstream");
		git(upstream, "add", pin);
	}
	put(upstream, "shared", "incoming");
	put(upstream, "package.json", '{"dependencies":{"direct":"3.0.0"}}');
	git(upstream, "add", "package.json");
	put(upstream, "package-lock.json", '{"packages":{"node_modules/lib":{"version":"2.0.0"}}}');
	put(upstream, "packages/ai/package.json", '{"name":"@earendil-works/pi-ai","version":"2.0.0"}');
	put(upstream, ".github/workflows/build.yml", "permissions:\n  contents: write\n");
	put(upstream, "AGENTS.md", "instructions");
	git(
		upstream,
		"add",
		"shared",
		"package-lock.json",
		"packages/ai/package.json",
		".github/workflows/build.yml",
		"AGENTS.md",
	);
	git(upstream, "commit", "-qm", "release");
	git(upstream, "tag", "-a", "v2.0.0", "-m", "release");
	const head = git(upstream, "rev-parse", "HEAD");
	const stub = (name, body) => writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	stub(
		"git",
		`case "$*" in
  'remote get-url upstream') echo https://github.com/earendil-works/pi.git ;;
  'remote get-url origin') echo https://github.com/brooksmcmillin/pi.git ;;
  *) exec "${execFileSync("which", ["git"], { encoding: "utf8" }).trim()}" "$@" ;;
esac`,
	);
	stub(
		"gh",
		`case "$*" in
  *releases/tags/v2.0.0) echo '{"tag_name":"v2.0.0","published_at":"2026-01-01","draft":false,"prerelease":false}' ;;
  *commits/refs/tags/v2.0.0) echo '{"sha":"${head}"}' ;;
  *) exit 1 ;;
esac`,
	);
	stub("npm", `echo '${integrity}'`);
	const prepare = () => spawnSync(process.execPath, [script, "v2.0.0"], { cwd: fork, env, encoding: "utf8" });
	return { prepare, git, fork, worktree, head, stub, env };
}

for (const file of ["shared", "fork-only"]) {
	test(`prepare a release with a ${file} edit`, { skip: process.platform === "win32" }, (t) => {
		const { prepare, git, fork, worktree, head } = fixture(t, file);
		const result = prepare();
		assert.equal(result.status, file === "shared" ? 1 : 0, result.stderr);
		assert.match(result.stdout, /node_modules\/lib 1\.0\.0 -> 2\.0\.0/);
		assert.match(result.stdout, /direct 2\.1\.0 -> 3\.0\.0/);
		assert.match(result.stdout, /contents: write/);
		assert.match(result.stdout, /AGENTS\.md/);
		assert.equal(git(worktree, "rev-parse", "HEAD"), git(fork, "rev-parse", "main"));
		assert.equal(git(worktree, "rev-parse", "MERGE_HEAD"), head);
		assert.equal(git(worktree, "diff", "--name-only", "--diff-filter=U"), file === "shared" ? file : "");
		if (file === "shared") {
			assert.match(result.stdout, /overlapping fork edits:\nshared/);
			assert.match(result.stdout, /Unresolved paths:\nshared/);
		}
		assert.equal(git(fork, "status", "--porcelain"), "?? untracked");
		assert.equal(git(worktree, "show", `:${pin}`), "original pin");
		assert.deepEqual(JSON.parse(readFileSync(join(worktree, pin))), { version: "2.0.0", integrity });
		assert.match(prepare().stderr, /Refusing to reuse/);
	});
}

test("does not overwrite a conflicting pin", { skip: process.platform === "win32" }, (t) => {
	const { prepare, git, worktree } = fixture(t, pin);
	const result = prepare();
	assert.equal(result.status, 1);
	assert.match(result.stderr, /update nix\/release-model-data.json manually/);
	assert.equal(git(worktree, "show", `:2:${pin}`), "fork");
	assert.equal(git(worktree, "show", `:3:${pin}`), "upstream");
	assert.match(readFileSync(join(worktree, pin), "utf8"), /<<<<<<< HEAD/);
});

test(
	"rejects a redirected index or mismatched tag before creating the worktree",
	{ skip: process.platform === "win32" },
	(t) => {
		const { prepare, worktree, stub, env } = fixture(t, "shared");
		env.GIT_INDEX_FILE = "other-index";
		assert.match(prepare().stderr, /Unset GIT_INDEX_FILE/);
		delete env.GIT_INDEX_FILE;
		stub("gh", `echo '{"tag_name":"v2.0.0","published_at":"2026-01-01","sha":"other"}'`);
		assert.match(prepare().stderr, /Upstream commit mismatch/);
		assert.equal(existsSync(worktree), false);
	},
);

test("rejects bad registry data before creating a branch", { skip: process.platform === "win32" }, (t) => {
	const { prepare, git, fork, worktree, stub } = fixture(t, "shared");
	stub("npm", "echo invalid");
	assert.match(prepare().stderr, /Invalid npm integrity/);
	assert.equal(existsSync(worktree), false);
	assert.equal(git(fork, "branch", "--list", "sync/*"), "");
});
