// The test process is the surviving supervisor; a real backend and workers communicate only over their fork channels.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DevWorkerOwner } from "../../src/hosts/dev-workers.ts";
import { poll } from "./helpers.ts";

test(
	"a backend's ports preserve early frames and output, fence pending launches, and reap even unreported children",
	{ timeout: 15000 },
	async (t) => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "p2-worker-")));
		// The descendant keeps its socket (and the worker's pipes) open for life. EOF proves it ended even under
		// container pid 1s which do not reap orphans, where kill(pid, 0) can still see its zombie.
		const descendants = new Map<string, Promise<unknown>>();
		const listener = createServer((socket) => {
			socket.once("data", (name: Buffer) => descendants.set(name.toString(), once(socket, "close")));
		});
		listener.listen(0, "127.0.0.1");
		await once(listener, "listening");
		const address = listener.address();
		assert(address && typeof address !== "string");
		t.after(() => listener.close());
		const backend = fork(new URL("../fixtures/dev-worker-probe.mjs", import.meta.url), [], {
			execArgv: [],
			serialization: "advanced",
			stdio: ["ignore", "inherit", "inherit", "ipc"],
		});
		const closed = once(backend, "close");
		const owner = new DevWorkerOwner(backend);
		t.after(async () => {
			backend.kill("SIGKILL");
			await closed;
			await owner.stop();
			await rm(cwd, { recursive: true, force: true });
		});
		const results: { name: string; kind: string; value: unknown }[] = [];
		backend.on("message", (message) => {
			if (typeof message === "object" && "type" in message && message.type === "probe-result")
				results.push(message as unknown as (typeof results)[number]);
		});
		const values = (name: string, kind: string) =>
			results.filter((event) => event.name === name && event.kind === kind).map((event) => event.value);
		const launch = (name: string, directory = cwd, killPending = false) =>
			backend.send({ type: "probe-launch", name, cwd: directory, killPending, descendantPort: address.port });
		launch("first");
		launch("second");
		for (const name of ["first", "second"]) {
			await poll(
				() =>
					values(name, "message").length === 3 &&
					values(name, "stderr").length > 0 &&
					values(name, "stdout").length > 0,
			);
			assert.deepEqual(values(name, "message"), [
				new Uint8Array([1, 2]),
				{ parent: process.pid, cwd, flags: ["--no-warnings"], name },
				new Map([["echo", name]]),
			]);
			assert.deepEqual(values(name, "stdout"), ["probe stdout\n"]);
			assert.deepEqual(values(name, "stderr"), ["probe stderr\n"]);
		}
		backend.send({ type: "probe-burst", name: "first" });
		await poll(() => values("first", "message").length === 131);
		assert.deepEqual(
			values("first", "message").slice(3),
			Array.from({ length: 128 }, (_, i) => i),
		);
		await poll(() => descendants.has("first") && descendants.has("second"));
		backend.send({ type: "probe-disconnect", name: "first" });
		await poll(() => values("first", "disconnect").length === 1);
		assert.deepEqual(values("first", "exit"), []);
		backend.send({ type: "probe-kill", name: "first" });
		await poll(() => values("first", "exit").length === 1);
		assert.deepEqual(values("first", "exit"), [{ code: null, signal: "SIGKILL" }]);
		await descendants.get("first");
		launch("spontaneous");
		await poll(() => descendants.has("spontaneous"));
		backend.send({ type: "probe-exit", name: "spontaneous" });
		await poll(() => values("spontaneous", "exit").length === 1);
		assert.deepEqual(values("spontaneous", "exit"), [{ code: 0, signal: null }]);
		await descendants.get("spontaneous");
		launch("pending", cwd, true);
		launch("failed", join(cwd, "missing"));
		await poll(() => values("pending", "exit").length === 1 && values("failed", "exit").length === 1);
		assert.deepEqual(values("pending", "exit"), [{ code: null, signal: "SIGKILL" }]);
		assert.deepEqual(values("failed", "spawned"), []);
		assert.deepEqual(values("failed", "exit"), [{ code: null, signal: null }]);
		// The command is already in transit. Its fork request must not escape this generation's fence.
		launch("fenced");
		owner.fence();
		await poll(() => values("fenced", "exit").length === 1);
		assert.deepEqual(values("fenced", "spawned"), []);
		assert.match(String(values("fenced", "stderr")[0]), /generation is closing/);
		const pid = Number(values("second", "spawned")[0]);
		process.kill(pid, "SIGSTOP");
		backend.kill("SIGKILL");
		await closed;
		// Unexpected backend death triggers cleanup without an explicit restart or a running-session announcement.
		await poll(() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch (error) {
				assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
				return true;
			}
		});
		await owner.stop();
		await descendants.get("second");
	},
);

test("loss of the supervisor also wakes the in-group guard", { timeout: 10000 }, async (t) => {
	const gone = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	const listener = createServer((socket) => {
		socket.once("data", () => ready.resolve());
		socket.once("close", () => gone.resolve());
		t.after(() => socket.destroy());
	});
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	const address = listener.address();
	assert(address && typeof address !== "string");
	t.after(() => listener.close());
	const owner = fork(new URL("../fixtures/dev-worker-probe.mjs", import.meta.url), ["owner", String(address.port)], {
		execArgv: [],
	});
	const closed = once(owner, "close");
	t.after(() => owner.kill("SIGKILL"));
	await ready.promise;
	owner.kill("SIGKILL");
	await closed;
	await gone.promise;
});
