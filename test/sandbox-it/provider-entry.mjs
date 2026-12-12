/**
 * Test-only provider: the prompt carries a deterministic tool script.
 *
 * It also carries ONE tool-only extension. The spill kernel proof needs a
 * tool whose result can cross pi-durable's output cap, and this harness
 * loads extensions through its own entry — so the tool is re-declared here
 * inline rather than loaded from the Task 4 fixture module (which publishes
 * a `sigrun.redact-text` provider this harness deliberately does not have:
 * with no provider installed, a spill writes the text unredacted and the
 * file's size is the payload's size).
 */

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";

const faux = fauxProvider({ provider: "boundary", models: [{ id: "m", contextWindow: 128_000 }] });

function userText(context) {
	const input = context.messages.findLast((message) => message.role === "user");
	if (typeof input?.content === "string") return input.content;
	return input?.content.filter((part) => part.type === "text").map((part) => part.text).join("") ?? "";
}

// The queue is process-wide while conversations are per-conversation:
// each conversation's tool round shifts TWO entries (tool call, final
// text), so the provider re-arms itself after every scripted answer.
const scriptedToolCall = (context) => {
	const script = JSON.parse(userText(context));
	return fauxAssistantMessage(
		script.calls.map((call) => fauxToolCall(call.name, call.args, { id: call.id })),
		{ stopReason: "toolUse" },
	);
};
const rearm = () => {
	faux.appendResponses([
		scriptedToolCall,
		(context) => {
			rearm();
			return fauxAssistantMessage("boundary turn complete");
		},
	]);
};
rearm();

const bigResultTool = defineTool({
	name: "fixture-big-result",
	description: "Test fixture: returns `bytes` characters. No outputLimits.",
	parameters: Type.Object({ bytes: Type.Integer() }),
	async execute(args) {
		return { output: [{ type: "text", text: "x".repeat(args.bytes) }] };
	},
});

const bigResultExtension = defineExtension({ name: "boundary-big-result", tools: [bigResultTool] });

export default function createBoundaryProvider() {
	return { name: "boundary-faux", providers: [{ provider: faux.provider }], extension: bigResultExtension };
}
