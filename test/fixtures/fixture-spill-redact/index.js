/**
 * Test-fixture extension package (tool output spill, Task 4): ONE
 * extension that contributes both halves the spill proof needs — a tool
 * whose single text part is as large as the call asks for (no
 * `outputLimits`, so the cap is what bounds it) and a provider of the
 * published hook `sigrun.redact-text`.
 *
 * It lives ON DISK because boot loads extra extensions through
 * `extensionEntries` by URL: an object built inside a test cannot be
 * injected that way. A test imports this module to read what it
 * recorded (`redactCalls`) and to choose what the hook returns
 * (`setMaskedText`) — the loader and the test import the SAME file
 * URL, so there is one module instance (the fixture-memory pattern).
 *
 * Plain JavaScript so `import(specifier)` resolves it directly.
 * Contract: the default export is a factory returning
 * `{ extension, publishedHooks }`.
 */

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";

/** Every call of THIS provider's `sigrun.redact-text`: `{text, tool}`. */
export const redactCalls = [];

/** What the hook returns; tests set it. */
let maskedText = "MASKED-BY-PROVIDER";

/** Clear the records (tests own their fixtures' state). */
export function resetFixtureSpill() {
	redactCalls.length = 0;
}

/** Choose the text the hook hands back to the spill. */
export function setMaskedText(text) {
	maskedText = text;
}

export default function createFixtureSpillRedact(host) {
	// The host is passed ONLY to factories that declare a parameter
	// (sigrun's factory-host rule). Optional-chained so this fixture still
	// loads on a core that predates the seam.
	host.spillHints?.set("fixture-big-result", "Use `limit` to page through results.");
	const tool = defineTool({
		name: "fixture-big-result",
		description: "Test fixture: returns `bytes` characters as one text part.",
		parameters: Type.Object({ bytes: Type.Integer() }),
		async execute(args) {
			// Deliberately unbounded: no `outputLimits`, so pi-durable's own
			// cap is the only thing standing between this and the model.
			return { output: [{ type: "text", text: "x".repeat(args.bytes) }] };
		},
	});
	return {
		extension: defineExtension({
			name: "fixture-spill-redact",
			tools: [tool],
		}),
		publishedHooks: [
			{
				name: "sigrun.redact-text",
				description: "echo back the configured masking text (fixture provider)",
				input: Type.Object({ text: Type.String(), tool: Type.String() }),
				output: Type.Object({ text: Type.String() }),
				async run(payload) {
					redactCalls.push({ text: payload.text, tool: payload.tool });
					return { text: maskedText };
				},
			},
		],
	};
}
