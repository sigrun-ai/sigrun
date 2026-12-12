/**
 * The notice that replaces a spilled tool result: the size, the path of
 * the file holding the complete output, guidance on narrowing the next
 * call, and a budgeted head and tail excerpt.
 *
 * WHY A BUDGET. pi-durable bounds a tool result's text at 50 KiB / 2000
 * lines, and when the JOINED text is over the cap it keeps **one** text
 * item: the first for a head-retaining tool, the last for a tail-retaining
 * one. Every other hook's text part (a guard's appended warning) is a
 * separate part of that join. A notice that filled the cap on its own
 * would therefore push a later warning out of the conversation — and a
 * notice that is not the first item would lose its own path. So the size
 * of the other parts (`otherBytes`, `otherLines`) is reserved before any
 * excerpt is sized, and only the excerpts give way.
 *
 * WHAT IS PART OF THE INTERFACE. Tasks 6 and 9 parse this text:
 *
 * - The header line ends with `]`, and the size sentence
 *   (`sizeSentence(bytes, lines)`) is the last thing before it:
 *   `[Result too large for the conversation: acme/list returned 60000
 *   bytes, 1 line]`. Nothing parses the line's end; the bracket only makes
 *   the bracket opened at `[Result` close.
 * - The line after it is `SPILLED_PATH_SENTENCE` + the path with nothing
 *   after the path and **no trailing full stop** (read with
 *   `/saved at (\S+)/m`). A pathless notice omits the line entirely.
 * - The excerpts are introduced by `--- first <head> ---` and
 *   `--- last <tail> ---`, verbatim; the excerpt lines follow each marker
 *   on their own lines.
 *
 * The tool label is clamped to 120 characters, the hint to 4000 and a
 * failure reason to 200: a tool name or a hint comes from the tool's own
 * server and can be any length. The **path is never clamped** — its only
 * variable part is the operator-configured workspace root, and a clamped
 * path would name a file the model cannot open.
 */

import { boundOutput } from "@earendil-works/chord/output";
import { TOOL_OUTPUT_MAX_BYTES, TOOL_OUTPUT_MAX_LINES, measureToolOutput } from "./tool-output-limits.js";

/** What the notice reports about the result it replaced, and what to say about it. */
export interface SpillNoticeInput {
	/** The tool's name, as the model called it. */
	readonly tool: string;
	/** UTF-8 bytes of the output as the tool returned it, before redaction. */
	readonly bytes: number;
	/** Lines of the output as the tool returned it, before redaction. */
	readonly lines: number;
	/** Where the complete output was written; absent only for a pathless notice. */
	readonly path?: string;
	/** A tool-specific narrowing hint, in place of the default sentence. */
	readonly hint?: string;
	/** Whether to mention `.git/info/exclude` (once per workspace, when it is a checkout). */
	readonly gitHint?: boolean;
	/** UTF-8 bytes of the other text parts that will follow this notice (default 0). */
	readonly otherBytes?: number;
	/** Lines of the other text parts that will follow this notice (default 0). */
	readonly otherLines?: number;
}

/** The path line's fixed sentence; later tasks read the path off `/saved at (\S+)/m`. */
export const SPILLED_PATH_SENTENCE = "The complete output is saved at ";

/** The size, phrased for the header line: `60000 bytes, 1 line`. */
export const sizeSentence = (bytes: number, lines: number) =>
	`${bytes} bytes, ${lines} line${lines === 1 ? "" : "s"}`;

/** How much of the tool label survives; a name comes from a server and can be any length. */
const TOOL_LABEL_MAX = 120;
/** How much of a hint survives. */
const HINT_MAX = 4_000;
/** How much of a failure reason survives. */
const REASON_MAX = 200;

const FIRST_MARKER = "--- first <head> ---";
const LAST_MARKER = "--- last <tail> ---";
const EXCERPTS_HEADER = "Head and tail excerpts follow; they are not the complete output.";
const NO_EXCERPTS_SAVED = "No excerpts fit here; read the saved output in pages.";
const NO_EXCERPTS_UNSAVED = "No excerpts are shown here, because the output was not saved.";
const GIT_HINT = ".sigrun/ is scratch; add it to .git/info/exclude";
/**
 * The narrowing sentence a notice carries when the tool has no hint of its
 * own. `sigrun.tool-output-spill` re-exports it as `DEFAULT_SPILL_HINT`
 * rather than restating the prose here: two copies of one sentence drift.
 */
export const SAVED_GUIDANCE = "Narrow it with the tool's own filters or fields, or read the saved file in pages.";
const UNSAVED_GUIDANCE = "Narrow it with the tool's own filters or fields; the complete output is not in this conversation.";
/** Slack so a rounding unit at a boundary cannot tip the notice over the cap. */
const EXCERPT_MARGIN_BYTES = 16;
/** Below this there is no excerpt worth showing; the notice says so instead. */
const MIN_EXCERPT_BYTES = 64;

/**
 * The notice for a result spilled to `input.path`: header, path, guidance,
 * the git hint when asked, then head and tail excerpts that fit whatever
 * the header and the other text parts leave of the cap.
 */
export function buildSpillNotice(text: string, input: SpillNoticeInput): string {
	const header = savedHeader(input);
	const excerpts = excerptBudget(text, header, input);
	return excerpts === undefined ? [...header, NO_EXCERPTS_SAVED].join("\n") : excerpted(header, excerpts);
}

/**
 * The notice for a result that could NOT be written (a redaction provider
 * failed, or the write did): the same shape without the path line, a line
 * naming the reason, and — only when the caller can offer redacted text —
 * the excerpts.
 *
 * A redaction failure passes `{ excerpts: false }`: the excerpts would be
 * the unredacted output, which is the text the redaction was asked to mask.
 */
export function buildFailedSpillNotice(
	text: string,
	input: Omit<SpillNoticeInput, "path">,
	reason: string,
	options: { excerpts: boolean } = { excerpts: true },
): string {
	const header = failedHeader(input, reason);
	const excerpts = options.excerpts ? excerptBudget(text, header, input) : undefined;
	return excerpts === undefined
		? [...header, NO_EXCERPTS_UNSAVED].join("\n")
		: excerpted(header, excerpts);
}

/** Header lines of a spill that was written: line one, the path, guidance, opt-in git hint. */
function savedHeader(input: SpillNoticeInput): string[] {
	const lines = [`${headerSentence(input)}]`];
	if (input.path !== undefined) lines.push(`${SPILLED_PATH_SENTENCE}${input.path}`);
	lines.push(clampText(input.hint ?? SAVED_GUIDANCE, HINT_MAX));
	if (input.gitHint === true) lines.push(GIT_HINT);
	return lines;
}

/** Header lines of a spill that was not written: line one quotes the reason; no path, ever. */
function failedHeader(input: Omit<SpillNoticeInput, "path">, reason: string): string[] {
	const lines = [`${headerSentence(input)}. It could not be saved (${clampText(reason, REASON_MAX)}).]`];
	lines.push(clampText(input.hint ?? UNSAVED_GUIDANCE, HINT_MAX));
	if (input.gitHint === true) lines.push(GIT_HINT);
	return lines;
}

/** `[Result too large for the conversation: <tool> returned <size>` — ends with the size sentence. */
function headerSentence(input: { readonly tool: string; readonly bytes: number; readonly lines: number }): string {
	return `[Result too large for the conversation: ${clampText(input.tool, TOOL_LABEL_MAX)} returned ${sizeSentence(input.bytes, input.lines)}`;
}

interface Excerpts {
	readonly head: string;
	readonly tail: string;
}

/** The notice with its excerpt sections, each marker on its own line. */
function excerpted(header: readonly string[], excerpts: Excerpts): string {
	return [...header, EXCERPTS_HEADER, "", FIRST_MARKER, excerpts.head, LAST_MARKER, excerpts.tail].join("\n");
}

/**
 * Split what the cap has left after the header and the other text parts
 * into a head half and a tail half; `undefined` when nothing is left.
 *
 * The empty-excerpt notice is the measure: replacing an empty excerpt line
 * with `k` lines adds exactly the excerpt's bytes and `k - 1` newlines, so
 * the shares below are exact rather than estimates.
 */
function excerptBudget(
	text: string,
	header: readonly string[],
	input: { readonly otherBytes?: number; readonly otherLines?: number },
): Excerpts | undefined {
	if (text.length === 0) return undefined;
	const base = excerpted(header, { head: "", tail: "" });
	const measured = measureToolOutput(base);
	const availableBytes = TOOL_OUTPUT_MAX_BYTES - (input.otherBytes ?? 0) - measured.bytes - EXCERPT_MARGIN_BYTES;
	const availableLines = TOOL_OUTPUT_MAX_LINES - (input.otherLines ?? 0) - measured.lines;
	if (availableBytes < MIN_EXCERPT_BYTES || availableLines < 2) return undefined;
	const shareBytes = Math.floor(availableBytes / 2);
	const shareNewlines = Math.floor(availableLines / 2);
	const head = headExcerpt(text, shareBytes, shareNewlines);
	const tail = tailExcerpt(text, shareBytes, shareNewlines);
	return head === undefined || tail === undefined ? undefined : { head, tail };
}

/**
 * Whole lines from the start of `text` within a byte and a newline share.
 * A first line longer than the whole share is shown as its leading
 * characters, then `…` on its own line.
 */
function headExcerpt(text: string, maxBytes: number, maxNewlines: number): string | undefined {
	if (maxBytes <= 4) return undefined;
	const parts: string[] = [];
	let bytes = 0;
	let from = 0;
	while (parts.length === 0 || parts.length - 1 < maxNewlines) {
		const newline = text.indexOf("\n", from);
		const line = newline === -1 ? text.slice(from) : text.slice(from, newline);
		const cost = Buffer.byteLength(line, "utf8") + (parts.length === 0 ? 0 : 1);
		if (bytes + cost > maxBytes) {
			// Nothing on this line fits; a single over-long line still shows its start.
			if (parts.length === 0) return `${clampLine(line, maxBytes - 4, "head")}\n…`;
			break;
		}
		parts.push(line);
		bytes += cost;
		if (newline === -1) break;
		from = newline + 1;
	}
	return parts.length === 0 ? undefined : parts.join("\n");
}

/**
 * Whole lines from the end of `text` within a byte and a newline share,
 * reading backwards; a lone trailing newline does not open an empty last
 * line. A last line longer than the whole share is shown as `…` on its own
 * line, then its trailing characters.
 */
function tailExcerpt(text: string, maxBytes: number, maxNewlines: number): string | undefined {
	if (maxBytes <= 4) return undefined;
	// A trailing newline ends the last line rather than starting an empty one.
	let to = text.endsWith("\n") ? text.length - 1 : text.length;
	const parts: string[] = [];
	let bytes = 0;
	while (parts.length === 0 || parts.length - 1 < maxNewlines) {
		if (to < 0) break;
		const newline = to === 0 ? -1 : text.lastIndexOf("\n", to - 1);
		const line = text.slice(newline + 1, to);
		const cost = Buffer.byteLength(line, "utf8") + (parts.length === 0 ? 0 : 1);
		if (bytes + cost > maxBytes) {
			// Nothing on this line fits; a single over-long line still shows its end.
			if (parts.length === 0) return `…\n${clampLine(line, maxBytes - 4, "tail")}`;
			break;
		}
		parts.unshift(line);
		bytes += cost;
		if (newline === -1) break;
		to = newline;
	}
	return parts.length === 0 ? undefined : parts.join("\n");
}

/**
 * The first or last whole characters of one over-long line within
 * `maxBytes`, never half a UTF-8 sequence. `boundOutput` cuts on a
 * character boundary (`characterEnd`/`characterStart`), so the cut is the
 * same ruler pi-durable uses rather than a second implementation here.
 */
function clampLine(line: string, maxBytes: number, from: "head" | "tail"): string {
	if (maxBytes <= 0) return "";
	return boundOutput(line, { maxBytes, maxLines: 1, retain: from }).text;
}

/** `text` shortened to `max` characters with a trailing `…`, never splitting a surrogate pair. */
function clampText(text: string, max: number): string {
	if (text.length <= max) return text;
	let end = max - 1;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return `${text.slice(0, end)}…`;
}
