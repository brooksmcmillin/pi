import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { hasTrustRequiringProjectResources, isProjectManagedExtensionSource } from "../src/core/trust-manager.ts";

let cwd: string;

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "pi-managed-git-trust-"));
	return () => rmSync(cwd, { recursive: true, force: true });
});

it("requires a project trust decision for a managed Git store alone", () => {
	expect(hasTrustRequiringProjectResources(cwd)).toBe(false);
	mkdirSync(join(cwd, ".pi", "git"), { recursive: true });
	expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
});

it("checks trimmed declarations and exact discovered names without folding Unicode spaces", () => {
	const managed = join(cwd, ".pi", "git");
	mkdirSync(managed, { recursive: true });
	const linkType = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(managed, join(cwd, "my extension"), linkType);
	symlinkSync(managed, join(cwd, "\u3000discovered"), linkType);
	mkdirSync(join(cwd, "my\u3000extension"));

	expect(isProjectManagedExtensionSource(cwd, "\u3000my extension/index.ts")).toBe(true);
	expect(isProjectManagedExtensionSource(cwd, "\u3000discovered/index.ts")).toBe(true);
	expect(isProjectManagedExtensionSource(cwd, "my\u3000extension/index.ts")).toBe(false);
});
