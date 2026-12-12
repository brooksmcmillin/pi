import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import pin from "../nix/release-model-data.json" with { type: "json" };
import piAi from "../packages/ai/package.json" with { type: "json" };
import { readModelDataStructure, validateModelDataDirectory } from "../packages/ai/scripts/model-data.ts";

if (process.argv.length > 3) throw new Error("Usage: node scripts/hydrate-release-model-data.mjs [pi-ai.tgz]");
if (pin.version !== piAi.version) throw new Error(`Update the release model data pin for pi-ai@${piAi.version}`);

let bytes;
if (process.argv[2]) {
	bytes = readFileSync(process.argv[2]);
} else {
	const url = `https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${piAi.version}.tgz`;
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	bytes = Buffer.from(await response.arrayBuffer());
}
if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== pin.integrity) {
	throw new Error(`Integrity mismatch for pi-ai@${pin.version}`);
}

const packageRoot = join(import.meta.dirname, "../packages/ai");
const providers = join(packageRoot, "src/providers");
const stage = mkdtempSync(join(providers, ".model-hydration-"));
try {
	execFileSync("tar", ["-xzf", "-", "--strip-components=3", "-C", stage, "package/dist/providers/data"], { input: bytes });
	const data = join(stage, "data");
	validateModelDataDirectory(readModelDataStructure(packageRoot, data), data);
	rmSync(join(providers, "data"), { recursive: true, force: true });
	renameSync(data, join(providers, "data"));
	console.log(`Hydrated model data from pi-ai@${pin.version}`);
} finally {
	rmSync(stage, { recursive: true, force: true });
}
