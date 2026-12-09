import { fork } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { serveDevChannel } from "../src/hosts/dev-channel.ts";
import { DevWorkerOwner } from "../src/hosts/dev-workers.ts";
import { capturePublishedLogs } from "../src/runtime/logs.ts";

// Source saves never restart this process or its child. The private channel/SIGUSR2 request explicit restarts.
const root = process.cwd();
const requestedDir = process.env.P2_DATA_DIR ?? join(homedir(), ".pi", "p2");
mkdirSync(requestedDir, { recursive: true, mode: 0o700 });
const dataDir = realpathSync(requestedDir);
capturePublishedLogs("dev", dataDir);
const resume = JSON.parse(process.env.P2_DEV_RESUME ?? "[]");
if (!Array.isArray(resume) || !resume.every((id) => typeof id === "string")) throw new Error("Invalid dev resume list");
const running = new Set(resume);
let workers;
const workerGenerations = new Map();
const pending = new Map();
let next = 0;
let child;
let ready;
// One reload at a time, none during a restart. A restart is always taken: it replaces a server that never answers.
let reloading = false;
let restarting = 0;
// The newest restart's number: an older one whose stop ended after a newer one began starts nothing.
let restarts = 0;
let closing = false;
let stopping;

function start() {
	stopping = undefined;
	const current = fork(resolve(root, "src/hosts/server.ts"), [], {
		cwd: root,
		serialization: "advanced",
		stdio: ["inherit", "inherit", "inherit", "ipc"],
		execArgv: ["--import", resolve(root, "src/source.ts")],
		env: {
			...process.env,
			P2_DATA_DIR: dataDir,
			P2_DEV_REQUESTED_DATA_DIR: requestedDir,
			P2_DEV: "1",
			P2_DEV_SUPERVISOR_PID: String(process.pid),
			P2_DEV_RESUME: JSON.stringify([...running]),
		},
	});
	child = current;
	workers = new DevWorkerOwner(current);
	// Settles with the server's `dev-ready` or its exit, however late: a command waits for it without a deadline (a slow
	// start on a loaded machine or a phone is no failure; ERNDL-1412), and a restart ends a server that never says it.
	ready = new Promise((resolve, reject) => {
		current.on("message", (message) => {
			if (child !== current || !message || typeof message !== "object") return;
			if (message.type === "dev-ready") resolve();
			if (message.type === "dev-result") {
				const request = pending.get(message.id);
				pending.delete(message.id);
				request?.resolve(message.result);
			}
			if (
				!stopping &&
				!closing &&
				message.type === "dev-worker" &&
				typeof message.sessionId === "string" &&
				Number.isSafeInteger(message.generation) &&
				message.generation >= 0
			) {
				const previous = workerGenerations.get(message.sessionId);
				if (previous === undefined || message.generation >= previous) {
					workerGenerations.set(message.sessionId, message.generation);
					if (message.running === true) {
						running.add(message.sessionId);
					} else if (message.running === false) {
						running.delete(message.sessionId);
					}
				}
			}
		});
		current.on("error", (error) => reject(error));
		current.on("close", (code, signal) => {
			const error = new Error(
				`Dev server exited (${code ?? signal}); fix the source and explicitly request a restart`,
			);
			reject(error);
			if (child === current) child = undefined;
			for (const request of pending.values()) request.reject(error);
			pending.clear();
			// No crash/save retry: the owner controls when another process starts.
		});
	});
	void ready.catch(() => {});
}

function stop() {
	// Restart and shutdown can race; neither may signal twice or release dev-control mid-cleanup.
	stopping ??= stopGeneration();
	return stopping;
}

async function stopGeneration() {
	workers.fence();
	const current = child;
	if (current) {
		await new Promise((done) => {
			const force = setTimeout(() => current.kill("SIGKILL"), 10_000);
			current.once("close", () => {
				clearTimeout(force);
				done();
			});
			current.kill("SIGTERM");
		});
	}
	// The backend may have died before a launch was ever reported running. Only its owner's exits are a barrier.
	await workers.stop();
	workerGenerations.clear();
}

async function execute(command) {
	if (closing) return refused("Dev command refused: the supervisor is closing");
	if (command.action === "restart") return restart();
	if (!child) return refused("Reload refused: Dev server is not running; request --restart after fixing the source");
	if (reloading || restarting > 0 || stopping) return refused("Dev command refused: another command is running");
	reloading = true;
	try {
		await ready;
		const current = child;
		// Answered with its result, or rejected by the server's exit (a restart meanwhile): no deadline.
		return await new Promise((resolve, reject) => {
			const id = ++next;
			pending.set(id, { resolve, reject });
			current.send({ type: "dev-command", id, command }, (error) => {
				if (error) {
					pending.delete(id);
					reject(error);
				}
			});
		});
	} catch (error) {
		return refused(`Reload refused: ${error.message}`);
	} finally {
		reloading = false;
	}
}

/**
 * Replaces the server, keeping its running workers: taken whatever runs, a waiting command ends with the old server's
 * exit, an older restart starts nothing. Answers once the new server is ready, or with its exit.
 */
async function restart() {
	const restart = ++restarts;
	restarting++;
	try {
		child?.send({ type: "dev-notice", result: { ok: true, message: "Restarting server" } });
		console.log(`p2 dev: restarting backend; preserving ${running.size} running workers`);
		// Bound this command's wait, not teardown itself: shutdown and a later restart join the same exits.
		let timer;
		try {
			await Promise.race([
				stop(),
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error("Dev generation did not stop within 20 seconds")), 20_000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
		if (closing) throw new Error("The dev supervisor is closing");
		if (restart !== restarts) throw new Error("A newer restart replaced it");
		start();
		await ready;
		const result = { ok: true, message: "Restarted server" };
		child?.send({ type: "dev-notice", result });
		console.log(`p2 dev: ${result.message}`);
		return result;
	} catch (error) {
		return refused(`Restart refused: ${error.message}`);
	} finally {
		restarting--;
	}
}

/** A command's refusal, logged and told to the server's page. */
function refused(message) {
	const result = { ok: false, message };
	console.error(`p2 dev: ${message}`);
	child?.send({ type: "dev-notice", result });
	return result;
}

const closeChannel = await serveDevChannel(dataDir, execute);
async function close() {
	if (closing) return;
	closing = true;
	await stop();
	await closeChannel();
}
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => void close());
process.on("SIGUSR2", () => void execute({ action: "restart" }));
console.log(`p2 dev supervisor: ${process.pid} (explicit reload/restart controls; no automatic restarts)`);
start();
ready.catch((error) => console.error(`p2 dev: ${error.message}`));
