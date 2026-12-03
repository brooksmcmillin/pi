// A supervised server with a real lock and observable TERM deliveries; the test controls when it exits.
import { realpathSync } from "node:fs";
import { serverLockName, takeProcessLock } from "../../src/runtime/process-lock.ts";

const lock = serverLockName(realpathSync(process.env.P2_DATA_DIR));
await takeProcessLock(lock, 1000);
process.on("SIGTERM", () => console.log("server TERM"));
if (process.env.FIXTURE_READY === "1") process.send({ type: "dev-ready", lock });
console.log(`server locked: ${process.pid}`);
