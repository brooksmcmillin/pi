// First preload in a detached POSIX dev worker. Only the guard signals the group, while it is itself a member.
const { spawn } = require("node:child_process");
const { closeSync, writeSync } = require("node:fs");
const { isMainThread } = require("node:worker_threads");

// A worker thread can replay its process's preloads, but shares the already guarded process.
if (isMainThread) {
	// Nested Node processes inherit the original options, never this worker's private fd protocol.
	const prefix = `--require ${JSON.stringify(__filename)}`;
	const options = process.env.NODE_OPTIONS;
	if (options.length === prefix.length) delete process.env.NODE_OPTIONS;
	else process.env.NODE_OPTIONS = options.slice(prefix.length + 1);

	// The supervisor shuts down its write side at this leader's exit; its own death also wakes the guard. A failed
	// acknowledgment (the owner is gone) must not prevent the kill. No user code inherits the guard's endpoint.
	const guard = spawn("/bin/sh", ["-c", "trap '' PIPE; read -r unused; printf K; kill -KILL 0"], {
		stdio: [4, 4, "ignore"],
	});
	if (guard.pid === undefined) throw new Error("Cannot start the dev worker group guard");
	writeSync(4, "A");
	closeSync(4);
	guard.unref();
}
