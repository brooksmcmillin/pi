// Private IPC between one dev backend and its supervisor. Launch IDs belong only to that backend's channel.
import { type ChildProcess, fork, type Serializable } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { WorkerBootstrap, WorkerFork } from "@earendil-works/chord/workers";

type Request =
	| { kind: "fork"; options: WorkerBootstrap }
	| { kind: "message"; message: Serializable }
	| { kind: "disconnect" | "kill" };

type Reply =
	| { kind: "spawned"; pid: number }
	| { kind: "message"; message: Serializable }
	| { kind: "output"; stream: "stdout" | "stderr"; chunk: Buffer }
	| { kind: "disconnect" | "close" }
	| { kind: "exit"; code: number | null; signal: NodeJS.Signals | null };

type Packet<T> = { type: "dev-worker-ipc"; id: number; data: T };

// Only the two ends of the private fork channel produce these envelopes. Worker payloads remain nested inside them.
function packet<T>(message: unknown): Packet<T> | undefined {
	if (typeof message === "object" && message !== null && "type" in message && message.type === "dev-worker-ipc")
		return message as Packet<T>;
	return undefined;
}

// Node queues a send even when it returns false. A stalled peer must not accumulate unlimited frames; the largest
// single frame is always allowed (the initial plugin set can be large). Stream output also pauses until written.
function boundedSend(send: (message: Serializable, done: (error: Error | null) => void) => boolean) {
	let backlogged = 0;
	return (message: Serializable, done: (error: Error | null) => void) => {
		if (backlogged >= 64) {
			done(new Error("Dev worker IPC backlog exceeded"));
			return false;
		}
		let queued = false;
		const writable = send(message, (error) => {
			if (queued) backlogged--;
			done(error);
		});
		if (!writable) {
			queued = true;
			backlogged++;
		}
		return writable;
	};
}

/** The backend side: register the port before asking the supervisor to fork, including for stops racing that request. */
export function devWorkerFork(): WorkerFork {
	const launches = new Map<number, (reply: Reply) => void>();
	let next = 0;
	process.on("message", (message) => {
		const received = packet<Reply>(message);
		if (received) launches.get(received.id)?.(received.data);
	});
	return (options, events) => {
		if (!process.connected) throw new Error("Dev worker supervisor disconnected");
		const id = ++next;
		const request = (data: Request, done: (error: Error | null) => void) =>
			process.send!({ type: "dev-worker-ipc", id, data } satisfies Packet<Request>, done);
		const send = boundedSend((message, done) => request({ kind: "message", message }, done));
		let pid: number | undefined;
		class Port extends EventEmitter {
			connected = true;
			send(message: Serializable, done: (error: Error | null) => void) {
				return send(message, (error) => {
					if (error) this.disconnect();
					done(error);
				});
			}
			disconnect() {
				if (!this.connected) return;
				this.connected = false;
				request({ kind: "disconnect" }, () => {});
				this.emit("disconnect");
			}
		}
		const port = new Port();
		launches.set(id, (reply) => {
			switch (reply.kind) {
				case "spawned":
					pid = reply.pid;
					events.spawned();
					break;
				case "message":
					if (port.connected) port.emit("message", reply.message);
					break;
				case "output":
					events.output(reply.stream, reply.chunk);
					break;
				case "disconnect":
					if (port.connected) {
						port.connected = false;
						port.emit("disconnect");
					}
					break;
				case "exit":
					port.connected = false;
					events.exited(reply);
					break;
				case "close":
					launches.delete(id);
			}
		});
		request({ kind: "fork", options }, (error) => {
			// No exit can be proven after losing the owner. Never invent one or fall back to a local fork.
			if (error) process.exit(1);
		});
		return {
			get pid() {
				return pid;
			},
			port,
			kill: () => {
				request({ kind: "kill" }, () => {});
			},
		};
	};
}

/** Bound the restart caller's wait, not teardown itself: shutdown and later restarts join the same exits. */
export async function waitForRestartTeardown(stopped: Promise<void>): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			stopped,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Dev generation did not stop within 20 seconds")), 20_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** All actual worker children of one backend generation, from fork until their exact exit (not IPC disconnect). */
export class DevWorkerOwner {
	readonly #backend: ChildProcess;
	readonly #live = new Map<
		number,
		{ child: ChildProcess; exited: Promise<void>; send: ReturnType<typeof boundedSend> }
	>();
	#fenced = false;
	#stopped: Promise<void> | undefined;

	constructor(backend: ChildProcess) {
		this.#backend = backend;
		backend.on("message", (message) => {
			const received = packet<Request>(message);
			if (!received) return;
			const { id, data } = received;
			if (data.kind === "fork") return this.#fork(id, data.options);
			const worker = this.#live.get(id);
			if (!worker) return;
			if (data.kind === "kill") worker.child.kill("SIGKILL");
			if (data.kind === "disconnect" && worker.child.connected) worker.child.disconnect();
			if (data.kind === "message" && worker.child.connected)
				worker.send(data.message, (error) => {
					if (error) worker.child.kill("SIGKILL");
				});
		});
		backend.once("disconnect", () => void this.stop().catch((error: unknown) => console.error("p2 dev:", error)));
	}

	/** Refuse even launch requests already in transit, while existing workers can still shut down over IPC. */
	fence(): void {
		this.#fenced = true;
	}

	/** Kill only owned, live handles; replacement waits on the owner's wait statuses, not signal delivery. */
	stop(): Promise<void> {
		if (this.#stopped) return this.#stopped;
		this.fence();
		const exits = [];
		for (const { child, exited } of this.#live.values()) {
			child.kill("SIGKILL");
			exits.push(exited);
		}
		this.#stopped = Promise.all(exits).then(() => {});
		return this.#stopped;
	}

	#fork(id: number, options: WorkerBootstrap) {
		const reply = (data: Reply, done: (error: Error | null) => void = () => {}) => {
			if (!this.#backend.connected) {
				done(null);
				return true; // Nothing was queued.
			}
			return this.#backend.send({ type: "dev-worker-ipc", id, data } satisfies Packet<Reply>, done);
		};
		let child: ChildProcess;
		const guarded = process.platform !== "win32";
		try {
			if (this.#fenced) throw new Error("Dev worker generation is closing");
			const { entry, cwd, env, execArgv } = options;
			const guard = `--require ${JSON.stringify(fileURLToPath(new URL("./dev-worker-guard.cjs", import.meta.url)))}`;
			child = fork(entry, [], {
				cwd,
				env: guarded
					? { ...env, NODE_OPTIONS: env.NODE_OPTIONS === undefined ? guard : `${guard} ${env.NODE_OPTIONS}` }
					: env,
				execArgv,
				detached: true,
				serialization: "advanced",
				stdio: guarded ? ["ignore", "pipe", "pipe", "ipc", "pipe"] : ["ignore", "pipe", "pipe", "ipc"],
			});
		} catch (error) {
			reply({ kind: "output", stream: "stderr", chunk: Buffer.from(String(error)) });
			reply({ kind: "exit", code: null, signal: null });
			reply({ kind: "close" });
			return;
		}
		const exited = Promise.withResolvers<void>();
		this.#live.set(id, { child, exited: exited.promise, send: boundedSend(child.send.bind(child)) });
		const groupStopped = guarded && child.pid !== undefined ? guardCleanup(child) : undefined;
		void groupStopped?.catch(() => child.kill("SIGKILL"));
		const ended = async (code: number | null, signal: NodeJS.Signals | null) => {
			try {
				await groupStopped;
			} catch (error) {
				// Keep this launch in the generation's barrier. Neither Chord nor a replacement may reuse its store.
				reply({ kind: "output", stream: "stderr", chunk: Buffer.from(String(error)) });
				exited.reject(error);
				return;
			}
			this.#live.delete(id);
			exited.resolve();
			reply({ kind: "exit", code, signal });
		};
		void exited.promise.catch(() => {});
		child.once("spawn", () => reply({ kind: "spawned", pid: child.pid! }));
		child.once("error", (error) => {
			if (child.pid === undefined) {
				reply({ kind: "output", stream: "stderr", chunk: Buffer.from(error.message) });
				ended(null, null);
			}
		});
		child.once("exit", ended);
		child.once(
			"close",
			() =>
				void exited.promise.then(
					() => reply({ kind: "close" }),
					() => {},
				),
		);
		child.once("disconnect", () => reply({ kind: "disconnect" }));
		const forward = boundedSend((message, done) => reply({ kind: "message", message }, done));
		child.on("message", (message) =>
			forward(message, (error) => {
				if (error) child.kill("SIGKILL");
			}),
		);
		for (const stream of ["stdout", "stderr"] as const) {
			const pipe = child[stream]!;
			pipe.on("data", (chunk: Buffer) => {
				pipe.pause();
				reply({ kind: "output", stream, chunk }, () => pipe.resume());
			});
		}
	}
}

/** The POSIX guard's proof pipe is separate from stdout, stderr and IPC, which descendants can inherit. */
function guardCleanup(child: ChildProcess): Promise<void> {
	// fd 4 is the duplex pipe we supplied to the preload. EOF requests cleanup; the owner's death does likewise.
	const proof = child.stdio[4] as Socket;
	child.once("exit", () => proof.end());
	return new Promise((resolve, reject) => {
		let markers = "";
		proof.setEncoding("utf8").on("data", (chunk: string) => {
			markers += chunk;
		});
		proof.once("error", reject);
		proof.once("end", () => {
			// Empty or only K: killed before arming, before worker code. A without K: lost the guard; fail closed.
			if (markers === "" || markers === "K" || markers === "AK") resolve();
			else reject(new Error("Dev worker group guard exited without signalling its group"));
		});
	});
}
