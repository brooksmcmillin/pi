import {
	fauxAssistantMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { buildSystemPromptSections } from "../src/core/system-prompt.ts";
import type { ExtensionFactory } from "../src/index.ts";
import { createHarness } from "./suite/harness.ts";

test("the recorded prompt retains targeted documentation guidance across turns", async () => {
	const harness = await createHarness();
	try {
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const head = harness.session.messages[0];
		if (head?.role !== "system") throw new Error("expected system message");
		expect(head.sections?.docs).toBe(buildSystemPromptSections({ cwd: "/tmp" }).docs);
		expect(head.sections?.docs).toContain("a full-manual read is not the default");
		expect(head.sections?.docs).not.toContain("read the relevant docs and examples in full");
	} finally {
		harness.cleanup();
	}
});

test("a forced prompt keeps later tool changes after the cached conversation", async () => {
	const extension: ExtensionFactory = (pi) => {
		pi.on("before_agent_start", () => ({ systemPrompt: "Exact prompt." }));
	};
	const harness = await createHarness({ extensionFactories: [extension], initialActiveToolNames: ["read"] });
	try {
		const requests: TranscriptContext[] = [];
		harness.setResponses(
			["one", "two"].map((text) => (context: TranscriptContext) => {
				requests.push(context);
				return fauxAssistantMessage(text);
			}),
		);
		await harness.session.prompt("one");
		harness.session.setActiveToolsByName(["bash"]);
		await harness.session.prompt("two");
		const messages = requests[1]!.messages;
		expect(messages.slice(0, requests[0]!.messages.length)).toEqual(requests[0]!.messages);
		expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "system", "user"]);
		expect(messages[3]).toMatchObject({
			content: "",
			toolsRemoved: [{ name: "read" }],
			toolsAdded: [{ name: "bash" }],
		});
		expect(getCurrentSystemPrompt(messages)).toBe("Exact prompt.");
		expect(getCurrentSystemMessage(messages)?.toolsAdded?.map((tool) => tool.name)).toEqual(["bash"]);
	} finally {
		harness.cleanup();
	}
});
