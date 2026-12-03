// One process per name (Node): Chord's process lock, taken or refused. Chord's lock waits while another process holds
// it; p2's servers refuse instead (one server per data directory), after waiting `waitMs` for a holder that is exiting.
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { processLock } from "@earendil-works/chord/workers/child";

/** The lock name for a data directory spelling (the held lock uses its realpath). */
export function serverLockName(dataDir: string): string {
	return `p2:server:${dataDir}`;
}

/** Holds the canonical lock after refusing any known pre-upgrade lock, without clearing or retaining legacy sockets. */
export async function takeServerLock(
	canonicalDir: string,
	requestedDir: string,
	waitMs: number,
): Promise<() => Promise<void>> {
	const unlock = await takeProcessLock(serverLockName(canonicalDir), waitMs);
	try {
		for (const spelling of new Set([requestedDir, resolve(requestedDir)])) {
			if (spelling === canonicalDir) continue;
			const releaseProbe = await takeProcessLock(serverLockName(spelling), waitMs);
			await releaseProbe();
		}
		return unlock;
	} catch (error) {
		await unlock();
		throw error;
	}
}

/** Takes the lock `name`, or rejects when another process still holds it after `waitMs`; resolves with its release. */
export async function takeProcessLock(name: string, waitMs = 0): Promise<() => Promise<void>> {
	const lock = await processLock(
		name,
		withAbortSignal(AbortSignal.timeout(Math.max(waitMs, 1)), BACKGROUND_CONTEXT),
	).catch((error: unknown) => {
		throw new Error(`${name} is held by another process`, { cause: error });
	});
	return () => lock.release();
}
