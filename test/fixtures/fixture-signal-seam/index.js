/**
 * The signal-seam vehicle: one tool that PARKS until a signal arrives, then
 * reports why it woke. Core's own test cannot build an extension inline (the
 * loader keys seam hosts by the loaded specifier), so the tool ships as a
 * fixture package, the same way the curation fixtures do.
 */
import { defineExtension, defineSignal, defineTool } from "@earendil-works/pi-durable";

/** What the delivering side sends. */
export const ANSWER = defineSignal({
	name: "sigrun.test.answer",
	version: 1,
	schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
});

export let lastPark = undefined;

export default function fixture(host) {
	void host;
	const tool = defineTool({
		name: "test_wait_for_answer",
		description: "Parks until a signal arrives, then reports why it woke.",
		parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
		async execute(args, api) {
			if (api.wake === undefined) {
				lastPark = { taskId: Number(api.taskId), key: args.key };
				return {
					kind: "sleep",
					signals: [ANSWER.key(args.key)],
					checkpoint: { key: args.key, taskId: Number(api.taskId) },
				};
			}
			return { output: [{ type: "text", text: `woke:${api.wake.reason}` }] };
		},
	});
	return { extension: defineExtension({ name: "acme-signal-seam", tools: [tool] }) };
}
