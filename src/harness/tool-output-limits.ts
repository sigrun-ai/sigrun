/**
 * The tool-output cap: how big a tool result may be before the harness
 * starts dropping bytes from it.
 *
 * pi-durable bounds a tool result's model-visible `output` with its
 * `OutputBuffer`, whose defaults are `50 * 1024` UTF-8 bytes and `2000`
 * lines — whichever is hit first. `sigrun.tool-output-spill` must decide,
 * from inside an `afterTool` hook, whether a result the tool just produced
 * would lose bytes, because that is exactly the condition where spilling
 * the full text to a file preserves something the model would otherwise
 * never see.
 *
 * pi-durable does not export those two literals, so sigrun restates them
 * here and pins the restatement against pi-durable's installed
 * `dist/truncate.js` (`test/tool-output-limits.test.ts`). The measurement
 * itself is NOT restated: `exceedsToolOutput` defers to
 * `boundOutput` from `@earendil-works/chord/output`, the same ruler
 * `truncate.js` and `OutputBuffer` use, so sigrun can never hold a second
 * opinion about what "over the cap" means.
 */

import { boundOutput } from "@earendil-works/chord/output";

/** The byte limit on a tool result's model-visible text; pi-durable's `DEFAULT_MAX_BYTES`. */
export const TOOL_OUTPUT_MAX_BYTES = 50 * 1024;

/** The line limit on a tool result's model-visible text; pi-durable's `DEFAULT_MAX_LINES`. */
export const TOOL_OUTPUT_MAX_LINES = 2000;

/**
 * Measure `text` the way pi-durable's `truncate.js` does: UTF-8 bytes, and
 * lines with a trailing newline not counted as opening another (so `"abc"`
 * is one line and `"a\nb\n"` is two).
 */
export function measureToolOutput(text: string): { bytes: number; lines: number } {
	// `Buffer.byteLength` counts a lone surrogate as its escaped UTF-8 form,
	// three bytes — the same as chord's `utf8ByteLength` and `TextEncoder`.
	const bytes = Buffer.byteLength(text, "utf8");
	if (text.length === 0) return { bytes, lines: 0 };
	const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
	return { bytes, lines };
}

/**
 * Whether the harness would drop bytes from `text` under the cap — i.e.
 * whether it is over the byte limit or over the line limit. Answered by
 * pi-durable's own bounder so the two cannot disagree.
 */
export function exceedsToolOutput(text: string): boolean {
	return (
		boundOutput(text, {
			maxBytes: TOOL_OUTPUT_MAX_BYTES,
			maxLines: TOOL_OUTPUT_MAX_LINES,
			retain: "head",
		}).droppedBytes > 0
	);
}
