import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { allowNetwork } from "./test-network-env.ts";

export const gitSource = "git:github.com/test/extension";

export function createGitUpdateFixture() {
	allowNetwork();
	const tempDir = mkdtempSync(join(tmpdir(), "git-update-test-"));
	const remoteDir = join(tempDir, "remote");
	const agentDir = join(tempDir, "agent");
	const installedDir = join(agentDir, "git", "github.com", "test", "extension");
	mkdirSync(agentDir);
	const settingsManager = SettingsManager.inMemory();
	const packageManager = new DefaultPackageManager({ cwd: tempDir, agentDir, settingsManager });

	/** Sets up a "remote" repository and clones it to the installed directory. */
	function setupRemoteAndInstall(checkout = installedDir): void {
		// Create "remote" repository
		mkdirSync(remoteDir, { recursive: true });
		initGitRepo(remoteDir);
		createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");

		// Clone to installed directory (simulating what install() does)
		mkdirSync(dirname(checkout), { recursive: true });
		git(["clone", remoteDir, checkout], tempDir);
		git(["config", "--local", "user.email", "test@test.com"], checkout);
		git(["config", "--local", "user.name", "Test"], checkout);

		// Add to global packages so update() processes this source
		settingsManager.setPackages([gitSource]);
	}

	return { tempDir, remoteDir, agentDir, installedDir, settingsManager, packageManager, setupRemoteAndInstall };
}

// Helper to run git commands in a directory
export function git(args: string[], cwd: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf-8",
	});
	if (result.status !== 0) {
		throw new Error(`Command failed: git ${args.join(" ")}\n${result.stderr}`);
	}
	return result.stdout.trim();
}

export function initGitRepo(repoDir: string): void {
	git(["init", "--initial-branch=main"], repoDir);
	git(["config", "--local", "user.email", "test@test.com"], repoDir);
	git(["config", "--local", "user.name", "Test"], repoDir);
}

// Helper to create a commit with a file
export function createCommit(repoDir: string, filename: string, content: string, message: string): string {
	writeFileSync(join(repoDir, filename), content);
	git(["add", filename], repoDir);
	git(["commit", "-m", message], repoDir);
	return git(["rev-parse", "HEAD"], repoDir);
}

// Helper to get current commit hash
export function getCurrentCommit(repoDir: string): string {
	return git(["rev-parse", "HEAD"], repoDir);
}

// Helper to get file content
export function getFileContent(repoDir: string, filename: string): string {
	return readFileSync(join(repoDir, filename), "utf-8");
}

type GitSourceForTest = {
	type: "git";
	repo: string;
	host: string;
	path: string;
	pinned: boolean;
	ref?: string;
};

interface PackageManagerPathInternals {
	parseSource(source: string): GitSourceForTest;
	getGitInstallPath(source: GitSourceForTest, scope: "user" | "temporary"): string;
}

export function selectedGitPath(
	packageManager: DefaultPackageManager,
	source: string,
	scope: "user" | "temporary",
): string {
	const manager = packageManager as unknown as PackageManagerPathInternals;
	return manager.getGitInstallPath(manager.parseSource(source), scope);
}
