import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, fauxAssistantMessage, getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { CacheComparison } from "../src/core/cache-comparison.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const secret = "SENTINEL-api-key";
const head = { role: "developer", content: secret };
const tool = { name: secret, description: secret, parameters: { type: "object" } };
function reply(cacheRead: number, ...ids: string[]) {
	const message = fauxAssistantMessage(secret);
	message.usage = { ...message.usage, input: 100000 - cacheRead, cacheRead, cacheWrite: 0, totalTokens: 100000 };
	message.diagnostics = [
		{
			type: "openai_input_transformations",
			timestamp: 1,
			details: {
				transformations: ids.map((id) => ({ type: "reasoning", action: "removed", reason: "prefix_mismatch", id })),
			},
		},
	];
	return message;
}

describe("local cache comparison", () => {
	it("separates appended declarations, rewritten head, repeated removals and session boundaries", () => {
		const cache = new CacheComparison();
		const first = cache.begin(true, [tool]);
		first.observe({ input: [head] });
		expect(first.finish(reply(98000, secret))).toBeUndefined();
		const next = cache.begin(true, [tool, { ...tool, name: "other" }]);
		const input = [head, { type: "additional_tools", tools: [tool] }];
		next.observe({ input });
		const miss = next.finish(reply(0, secret, "new", "new"));
		expect(miss).toEqual({
			previous: { prompt: 100000, cacheRead: 98000, uncached: 2000, forced: true },
			current: { prompt: 100000, cacheRead: 0, uncached: 100000, forced: true },
			missed: 100000,
			cacheReadStatus: "zero-or-unreported",
			prefix: { status: "unchanged", appended: 1, index: 1, current: "additional_tools" },
			tools: { added: 1, removed: 0, changed: 0 },
			newReasoningMismatches: 1,
		});
		const rewrite = cache.begin(false, [{ ...tool, description: "changed" }]);
		rewrite.observe({ input: [{ type: secret, role: secret, arguments: secret, output: secret }] });
		const changed = rewrite.finish(reply(100, secret));
		expect(changed).toMatchObject({
			prefix: { status: "changed", index: 0, previous: "developer", current: "other" },
			tools: { added: 0, removed: 1, changed: 1 },
			newReasoningMismatches: 0,
		});
		expect(JSON.stringify(changed)).not.toContain(secret);
		expect(cache.begin(false, []).finish(reply(0, "new"))?.newReasoningMismatches).toBe(0);
		const independent = new CacheComparison();
		expect(independent.begin(false, []).finish(reply(99999))).toBeUndefined();
		expect(independent.begin(false, []).finish(reply(0, secret))).toMatchObject({
			newReasoningMismatches: 1,
			prefix: { status: "unknown" },
		});
	});

	it("does not invoke custom serializers or getters while observing", () => {
		let calls = 0;
		const item = { toJSON: () => ++calls };
		const cache = new CacheComparison();
		cache.begin(false, []).finish(reply(99999));
		const request = cache.begin(false, [{ ...tool, parameters: item }]);
		const array = [head];
		Object.defineProperty(array, Symbol.iterator, {
			get() {
				calls++;
				return Array.prototype.values;
			},
		});
		request.observe({ input: array });
		request.observe({ input: [item] });
		expect(JSON.stringify(item)).toBe("1");
		request.observe({
			get input() {
				calls++;
				return [];
			},
		});
		expect(calls).toBe(1);
		expect(request.finish(reply(0))).toMatchObject({ prefix: { status: "unknown" }, tools: null });
	});

	it("does not infer a miss across absent metrics or assume cache support", () => {
		const cache = new CacheComparison();
		for (const read of [0, 0, 100000, Number.NaN, 0])
			expect(cache.begin(false, []).finish(reply(read))).toBeUndefined();
	});

	it("excludes growth, counts writes and compares nested provider instructions", () => {
		const cache = new CacheComparison();
		const first = cache.begin(false, []);
		first.observe({ contents: [], config: { systemInstruction: secret } });
		first.finish(reply(99000));
		const next = cache.begin(true, []);
		next.observe({ contents: [], config: { systemInstruction: "different" } });
		const answer = reply(90000);
		answer.usage.cacheWrite = 25000;
		expect(next.finish(answer)).toMatchObject({
			missed: 10000,
			current: { prompt: 125000, uncached: 35000 },
			prefix: { field: "instructions" },
		});
		expect(cache.begin(false, []).finish({ ...reply(0), provider: "other" })).toBeUndefined();
	});

	it("keeps the next turn readable after a partial custom entry write", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-cache-write-"));
		try {
			const manager = SessionManager.create(dir, dir);
			const parent = manager.appendMessage(reply(80000));
			const file = manager.getSessionFile()!;
			vi.spyOn(manager, "_persist").mockImplementationOnce((entry) => {
				appendFileSync(file, JSON.stringify(entry).slice(0, 30));
				throw new Error("partial write");
			});
			expect(() => manager.appendCustomEntry("pi.cache-miss", {})).toThrow("partial write");
			const id = manager.appendMessage({ role: "user", content: "continue", timestamp: 1 });
			expect(SessionManager.open(file).getLeafEntry()).toMatchObject({ id, parentId: parent });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(["message_start", "message_end"])(
		"records one bounded custom entry without changing requests or context; dispose at %s",
		async (disposeAt) => {
			const runtime = getModelRuntime(
				await createInMemoryModelRegistry(AuthStorage.inMemory({ anthropic: { type: "api_key", key: secret } })),
			);
			const manager = SessionManager.inMemory();
			const extensions = createExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				(pi) => {
					pi.on("before_agent_start", () => ({ systemPrompt: secret }));
				},
				process.cwd(),
				createEventBus(),
				extensions,
			);
			const { session } = await createAgentSession({
				model: getModel("anthropic", "claude-sonnet-4-6"),
				modelRuntime: runtime,
				sessionManager: manager,
				resourceLoader: createTestResourceLoader({
					extensionsResult: { extensions: [extension], errors: [], runtime: extensions },
				}),
				settingsManager: SettingsManager.inMemory(),
			});
			const input = Array.from({ length: 1000 }, () => ({ role: "user", content: secret.repeat(25) }));
			const reads = [99000, 99900, 0, 99900, 0, 99900, 50000, 0];
			const replacement = { input, instructions: secret };
			const hook = vi.fn(async () => replacement);
			session.agent.onPayload = hook;
			const effective = JSON.stringify(replacement);
			const observed: boolean[] = [];
			const spy = vi.spyOn(runtime, "streamSimple").mockImplementation((model, context, options) => {
				const source = createAssistantMessageEventStream();
				if (!context.messages.length) {
					source.push({ type: "done", reason: "stop", message: reply(100) });
					return source;
				}
				const payload = { input: [...input], tools: [tool], instructions: String(reads.length) };
				const before = JSON.stringify(payload);
				const read = reads.shift()!;
				void Promise.resolve(options?.onPayload?.(payload, model)).then(async (result) => {
					if (read === 0) {
						// A same-ID summary finishes while the foreground result is still pending.
						const summary = await session.agent.streamFunction(model, normalizeContext({ messages: [] }), {
							sessionId: manager.getSessionId(),
							onPayload: session.agent.onPayload,
						});
						await summary.result();
					}
					observed.push(
						result === replacement &&
							JSON.stringify(result) === effective &&
							JSON.stringify(payload) === before &&
							!JSON.stringify(context).includes("pi.cache-miss"),
					);
					source.push({ type: "done", reason: "stop", message: reply(read) });
				});
				return source;
			});
			try {
				for (let i = 0; i < 4; i++) await session.prompt("continue");
				expect(observed).toEqual([true, true, true, true]);
				expect(hook).toHaveBeenCalledTimes(4);
				const events = manager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === "pi.cache-miss");
				expect(events).toMatchObject([
					{ data: { missed: 100000, current: { forced: true }, prefix: { status: "unchanged", appended: 0 } } },
				]);
				const parent = manager.getEntry(events[0]!.parentId!);
				expect(parent).toMatchObject({ type: "message", message: { role: "assistant", usage: { cacheRead: 0 } } });
				const json = JSON.stringify(events);
				expect(json).not.toContain(secret);
				expect(json.length).toBeLessThan(1024);
				const history = JSON.parse(JSON.stringify([manager.getHeader(), ...manager.getEntries()]));
				const reopened = SessionManager.inMemory(process.cwd(), undefined, history);
				const expected = manager
					.getEntries()
					.filter((entry) => entry.type === "message")
					.map((entry) => entry.message);
				expect(reopened.buildSessionContext().messages).toEqual(JSON.parse(JSON.stringify(expected)));
				const append = vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
					throw new Error("disk full");
				});
				await session.prompt("miss");
				expect(append).toHaveBeenCalledWith("pi.cache-miss", expect.anything());
				await session.prompt("recover");
				expect(session.messages.filter((m) => m.role === "assistant").map((m) => m.stopReason)).toEqual(
					Array(6).fill("stop"),
				);
				manager.newSession();
				session.agent.sessionId = manager.getSessionId();
				await session.prompt("new session");
				expect(manager.getEntries().some((entry) => entry.type === "custom")).toBe(false);
				session.subscribe((event) => {
					if (
						(event.type === "message_start" || event.type === "message_end") &&
						event.type === disposeAt &&
						event.message.role === "assistant"
					)
						session.dispose();
				});
				await session.prompt("dispose");
				expect(append).toHaveBeenCalledTimes(1);
				append.mockRestore();
				const cache = new CacheComparison();
				const start = performance.now();
				for (let i = 0; i < 50; i++) {
					const request = cache.begin(false, [tool]);
					request.observe({ input });
					request.finish(reply(99900));
				}
				console.log(
					`cache comparison: ${JSON.stringify(input).length} bytes, ${(performance.now() - start) / 50} ms/request, ${json.length} bytes including entry metadata`,
				);
			} finally {
				spy.mockRestore();
				session.dispose();
			}
		},
	);
});
