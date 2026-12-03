// The backend launches this same entry as a worker. Neither role publishes a running session.
import { fork, spawn } from "node:child_process";
import { connect } from "node:net";
import { DevWorkerOwner, devWorkerFork } from "../../src/hosts/dev-workers.ts";

if (process.argv[2] === "owner") {
	const backend = fork(import.meta.filename, [], { execArgv: [], serialization: "advanced" });
	new DevWorkerOwner(backend);
	backend.send({ type: "probe-launch", name: "owner-loss", cwd: process.cwd(), descendantPort: process.argv[3] });
} else if (process.argv[2] === "descendant") {
	const socket = connect(Number(process.env.PROBE_PORT), "127.0.0.1", () =>
		socket.write(process.env.DEV_WORKER_PROBE),
	);
	socket.on("close", () => process.exit(0));
} else if (process.env.DEV_WORKER_PROBE) {
	if (process.env.PROBE_PORT) {
		// This holds both output pipes and the worker's IPC fd open until the group is stopped.
		spawn(process.execPath, [import.meta.filename, "descendant"], { stdio: ["ignore", 1, 2, 3] });
	}
	process.stdout.write("probe stdout\n");
	process.stderr.write("probe stderr\n");
	process.send(new Uint8Array([1, 2]));
	process.send({
		parent: process.ppid,
		cwd: process.cwd(),
		flags: process.execArgv,
		name: process.env.DEV_WORKER_PROBE,
	});
	process.on("message", (message) => {
		if (message === "exit") process.exit(0);
		process.send(message);
	});
	// Deliberately stay alive when an individual worker's IPC disconnects.
	setTimeout(() => process.exit(1), 30000);
} else {
	process.on("disconnect", () => process.exit(1));
	const launch = devWorkerFork();
	process.on("message", (command) => {
		if (command.type !== "probe-launch") return;
		const { name, cwd } = command;
		const report = (kind, value) => process.send({ type: "probe-result", name, kind, value });
		const worker = launch(
			{
				entry: import.meta.filename,
				cwd,
				env: { DEV_WORKER_PROBE: name, PROBE_PORT: command.descendantPort },
				execArgv: ["--no-warnings"],
			},
			{
				spawned: () => report("spawned", worker.pid),
				output: (stream, chunk) => report(stream, chunk.toString()),
				exited: ({ code, signal }) => report("exit", { code, signal }),
			},
		);
		worker.port.on("message", (message) => report("message", message));
		worker.port.on("disconnect", () => report("disconnect"));
		worker.port.send(new Map([["echo", name]]), () => {});
		if (command.killPending) worker.kill();
		process.on("message", (message) => {
			if (message.name !== name) return;
			if (message.type === "probe-disconnect") worker.port.disconnect();
			if (message.type === "probe-kill") worker.kill();
			if (message.type === "probe-exit") worker.port.send("exit", () => {});
			if (message.type === "probe-burst") {
				for (let i = 0; i < 128; i++) worker.port.send(i, () => {});
			}
		});
	});
}
