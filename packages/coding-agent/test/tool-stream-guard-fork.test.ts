import { type AssistantMessage, createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { guardToolStream } from "../src/core/tool-stream-guard.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const model = getModel("anthropic", "claude-sonnet-4-6");
const repeat = " || date -u rev 2>/dev/null";

function message(): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text: "Recovered" }],
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

describe("streaming tool argument loops", () => {
	it.each(["recover", "repeat", "disabled", "cancel", "dispose", "abortRetry", "disposeOnEdit", "normal"])(
		"handles %s and only dispatches tools from successful responses",
		async (scenario) => {
			const runtime = getModelRuntime(
				await createInMemoryModelRegistry(
					AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } }),
				),
			);
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }));
			const { session } = await createAgentSession({
				customTools: [
					{ name: "probe", label: "Probe", description: "Test probe", parameters: Type.Object({}), execute },
				],
				model,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(),
				resourceLoader: createTestResourceLoader(),
				settingsManager: SettingsManager.inMemory({
					retry: {
						enabled: scenario !== "disabled",
						maxRetries: 3,
						baseDelayMs: ["abortRetry", "dispose", "disposeOnEdit"].includes(scenario) ? 60000 : 1,
					},
				}),
			});
			const signals: AbortSignal[] = [];
			const stream = vi.spyOn(runtime, "streamSimple").mockImplementation((_model, _context, options) => {
				signals.push(options!.signal!);
				const source = createAssistantMessageEventStream();
				const partial = message();
				if (signals.length === 2 && (scenario === "recover" || scenario === "normal")) {
					source.push({ type: "done", reason: "stop", message: partial });
					return source;
				}
				const toolCall = { type: "toolCall" as const, id: "first", name: "probe", arguments: {} };
				partial.content = [toolCall];
				partial.stopReason = "toolUse";
				source.push({ type: "start", partial });
				source.push({ type: "toolcall_start", contentIndex: 0, partial });
				source.push({ type: "toolcall_delta", contentIndex: 0, delta: "{}", partial });
				source.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
				if (scenario === "normal") {
					source.push({ type: "done", reason: "toolUse", message: partial });
					return source;
				}
				partial.content.push({ type: "toolCall", id: "bad", name: "bash", arguments: {} });
				source.push({ type: "toolcall_start", contentIndex: 1, partial });
				const input = `{"command":"git status${repeat.repeat(60)}`;
				for (let i = 0; i < input.length; i += 7) {
					source.push({ type: "toolcall_delta", contentIndex: 1, delta: input.slice(i, i + 7), partial });
				}
				if (scenario === "cancel") void session.abort();
				// Deliberately leave the provider open: recovery must not await a terminal event.
				return source;
			});
			const events: string[] = [];
			const deltas: string[] = [];
			session.subscribe((event) => {
				events.push(event.type);
				if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta")
					deltas.push(event.assistantMessageEvent.delta);
				if (event.type === "auto_retry_start" && scenario === "dispose") session.dispose();
				if (event.type === "auto_retry_start" && scenario === "abortRetry") session.abortRetry();
				if (event.type === "entry_appended" && event.entry.type === "context_edit" && scenario === "disposeOnEdit")
					session.dispose();
			});
			try {
				await session.prompt("Test");
				if (scenario === "normal") {
					expect(deltas).toEqual(["{}"]);
					expect(execute).toHaveBeenCalledTimes(1);
					expect(stream.mock.calls[1][1].messages.at(-1)).toMatchObject({
						role: "toolResult",
						toolCallId: "first",
						isError: false,
					});
					expect(events).not.toContain("auto_retry_start");
					expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
					expect(session.state.messages.at(-1)).toMatchObject({ stopReason: "stop" });
					return;
				}
				expect(execute).not.toHaveBeenCalled();
				const retry = scenario === "recover" || scenario === "repeat";
				expect(session.isRetrying).toBe(false);
				if (!retry)
					expect(session.sessionManager.getBranch().some((entry) => entry.type === "context_edit")).toBe(
						scenario === "disposeOnEdit",
					);
				if (scenario === "abortRetry") expect(events.filter((type) => type === "auto_retry_end")).toHaveLength(1);
				expect(stream).toHaveBeenCalledTimes(retry ? 2 : 1);
				expect(events).not.toContain("tool_execution_start");
				expect(events.filter((type) => type === "auto_retry_start")).toHaveLength(
					scenario === "cancel" || scenario === "disabled" ? 0 : 1,
				);
				expect(signals[0].aborted).toBe(true);
				if (retry) expect(stream.mock.calls[1][1].messages.map((m) => m.role)).toEqual(["system", "user"]);
				const last = session.state.messages.at(-1);
				if (scenario === "disposeOnEdit") {
					expect(last).toMatchObject({ role: "user" });
				} else if (scenario === "recover") {
					expect(signals[1].aborted).toBe(false);
					expect(last).toMatchObject({ stopReason: "stop", content: [{ text: "Recovered" }] });
				} else {
					expect(last).toMatchObject({ stopReason: scenario === "cancel" ? "aborted" : "error", content: [] });
				}
			} finally {
				session.dispose();
			}
		},
	);

	it("checks a complete argument payload emitted in a single delta", async () => {
		const controller = new AbortController();
		const source = createAssistantMessageEventStream();
		source.push({
			type: "toolcall_delta",
			contentIndex: 0,
			delta: JSON.stringify({ command: repeat.repeat(60) }),
			partial: message(),
		});
		const first = await guardToolStream(source, controller, 0).next();
		expect(first.value).toMatchObject({ type: "error", reason: "error" });
		expect(controller.signal.aborted).toBe(true);
	});

	it("keeps interleaved calls separate and passes padding and varying arguments", async () => {
		const controller = new AbortController();
		const partial = message();
		const source = createAssistantMessageEventStream();
		for (const contentIndex of [0, 1]) {
			source.push({ type: "toolcall_delta", contentIndex, delta: repeat.repeat(22), partial });
		}
		for (const delta of ["-".repeat(2048), Array.from({ length: 500 }, (_, i) => `item ${i}`).join(",")]) {
			source.push({ type: "toolcall_delta", contentIndex: 1, delta, partial });
		}
		source.end(partial);
		const events = [];
		for await (const event of guardToolStream(source, controller, 0)) events.push(event);
		expect(events).toHaveLength(5);
		expect(events.at(-1)).toEqual({ type: "done", reason: "stop", message: partial });
		expect(controller.signal.aborted).toBe(false);
	});
});
