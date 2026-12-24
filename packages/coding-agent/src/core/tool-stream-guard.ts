import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";

// Valid files often repeat a row for 1-2 KB; runaway calls repeat for tens of KB.
// At least 128 consecutive copies, even at the longest period. Sample overlapping
// windows so detection doesn't depend on how a provider splits its JSON deltas.
const WINDOW = 8192;
const STRIDE = 1024;
const MAX_PERIOD = 64;

function isLoop(window: string): boolean {
	for (let period = 1; period <= MAX_PERIOD; period++) {
		if (!window.startsWith(window.slice(period))) continue;
		// Leave padding, horizontal rules and runs like "0, " alone. "0.5, " counts as two words.
		const unit = window.slice(0, period);
		const words = (unit + unit[0]).match(/[\p{L}\p{N}][^\p{L}\p{N}]/gu);
		return (words?.length ?? 0) >= 2;
	}
	return false;
}

export async function* guardToolStream(
	source: AssistantMessageEventStream,
	controller: AbortController,
	retryAttempt: number,
	parent?: AbortSignal,
): AsyncGenerator<AssistantMessageEvent> {
	const tails = new Map<number, string>();
	for await (const event of source) {
		if (event.type === "toolcall_end") tails.delete(event.contentIndex);
		if (event.type === "toolcall_delta") {
			let tail = tails.get(event.contentIndex) ?? "";
			for (let offset = 0; offset < event.delta.length; ) {
				const chunk = event.delta.slice(offset, offset + WINDOW - tail.length);
				offset += chunk.length;
				tail += chunk;
				if (tail.length < WINDOW) break;
				if (isLoop(tail)) {
					parent?.throwIfAborted();
					controller.abort();
					// Use the session's retryable stream interruption path once. No call
					// in this response, including earlier complete calls, may be dispatched.
					const errorMessage =
						retryAttempt === 0
							? "Stream was interrupted: repeating tool arguments detected."
							: "Repeating tool arguments detected during retry. Stopped.";
					yield {
						type: "error",
						reason: "error",
						error: { ...event.partial, content: [], stopReason: "error", errorMessage },
					};
					return;
				}
				tail = tail.slice(STRIDE);
			}
			tails.set(event.contentIndex, tail);
		}
		yield event;
		if (event.type === "done" || event.type === "error") return;
	}
	// Some SDK streams terminate with end(result) instead of a terminal event.
	const message = await source.result();
	const reason = message.stopReason;
	if (reason === "pending") throw new Error("Provider ended with a pending response");
	if (reason === "error" || reason === "aborted") yield { type: "error", reason, error: message };
	else yield { type: "done", reason, message };
}
