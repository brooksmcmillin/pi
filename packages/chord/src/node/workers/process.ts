// A worker process as the server sees it: an IPC port carrying link frames and control messages, its piped output,
// and its owner's exact exit notification. By default this process forks and manages the detached worker locally.

import { fork, type Serializable } from "node:child_process";
import { type IpcPort, ipcLink, type Link, TellingLink, type TellingLinkEvents } from "../../link/index.ts";
import { controlOf, envelope, type FromWorker, type ToWorker } from "./control.ts";

/** The resolved bootstrap of one launch (the entry is the built worker base). */
export type WorkerBootstrap = {
	readonly entry: string;
	readonly cwd: string;
	readonly execArgv: string[];
	readonly env: NodeJS.ProcessEnv;
};

/** How a worker process ended; both fields are null only when the spawn failed. */
export type Exit = { readonly code: number | null; readonly signal: NodeJS.Signals | null };

/** A worker launcher returns its IPC endpoint immediately; events start after it returns, even for a failed spawn. */
export type WorkerFork = (
	options: WorkerBootstrap,
	events: {
		spawned(): void;
		output(stream: "stdout" | "stderr", chunk: Buffer): void;
		exited(exit: Exit): void;
	},
) => {
	readonly pid: number | undefined;
	readonly port: IpcPort & { send(message: Serializable, callback: (error: Error | null) => void): boolean };
	kill(): void;
};

/** How a worker process is started: the bootstrap options of the workers component. */
export type ForkOptions = {
	readonly entry: string;
	readonly execArgv?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly fork?: WorkerFork;
	/** Its output; without it, mirrored to this process's own. */
	readonly onOutput?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void;
};

/** What the process tells its server, with its link closed before `exited`. */
export type ProcessEvents = TellingLinkEvents & {
	readonly spawned?: () => void;
	readonly control: (message: FromWorker) => void;
	readonly exited: (exit: Exit) => void;
};

/** How much of a worker's stderr is kept for its failure: 4 KiB. */
const STDERR_TAIL = 4096;

/** One forked worker process. */
export class WorkerProcess {
	readonly startedAt = Date.now();
	readonly link: Link;
	readonly exited: Promise<Exit>;
	readonly #child: ReturnType<WorkerFork>;
	#stderr = "";

	constructor(options: ForkOptions, events: ProcessEvents) {
		const ended = Promise.withResolvers<Exit>();
		this.exited = ended.promise;
		this.#child = (options.fork ?? forkLocally)(
			{
				entry: options.entry,
				cwd: process.cwd(),
				env: { ...process.env, ...options.env },
				execArgv: [...(options.execArgv ?? [])],
			},
			{
				spawned: () => events.spawned?.(),
				output: (stream, chunk) => {
					if (stream === "stderr") this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
					if (options.onOutput !== undefined) options.onOutput(stream, chunk);
					else process[stream].write(chunk);
				},
				exited: (exit) => {
					link.end();
					ended.resolve(exit);
					events.exited(exit);
				},
			},
		);
		const link = new TellingLink(ipcLink(this.#child.port), events);
		this.link = link;
		this.#child.port.on("message", (message: unknown) => {
			const control = controlOf<FromWorker>(message);
			if (control !== undefined) events.control(control);
		});
	}

	/** The worker pid, or -1 while its owner has not confirmed the spawn. */
	get pid(): number {
		return this.#child.pid ?? -1;
	}

	/** The last bytes it wrote to stderr, if any. */
	get stderrTail(): string | undefined {
		return this.#stderr === "" ? undefined : this.#stderr;
	}

	/** Sends a control message; dropped when the child is gone (its exit tells). */
	send(message: ToWorker): void {
		if (this.#child.port.connected) this.#child.port.send(envelope(message), () => {});
	}

	/** Asks the owner to kill this launch. */
	kill(): void {
		this.#child.kill();
	}
}

const forkLocally: WorkerFork = ({ entry, ...options }, events) => {
	const child = fork(entry, [], {
		...options,
		detached: true,
		serialization: "advanced",
		stdio: ["ignore", "pipe", "pipe", "ipc"],
	});
	for (const stream of ["stdout", "stderr"] as const)
		child[stream]?.on("data", (chunk: Buffer) => events.output(stream, chunk));
	const killGroup = () => {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	};
	child.once("exit", (code, signal) => {
		// Local workers own detached process groups: end the remaining tree at the leader's exit.
		killGroup();
		events.exited({ code, signal });
	});
	child.once("error", () => {
		if (child.pid === undefined) events.exited({ code: null, signal: null });
	});
	return {
		pid: child.pid,
		port: child,
		kill: () => {
			if (child.exitCode === null && child.signalCode === null) killGroup();
		},
	};
};
