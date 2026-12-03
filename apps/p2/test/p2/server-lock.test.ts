// Aliases name one server/migration lock; only the ready child's supervisor recovers it after a signal exit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clearStaleLock } from "@earendil-works/chord/workers/child";
import { migrateData } from "../../scripts/migrate-data.ts";
import { sendDevCommand } from "../../src/hosts/dev-channel.ts";
import { startServer } from "../../src/hosts/server.ts";
import { serverLockName, takeProcessLock } from "../../src/runtime/process-lock.ts";
import { localOwner, poll } from "./helpers.ts";

test("servers and migrations through directory aliases contend on the same lock", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "p2-lock-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "data");
	await mkdir(dir);
	const alias = join(root, "alias");
	await symlink(dir, alias);
	const server = await startServer({ dataDir: relative(process.cwd(), alias), fake: true, web: false, port: 0 });
	try {
		await assert.rejects(
			startServer({ dataDir: dir, port: 0, fake: true, web: false }).then((contender) => contender.close()),
			/Another p2 server uses/,
		);
		await assert.rejects(migrateData({ dataDir: alias, dryRun: true }), /stop it first/);
		const elsewhere = join(root, "elsewhere");
		await mkdir(elsewhere);
		await rm(alias);
		await symlink(elsewhere, alias);
		assert.equal(server.dataDir, await realpath(dir));
		await localOwner(server);
	} finally {
		await server.close();
	}
	assert.equal((await migrateData({ dataDir: alias, dryRun: true })).dataDir, alias);
});

test("migration refuses the old raw and absolute lock spellings before changing data", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "p2-upgrade-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "data");
	const alias = join(root, "alias");
	await mkdir(dir);
	await symlink(dir, alias);
	const raw = relative(process.cwd(), alias);
	for (const spelling of [raw, alias]) {
		const unlock = await takeProcessLock(`p2:server:${spelling}`, 1000);
		try {
			await assert.rejects(migrateData({ dataDir: raw, dryRun: false }), /stop it first/);
		} finally {
			await unlock();
		}
	}
	assert.deepEqual(await readdir(dir), []);
	assert.equal((await migrateData({ dataDir: raw, dryRun: false })).server, "absent");
});

test("the supervised backend refuses a pre-upgrade lock named by the original relative alias", async () => {
	const root = await mkdtemp(join(tmpdir(), "p2-upgrade-"));
	const dir = join(root, "data");
	const alias = join(root, "alias");
	await mkdir(dir);
	await symlink(dir, alias);
	const project = fileURLToPath(new URL("../../", import.meta.url));
	const raw = relative(project, alias);
	let unlock: (() => Promise<void>) | undefined = await takeProcessLock(`p2:server:${raw}`, 1000);
	const child = spawn(process.execPath, ["--import", "./src/source.ts", "scripts/dev.mjs"], {
		cwd: project,
		env: { ...process.env, P2_FAKE: "1", P2_RADIUS: "0", P2_DEV_RESUME: "[]", P2_DATA_DIR: raw, PORT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const closed = once(child, "close");
	let log = "";
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (chunk: Buffer) => {
			log += chunk.toString();
		});
	try {
		await poll(() => {
			if (child.exitCode !== null || child.signalCode !== null || log.includes("p2: http://")) assert.fail(log);
			return log.includes("Dev server exited");
		}, "legacy lock refusal");
		assert.ok(log.includes(`Another p2 server uses ${raw}`), log);
		assert.ok(!(await readdir(dir)).includes("sessions"), "no session data opened before exclusion");
		await unlock();
		unlock = undefined;
		const restarted = await sendDevCommand(alias, { action: "restart" });
		assert.ok(restarted.ok, `${restarted.message}\n${log}`);
	} finally {
		child.kill("SIGTERM");
		await closed;
		await unlock?.();
		await rm(root, { recursive: true, force: true });
	}
});

test("an absent migration directory stays absent", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "p2-absent-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dataDir = join(root, "missing");
	assert.equal((await migrateData({ dataDir, dryRun: true })).server, "absent");
	await assert.rejects(realpath(dataDir), { code: "ENOENT" });
});

async function supervisor(t: TestContext, readiness: "ready" | "starting") {
	const root = await mkdtemp(join(tmpdir(), "p2-lock-"));
	const dir = join(root, "data");
	await mkdir(dir);
	const alias = join(root, "alias");
	await symlink(dir, alias);
	const lock = serverLockName(await realpath(dir));
	const source = fileURLToPath(new URL("../../src/source.ts", import.meta.url));
	await mkdir(join(root, "src/hosts"), { recursive: true });
	await symlink(source, join(root, "src/source.ts"));
	await symlink(
		fileURLToPath(new URL("../fixtures/dev-lock-server.mjs", import.meta.url)),
		join(root, "src/hosts/server.ts"),
	);
	const child = spawn(
		process.execPath,
		["--import", source, fileURLToPath(new URL("../../scripts/dev.mjs", import.meta.url))],
		{
			cwd: root,
			env: { ...process.env, FIXTURE_READY: readiness === "ready" ? "1" : "0", P2_DATA_DIR: alias },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	const closed = once(child, "close");
	let log = "";
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (chunk: Buffer) => {
			log += chunk.toString();
		});
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		await closed;
		await clearStaleLock(lock, BACKGROUND_CONTEXT);
		await rm(root, { recursive: true, force: true });
	});
	await poll(() => {
		if (child.exitCode !== null || child.signalCode !== null) assert.fail(log);
		return log.includes("server locked:");
	}, "fixture server lock");
	const serverPid = Number(/server locked: (\d+)/.exec(log)![1]);
	return { dir, lock, child, closed, serverPid, log: () => log };
}

test("restart racing shutdown signals the ready child once, clears its lock, and starts no replacement", async (t) => {
	const f = await supervisor(t, "ready");
	f.child.kill("SIGUSR2");
	await poll(() => f.log().includes("server TERM"), "restart signalled the server");
	f.child.kill("SIGTERM");
	assert.equal((await sendDevCommand(f.dir, { action: "restart" })).ok, false);
	process.kill(f.serverPid, "SIGKILL");
	assert.deepEqual(await f.closed, [0, null], f.log());
	assert.equal(f.log().match(/server TERM/g)?.length, 1, f.log());
	assert.equal(f.log().match(/server locked:/g)?.length, 1, f.log());
	await (await takeProcessLock(f.lock, 1000))();
});

test(
	"a server killed before readiness leaves its socket for manual recovery",
	{ skip: ["linux", "android", "win32"].includes(process.platform) },
	async (t) => {
		const f = await supervisor(t, "starting");
		process.kill(f.serverPid, "SIGKILL");
		f.child.kill("SIGTERM");
		assert.deepEqual(await f.closed, [0, null], f.log());
		await assert.rejects(takeProcessLock(f.lock, 1000), /held by another process/);
		// Move the directory and leave an alias at its old spelling. A migration must now refuse the same stale
		// socket as a legacy spelling, even though its new canonical lock is free.
		const oldSpelling = await realpath(f.dir);
		await rename(oldSpelling, `${oldSpelling}-moved`);
		await symlink(`${oldSpelling}-moved`, oldSpelling);
		await assert.rejects(migrateData({ dataDir: oldSpelling, dryRun: false }), /stop it first/);
		assert.equal(await clearStaleLock(f.lock, BACKGROUND_CONTEXT), true);
	},
);
