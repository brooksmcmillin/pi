import { createHash } from "node:crypto";
import { types } from "node:util";
import type { AssistantMessage, Tool } from "@earendil-works/pi-ai";

// Only observe plain data. Serializing extension objects twice could execute a getter or toJSON twice.
function plain(value: unknown, seen = new WeakSet<object>()): boolean {
	if (typeof value === "function") return false;
	if (!value || typeof value !== "object" || seen.has(value)) return true;
	if (types.isProxy(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) return false;
	if ("toJSON" in value) return false;
	seen.add(value);
	for (const key of Object.getOwnPropertyNames(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !plain(descriptor.value, seen)) return false;
	}
	return true;
}

function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("base64");
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Provider payloads can be replaced by extensions. Never copy arbitrary labels into the session.
function kind(item: unknown): string {
	if (!record(item)) return "other";
	const { type, role } = item;
	switch (type) {
		case "additional_tools":
		case "tool_search_call":
		case "tool_search_output":
		case "function_call":
		case "function_call_output":
		case "reasoning":
			return type;
	}
	switch (role) {
		case "system":
		case "developer":
		case "assistant":
		case "user":
		case "tool":
			return role;
	}
	return "other";
}

function project(payload: unknown) {
	if (!plain(payload) || !record(payload)) return;
	const items: unknown = payload.input ?? payload.messages ?? payload.contents;
	if (!Array.isArray(items)) return;
	// Indexed reads avoid executing a custom iterator ignored by the JSON transport.
	const projected = [];
	for (let index = 0; index < items.length; index++) {
		const item: unknown = items[index];
		projected.push({ type: kind(item), hash: fingerprint(item) });
	}
	const { instructions, system, systemInstruction, tools } = payload;
	const config = record(payload.config) ? payload.config : undefined;
	return {
		instructions: fingerprint([instructions, system, systemInstruction, config?.systemInstruction]),
		tools: fingerprint([tools, config?.tools]),
		items: projected,
	};
}

type Projection = ReturnType<typeof project>;

function compare(before: Projection, after: Projection) {
	if (!before || !after) return { status: "unknown" };
	for (const field of ["instructions", "tools"] as const) {
		if (before[field] !== after[field]) return { status: "changed", field };
	}
	for (const [index, previous] of before.items.entries()) {
		const current = after.items[index];
		if (previous.hash !== current?.hash) {
			return { status: "changed", index, previous: previous.type, current: current?.type ?? "end" };
		}
	}
	const index = before.items.length;
	const first = after.items[index];
	return first
		? { status: "unchanged", appended: after.items.length - index, index, current: first.type }
		: { status: "unchanged", appended: 0 };
}

function toolDiff(before: Map<string, string>, after: Map<string, string>) {
	let added = 0;
	let changed = 0;
	for (const [name, hash] of after) {
		if (!before.has(name)) added++;
		else if (before.get(name) !== hash) changed++;
	}
	return { added, removed: before.size + added - after.size, changed };
}

type Counts = { prompt: number; cacheRead: number; uncached: number; forced: boolean };
type Snapshot = { counts: Counts; projection: Projection; tools: Map<string, string> | undefined };

/** One live session. Only the previous successful request's fingerprints survive the comparison. */
export class CacheComparison {
	private previous?: Snapshot;
	private readonly seen = new Set<string>();
	private reportedCache = false;
	private provider?: string;

	private newMismatches(message: AssistantMessage) {
		let count = 0;
		let unknown = false;
		for (const diagnostic of message.diagnostics ?? []) {
			if (diagnostic.type !== "openai_input_transformations") continue;
			const changes = diagnostic.details?.transformations;
			if (!Array.isArray(changes)) continue;
			for (const change of changes) {
				if (
					!record(change) ||
					change.reason !== "prefix_mismatch" ||
					change.type !== "reasoning" ||
					change.action !== "removed"
				)
					continue;
				if (typeof change.id !== "string" || !change.id) {
					unknown = true;
					continue;
				}
				const key = fingerprint(change.id);
				if (!this.seen.has(key)) count++;
				this.seen.add(key);
			}
		}
		return unknown ? null : count;
	}

	begin(forced: boolean, activeTools: Tool[]) {
		let projection: Projection;
		let tools: Map<string, string> | undefined;
		try {
			if (plain(activeTools))
				tools = new Map(activeTools.map((tool) => [fingerprint(tool.name), fingerprint(tool)]));
		} catch {
			// A custom provider may support schemas that are not JSON serializable.
		}
		return {
			observe(payload: unknown) {
				try {
					projection = project(payload);
				} catch {
					// Custom transports can accept non-JSON payloads.
					projection = undefined;
				}
			},
			finish: (message: AssistantMessage) => {
				if (message.stopReason === "error" || message.stopReason === "aborted") return;
				if (this.provider !== message.provider) {
					this.provider = message.provider;
					this.reportedCache = false;
					this.previous = undefined;
					this.seen.clear();
				}
				const newReasoningMismatches = this.newMismatches(message);
				const { input, cacheRead, cacheWrite } = message.usage;
				const uncached = input + cacheWrite;
				const prompt = uncached + cacheRead;
				const previous = this.previous;
				if (!prompt || ![input, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0)) {
					this.previous = undefined;
					return;
				}
				const counts = { prompt, cacheRead, uncached, forced };
				this.previous = { counts, projection, tools };
				this.reportedCache ||= cacheRead + cacheWrite > 0;
				if (!previous || !this.reportedCache) return;
				const missed = Math.min(previous.counts.prompt, prompt) - cacheRead;
				if (missed <= 1024) return;
				return {
					previous: previous.counts,
					current: counts,
					missed,
					// Some adapters normalize an omitted cache metric to zero.
					cacheReadStatus: cacheRead === 0 ? "zero-or-unreported" : "reported",
					prefix: compare(previous.projection, projection),
					tools: previous.tools && tools ? toolDiff(previous.tools, tools) : null,
					newReasoningMismatches,
				};
			},
		};
	}
}
