/**
 * Tool output spill: the cap constants and the ruler that decides "over it".
 *
 * pi-durable bounds a tool result's `output` with `OutputBuffer`, whose
 * default limits are `50 * 1024` bytes and `2000` lines. sigrun has to
 * decide, in an `afterTool` hook, whether the harness would drop bytes from
 * a result — and the answer must be pi-durable's, not a second opinion.
 * pi-durable does not export those literals, so sigrun restates them here
 * and pins them against pi-durable's own `dist/truncate.js`: if a future
 * pi-durable changes the cap, this file fails instead of letting sigrun
 * spill at the wrong threshold.
 *
 * `exceedsToolOutput` is implemented with `boundOutput` from
 * `@earendil-works/chord/output` — the same ruler pi-durable's
 * `truncate.js` and `OutputBuffer` use.
 */

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { boundOutput } from "@earendil-works/chord/output";
import {
	TOOL_OUTPUT_MAX_BYTES,
	TOOL_OUTPUT_MAX_LINES,
	exceedsToolOutput,
	measureToolOutput,
} from "../src/harness/tool-output-limits.js";

const require = createRequire(import.meta.url);
const piDurableTruncate = () =>
	readFileSync(
		require
			.resolve("@earendil-works/pi-durable/package.json")
			.replace(/package\.json$/, "dist/truncate.js"),
		"utf8",
	);

test("the constants equal the literals pi-durable ships", () => {
	// Read pi-durable's OWN file: comparing sigrun's constant to itself proves nothing.
	expect(piDurableTruncate()).toMatch(/DEFAULT_MAX_BYTES = 50 \* 1024/);
	expect(piDurableTruncate()).toMatch(/DEFAULT_MAX_LINES = 2000/);
	expect(TOOL_OUTPUT_MAX_BYTES).toBe(50 * 1024);
	expect(TOOL_OUTPUT_MAX_LINES).toBe(2000);
});

test("measure counts UTF-8 bytes and lines the way truncate.js does", () => {
	expect(measureToolOutput("abc")).toEqual({ bytes: 3, lines: 1 });
	expect(measureToolOutput("a\nb\n")).toEqual({ bytes: 4, lines: 2 }); // a trailing newline is not a new line
	expect(measureToolOutput("é")).toEqual({ bytes: 2, lines: 1 });
});

test("exceeds agrees with pi-durable's own bounder on either limit", () => {
	const justUnderBytes = "a".repeat(TOOL_OUTPUT_MAX_BYTES);
	const overBytes = justUnderBytes + "a";
	const overLines = Array(TOOL_OUTPUT_MAX_LINES + 1)
		.fill("x")
		.join("\n");
	const underLines = Array(TOOL_OUTPUT_MAX_LINES).fill("x").join("\n");
	for (const [text, expected] of [
		[justUnderBytes, false],
		[overBytes, true],
		[overLines, true],
		[underLines, false],
	] as const) {
		const limits = {
			maxBytes: TOOL_OUTPUT_MAX_BYTES,
			maxLines: TOOL_OUTPUT_MAX_LINES,
			retain: "head" as const,
		};
		// The ruler the harness applies AFTER the hook chain: a result it drops bytes from is one the hook must spill.
		expect(boundOutput(text, limits).droppedBytes > 0).toBe(expected);
		expect(exceedsToolOutput(text)).toBe(expected);
	}
});
