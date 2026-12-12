/**
 * Chunked redaction for the tool-output spill.
 *
 * The published-hook registry refuses any payload or result whose
 * `JSON.stringify(...).length` exceeds `PUBLISHED_HOOK_MAX_BYTES`
 * (1,048,576 characters, measured AFTER escaping). A spilled result is
 * routinely larger than that, so the text is redacted a chunk of whole
 * lines at a time and the chunks are joined with a newline: no overlap,
 * and each chunk handed to the provider once.
 *
 * WHY THE CHUNK IS SIZED ON WHOLE LINES AND NEVER INSIDE A BLOCK. A
 * private-key block is a multi-line secret: a chunk cut between the block's
 * `BEGIN` and `END` marker lines would show the provider a fragment that no
 * pattern matches, and the model would read the surviving half verbatim.
 * So a split that would land inside a block is extended past the block's
 * `END` line, however far that runs past the target — the seam is
 * all-or-nothing about blocks; the channel cap is checked separately,
 * before the call, and refuses rather than sending a partial block.
 *
 * WHY THE PLANNER TAKES A `toolLength`. The payload is
 * `JSON.stringify({ text, tool })`, so the serialized size depends on the
 * tool name too. `redactInChunks` plans with a fixed, generous 120
 * characters for it; a real tool name can only make a planned chunk
 * smaller, so a chunk that fits the target in planning fits the channel.
 *
 * WHY THE NEWLINE COSTS TWO. The JSON payload escapes every newline as
 * `\n`, which is two characters. Counting it as one under-plans a
 * line-dense payload by about a factor of two and sends a chunk over the
 * cap. The test `line-dense output` pins this: 600,000 near-empty lines
 * plan as ONE over-cap chunk under the one-character count.
 *
 * The marker strings below are assembled at runtime on purpose. pi-warden's
 * redactor treats a literal private-key marker in any text as a live secret
 * and replaces it — a source file containing the literal arrives masked.
 */

import type { ConversationId } from "@earendil-works/pi-durable";
import type { PublishedHookResult } from "../extension.js";
import { PUBLISHED_HOOK_MAX_BYTES } from "./published-hooks.js";

/** The published hook a redaction provider publishes (the warden, or any extension). */
export const REDACT_TEXT_HOOK = "sigrun.redact-text";

/** The chunked call's seam: the shape of a registry `call` bound to `REDACT_TEXT_HOOK`. */
export type RedactText = (
	payload: { text: string; tool: string },
	opts: { conversationId: ConversationId },
) => Promise<PublishedHookResult>;

/**
 * The serialized size a chunk is planned to stay under. Set below the
 * registry's cap so planning has headroom: the cap is checked again on the
 * exact payload before each call, and a chunk still over it is refused.
 */
export const REDACT_CHUNK_TARGET = 768 * 1024;

/** A chunk of `lines`: the half-open range `[first, endLine)`. */
interface RedactChunk {
	readonly first: number;
	readonly endLine: number;
}

/** The characters reserved for the tool name while planning. */
const PLANNED_TOOL_LENGTH = 120;

/**
 * The marker's fixed parts, assembled at runtime so that no literal marker
 * lands in this source file: pi-warden's redactor masks one wherever it
 * finds it, including in the file that names it.
 */
const DASHES = "-".repeat(5);
const BEGIN_WORD = ["BE", "GIN"].join("");
const END_WORD = ["E", "ND"].join("");
const KEY_WORD = ["PRIVATE", " ", "KEY"].join("");

/** A `BEGIN` marker line: dashes, the verb, then the key label pi-warden's own pattern accepts. */
const isBegin = (line: string) =>
	line.startsWith(DASHES + BEGIN_WORD + " ") && line.includes(KEY_WORD) && !line.includes(END_WORD);

/** An `END` marker line. */
const isEnd = (line: string) =>
	line.startsWith(DASHES + END_WORD + " ") && line.includes(KEY_WORD);

/**
 * Where each block's `END` line sits, by the 0-based index of its `BEGIN`
 * line. A `BEGIN` with no `END` after it is not a block and gets no entry.
 * Built once per plan from the lines it is given.
 */
function blockEnds(lines: readonly string[]): Map<number, number> {
	const ends = new Map<number, number>();
	let open: number | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		if (isBegin(line)) {
			// A second BEGIN without an END in between: the earlier one was not a block.
			open = i;
		} else if (isEnd(line) && open !== undefined) {
			ends.set(open, i);
			open = undefined;
		}
	}
	return ends;
}

/**
 * Plan the chunks `redactInChunks` will send: half-open line ranges that
 * each fit `target` once serialized, except where a block forces the end
 * past it. Every chunk holds at least one line, so a chunk whose first
 * line alone is over the target is still emitted (the caller refuses it
 * against the channel cap rather than looping forever).
 */
export function planRedactChunks(
	lines: string[],
	toolLength: number,
	target: number = REDACT_CHUNK_TARGET,
): RedactChunk[] {
	// The `{text,tool}` wrapper plus an empty text: everything but the lines themselves.
	const wrapper = JSON.stringify({ text: "", tool: "x".repeat(toolLength) }).length;
	const ends = blockEnds(lines);
	const chunks: RedactChunk[] = [];
	let first = 0;

	while (first < lines.length) {
		let endLine = first;
		let used = wrapper;
		while (endLine < lines.length) {
			// The line's own escaped body, then the newline that follows it (escaped as two characters).
			const cost = JSON.stringify(lines[endLine] as string).length - 2 + 2;
			if (endLine > first && used + cost > target) break;
			used += cost;
			endLine++;
			// A line that does not fit alone is kept anyway: one line per chunk, at minimum.
			if (endLine - first === 1 && used > target) break;
		}

		// Never end inside a block: extend past the `END` of any block opened in this chunk.
		for (let opened = first; opened < endLine; opened++) {
			const closes = ends.get(opened);
			if (closes !== undefined && closes >= endLine) endLine = closes + 1;
		}

		chunks.push({ first, endLine });
		first = endLine;
	}

	return chunks;
}

/**
 * Redact `text` in planned chunks and join the results with a newline.
 *
 * `absent` (no provider installed) keeps the chunk's own text; `ok` with a
 * string `value.text` uses the returned text; anything else fails the whole
 * redaction, because a half-redacted spill is worse than none. A failure's
 * reason NAMES the provider: it is quoted in the model's notice and in the
 * operator's once-per-reason warning, and neither is actionable without it.
 *
 * `masked` says whether a provider answered at all: `false` means every chunk
 * came back `absent`, so the returned text is the input unchanged and nothing
 * masked it anywhere. The caller needs that distinction because it decides
 * whether text the hook re-emits BESIDE the spill may be emitted verbatim, or
 * must be put through this same call first.
 */
export async function redactInChunks(
	text: string,
	tool: string,
	conversationId: ConversationId,
	redact: RedactText,
): Promise<
	{ ok: true; text: string; chunks: number; masked: boolean } | { ok: false; reason: string }
> {
	const lines = text.split("\n");
	const chunks = planRedactChunks(lines, PLANNED_TOOL_LENGTH);
	const redacted: string[] = [];
	// A provider answered any chunk: the text is the provider's output, not the input.
	let masked = false;

	for (const chunk of chunks) {
		const chunkText = lines.slice(chunk.first, chunk.endLine).join("\n");
		// Checked BEFORE the call: the registry would reject the payload, and a
		// single line that cannot be split is a refusal, not a hang.
		const size = JSON.stringify({ text: chunkText, tool }).length;
		if (size > PUBLISHED_HOOK_MAX_BYTES) {
			return {
				ok: false,
				reason: `a ${size}-character chunk is too large for the redaction channel (cap ${PUBLISHED_HOOK_MAX_BYTES})`,
			};
		}

		const result = await redact({ text: chunkText, tool }, { conversationId });
		if (result.status === "absent") {
			redacted.push(chunkText);
			continue;
		}
		if (result.status === "ok" && typeof (result.value as { text?: unknown } | null)?.text === "string") {
			masked = true;
			redacted.push((result.value as { text: string }).text);
			continue;
		}
		// The provider is NAMED in every failure: the notice reports the reason,
		// and an operator cannot fix a broken redactor they cannot identify.
		// (`PublishedHookResult` carries `provider` on all three non-absent
		// branches; dropping it made a fail-closed spill anonymous.)
		if (result.status === "ok") {
			return {
				ok: false,
				reason: `redaction provider ${result.provider} ok: returned no text`,
			};
		}
		if (result.status === "failed") {
			return {
				ok: false,
				reason: `redaction provider ${result.provider} failed: ${result.reason}: ${result.error}`,
			};
		}
		const errors = result.errors.map((e) => `${e.path || "(root)"} ${e.message}`).join("; ");
		return { ok: false, reason: `redaction provider ${result.provider} rejected: ${errors}` };
	}

	return { ok: true, text: redacted.join("\n"), chunks: chunks.length, masked };
}
