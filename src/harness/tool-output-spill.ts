/**
 * `sigrun.tool-output-spill` — the hook that turns a silently cut tool
 * result into a file the model can read.
 *
 * WHY IT EXISTS. pi-durable bounds a tool result's model-visible text at
 * 50 KiB / 2000 lines, keeping one text item and dropping the rest with a
 * generic diagnostic. A big result (a torrent list, an MCP crawl) is
 * therefore half-read by the model and half destroyed. The hook writes the
 * complete text — redacted — into the owner's workspace and replaces the
 * model-visible text with a notice naming the file.
 *
 * THE FOUR RULES THIS FILE EXISTS TO KEEP.
 *
 * 1. THE PAYLOAD IS THE JOIN OF EVERY TEXT PART, with `""` — the same join
 *    pi-durable measures when it bounds a result. `@sigrun/ext-mcp` maps
 *    every MCP content block to its own text part, so a first-part-only
 *    payload would lose every later block. Nothing at the hook can tell a
 *    tool's second block from a guard's appended warning (they have the
 *    same shape), so after replacing the text with the notice the hook
 *    re-appends every text part after the first: a multi-block result
 *    appears twice (file and conversation), which is the accepted cost of
 *    never losing tool text. **When a redaction provider answered, those
 *    parts are re-appended REDACTED, and when redaction failed they are not
 *    re-appended at all**: the parts are the same text the provider was
 *    asked to mask, so re-appending them raw would print beside the notice
 *    exactly what the notice was built to keep out. With no provider
 *    (`absent`) nothing masked the payload either, so verbatim is not a
 *    regression. Non-text parts (images) keep their place in the output.
 *
 *    **Limit, stated rather than hidden:** the payload is the join, so the
 *    file's redaction saw a multi-line secret whole; each re-appended part
 *    is redacted on its own, where a block that BEGAN in an earlier part
 *    has no `BEGIN` line and the provider's pair-anchored rule cannot
 *    match. Such a block is masked in the file and not in that part. That
 *    is still better than raw-beside-the-notice, and dropping the
 *    re-append whenever anything was masked would lose the guard-warning
 *    legibility the re-append exists for.
 *
 * 2. EXCERPTS COME FROM THE REDACTED TEXT, AND ONLY WHEN REDACTION
 *    SUCCEEDED. A redaction failure means there is no safe text to
 *    excerpt: head and tail of the payload would print, in the very case
 *    the fail-closed rule exists for, the text a provider just refused or
 *    failed to mask. A failure AFTER redaction (no workspace, no
 *    environment, a refused write) keeps the excerpts, because that text
 *    was accepted as safe to show.
 *
 * 3. THE HOOK NEVER THROWS. pi-durable silently swallows a throwing hook's
 *    effect, which would delete the fallback too, so the whole body is
 *    wrapped and any error takes the failed-spill path. A second failure
 *    (inside the failed path itself) passes the result through untouched:
 *    there is nowhere left to go, and returning is better than rejecting.
 *
 * 4. `bytes` AND `lines` DESCRIBE THE RESULT AS THE TOOL RETURNED IT, not
 *    the redacted size — they say how much the model was not shown.
 *
 * A FAILED SPILL IS VISIBLE TO THE OPERATOR, ONCE PER DISTINCT REASON. The
 * model gets the failed notice; the server process additionally warns, so a
 * permanently broken redaction provider (one that throws on every call, or
 * returns the wrong shape) cannot disable the feature for every large result
 * with nothing an operator would ever see. The Set is closure-owned, per
 * installed extension, exactly like `gitHinted` in boot and
 * `surfacesUnavailableLogged` in `seam-host.ts`: two boots in one process do
 * not share it, and the second, real install of this extension starts clean.
 * Deduplication is on the reason string — the same broken provider fails every
 * tool the same way, and a warning per tool per call would bury the one that
 * matters — with the spill's per-call file name folded out of the key: a write
 * failure carries the environment's message, which embeds `spill-<uuid>.txt`,
 * and a new id per call would warn on every call for one persistent permission
 * problem. A distinct provider failure still has a distinct key.
 *
 * REDACTION IS ASKED FOR, NOT ASSUMED. The text goes through the published
 * hook `sigrun.redact-text` (provided by the warden, or by any extension,
 * or by nobody) before it is written, in line-based chunks — the registry
 * caps a payload at 1 MiB of escaped JSON, and a spilled result routinely
 * exceeds that. `absent` writes the text unchanged (nothing was masking
 * it either); anything else fails the spill and nothing is written.
 * Hook ORDER cannot deliver this, which is why it is a call: the spill is
 * installed at boot, ahead of a loader-installed provider, and there is no
 * marker on a result a provider already masked.
 *
 * THE WRITE IS THE JAILED USER'S. It goes through the conversation's own
 * `ExecutionEnv` (never `node:fs` in the server process), so the file lands
 * inside the jail with the agent's identity; see `tool-output-spill-store.ts`
 * for the unpredictable-name mitigation and the folder check.
 */

import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	hook,
	ToolTask,
	type ConversationId,
	type Extension,
	type HookApi,
	type ToolExecutionResult,
	type ToolHookCall,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { exceedsToolOutput, measureToolOutput } from "./tool-output-limits.js";
import { buildFailedSpillNotice, buildSpillNotice, SAVED_GUIDANCE } from "./tool-output-notice.js";
import { redactInChunks, type RedactText } from "./tool-output-redact.js";
import type { SpillWriter } from "./tool-output-spill-store.js";

/** The spill extension's registered name; also the caller name it uses on the redaction seam. */
export const TOOL_OUTPUT_SPILL_EXTENSION = "sigrun.tool-output-spill";

/**
 * The narrowing sentence a notice carries when the tool has no hint of its
 * own. Re-exported from the notice builder, which is where the prose lives:
 * a second copy of one sentence drifts.
 */
export const DEFAULT_SPILL_HINT = SAVED_GUIDANCE;

/**
 * Tools that already handle their own overflow, and must not be wrapped a
 * second time. `codemode` spills its own script output at 4 MiB. `read`
 * bounds itself to 50.0 KB and carries its own path and `sed` hint; it
 * cannot cross the cap at hook time (the bytes observed over it included
 * pi-durable's diagnostics, appended after the hooks run), so it is here as
 * a guard: should its own bound ever move, the spill must not truncate
 * already-truncated text a second time. `bash` needs no entry — its
 * retained tail is bounded inside `execute` — but anything added must be
 * listed here too.
 */
export const TOOLS_WITH_OWN_SPILL: readonly string[] = ["codemode", "read"];

/**
 * The per-tool narrowing hints extensions register through
 * `host.spillHints`. One global map keyed by tool name: a hint is a
 * sentence about a tool, not about a user.
 */
export interface SpillHints {
	get(tool: string): string | undefined;
	set(tool: string, text: string): void;
}

/** An empty hint table; `set` replaces any earlier text for the same tool. */
export function createSpillHints(): SpillHints {
	const hints = new Map<string, string>();
	return {
		get(tool) {
			return hints.get(tool);
		},
		set(tool, text) {
			hints.set(tool, text);
		},
	};
}

/**
 * What the hook needs from boot: the writer, the hint table, the redaction
 * seam, and the two per-conversation lookups (owner's workspace, jailed
 * environment). Everything is injected — the hook owns no global state and
 * no store access, so it is testable without a harness.
 */
export interface SpillHookDeps {
	readonly writer: SpillWriter;
	readonly hints: SpillHints;
	readonly redact: RedactText;
	readonly envFor: (api: HookApi, context: Context) => Promise<ExecutionEnv | undefined>;
	readonly workspaceFor: (api: HookApi, context: Context) => Promise<string | undefined>;
	readonly gitHintNeeded: (workspace: string) => boolean;
}

/** One content item of a tool result's model-visible output. */
type ContentPart = NonNullable<ToolExecutionResult["output"]>[number];

/** A text part's text, as the join pi-durable takes needs it. */
const textOf = (part: ContentPart): string => (part.type === "text" ? part.text : "");

/** Whether a runtime part is a text part (a bare string output is normalised into one). */
function isTextPart(part: ContentPart): part is Extract<ContentPart, { type: "text" }> {
	return part.type === "text";
}

/** The output as a list of parts: a bare string at runtime is one text part. */
function partsOf(output: ToolExecutionResult["output"]): readonly ContentPart[] {
	if (output === undefined) return [];
	const raw: unknown = output;
	if (typeof raw === "string") return [{ type: "text", text: raw }];
	return Array.isArray(raw) ? (raw as ContentPart[]) : [];
}

/** The payload, the parts that follow the notice, and the output's original part order. */
interface NormalisedOutput {
	/** Every text part joined with `""`: what pi-durable measures and bounds. */
	readonly payload: string;
	/** Text parts after the first, as the tool returned them; see `redactedLaterParts`. */
	readonly later: readonly string[];
	/** Every part, in the order the tool returned them: non-text parts keep their place. */
	readonly parts: readonly ContentPart[];
}

/** `undefined` means "nothing to spill": no output, or no text in it at all. */
function normaliseOutput(output: ToolExecutionResult["output"]): NormalisedOutput | undefined {
	const parts = partsOf(output);
	const texts = parts.filter(isTextPart).map(textOf);
	if (texts.length === 0) return undefined;
	return {
		payload: texts.join(""),
		later: texts.slice(1),
		parts,
	};
}

/**
 * The size of the parts that will follow the notice, so the notice's own
 * budget reserves it: pi-durable bounds the JOIN of the emitted parts and
 * keeps one text item, so a notice that filled the cap would push a guard's
 * warning out of the conversation.
 */
function measureOthers(later: readonly string[]): { otherBytes: number; otherLines: number } {
	if (later.length === 0) return { otherBytes: 0, otherLines: 0 };
	const joined = measureToolOutput(later.join(""));
	return { otherBytes: joined.bytes, otherLines: joined.lines };
}

/** A thrown value's message, safe to put in a clamped notice line. */
function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The dedupe key for the operator's warning: the reason with the spill's
 * per-call file name folded out. A write failure carries the environment's
 * message, which embeds `spill-<uuid>.txt`; keyed on the raw string, one
 * persistent permission problem would warn on every call. Provider failures
 * name the provider and no uuid, so they keep warning once per distinct
 * reason.
 */
function warnKey(reason: string): string {
	return reason.replace(/spill-[0-9a-fA-F-]+\.txt/g, "spill-<id>.txt");
}

/**
 * The text parts to re-append after the notice, already safe to show.
 *
 * `masked` is what `redactInChunks` reported for the payload: `true` means a
 * provider answered, so the later parts are the same text it was asked to
 * mask and each one goes through the same chunked redaction. `false` means
 * every chunk came back `absent` — nothing masked the payload either, so
 * verbatim is not a regression and costs no call. A failure here is a
 * redaction failure: the caller fails the spill, writes nothing, and
 * re-appends nothing.
 */
async function redactedLaterParts(
	later: readonly string[],
	masked: boolean,
	tool: string,
	conversationId: ConversationId,
	redact: RedactText,
): Promise<{ ok: true; texts: readonly string[] } | { ok: false; reason: string }> {
	if (!masked) return { ok: true, texts: later };
	const texts: string[] = [];
	for (const text of later) {
		// Each part is no larger than the payload, so this cannot plan chunks
		// differently or trip the channel check the payload already passed.
		const chunked = await redactInChunks(text, tool, conversationId, redact);
		if (!chunked.ok) return { ok: false, reason: chunked.reason };
		texts.push(chunked.text);
	}
	return { ok: true, texts };
}

/**
 * The extension: one `pi.tool` `afterTool` hook, no tools, no sections, no
 * prompt bytes.
 */
export function createToolOutputSpillExtension(deps: SpillHookDeps): Extension {
	// Reasons already warned about, one entry per distinct string. Closure-owned
	// (never module state), so each installed instance — and each boot in one
	// process — warns on its own failures.
	const failedReasonsWarned = new Set<string>();
	return defineExtension({
		name: TOOL_OUTPUT_SPILL_EXTENSION,
		hooks: [
			hook(ToolTask, {
				afterTool(
					call: ToolHookCall,
					result: ToolExecutionResult,
					api: HookApi,
					context: Context,
				): Promise<ToolExecutionResult | undefined> {
					return spill(call, result, api, context, deps, failedReasonsWarned);
				},
			}),
		],
	});
}

/**
 * Replace every text part with the notice and keep everything else where it
 * was: the notice sits at the FIRST text part's position, so a non-text part
 * before the text stays before the notice and one after it stays after
 * (spec section 1, step 6: images "stay in place"). `later` is the text parts
 * after the first, already redacted (or verbatim under `absent`); they follow
 * the notice, and are empty when redaction failed.
 */
function replaced(
	result: ToolExecutionResult,
	normalised: NormalisedOutput,
	notice: string,
	later: readonly string[],
): ToolExecutionResult {
	// `normaliseOutput` returns undefined without a text part, so `first` is a
	// real index here; -1 is handled so the shape cannot silently change.
	const first = normalised.parts.findIndex(isTextPart);
	const before = first === -1 ? [] : normalised.parts.slice(0, first);
	const after = first === -1 ? normalised.parts : normalised.parts.slice(first + 1);
	return {
		...result,
		output: [
			...before,
			{ type: "text", text: notice },
			// Text parts are replaced by the one notice above, never emitted twice.
			...after.filter((part) => !isTextPart(part)),
			...later.map((text) => ({ type: "text" as const, text })),
		],
	};
}

/**
 * One call, end to end: skip, measure, redact, resolve, write, replace —
 * and on any error the failed-spill path, so the promise never rejects.
 */
async function spill(
	call: ToolHookCall,
	result: ToolExecutionResult,
	api: HookApi,
	context: Context,
	deps: SpillHookDeps,
	failedReasonsWarned: Set<string>,
): Promise<ToolExecutionResult | undefined> {
	// Rule 2: set only once redaction has returned its text. Until then a
	// failure has no safe text to excerpt from, and the failed notice must
	// not print head and tail of the payload.
	let redactionSucceeded = false;
	let redactedText: string | undefined;
	let normalised: NormalisedOutput | undefined;
	let measured = { bytes: 0, lines: 0 };
	let others = { otherBytes: 0, otherLines: 0 };
	// The text parts after the first, as they will be re-appended: verbatim
	// when nothing masked the payload, the provider's own text when it did.
	// Empty after a failure, so a failed spill re-appends nothing.
	let laterParts: readonly string[] = [];

	const failed = (reason: string): ToolExecutionResult | undefined => {
		if (normalised === undefined) return undefined;
		// The model gets the notice; the operator gets this, once per distinct
		// reason. A provider that fails on every call would otherwise be silent
		// in exactly the place a human could fix it. Keyed on the reason with
		// the per-call file name folded out, so one persistent write problem
		// warns once rather than on every call.
		const key = warnKey(reason);
		if (!failedReasonsWarned.has(key)) {
			failedReasonsWarned.add(key);
			console.warn(`tool-output-spill: ${call.name}: ${reason}`);
		}
		// `redactedText` is assigned ONLY once redaction returned its text, so
		// `?? ""` and the flag below agree by construction: no redacted text
		// means no excerpts, and the input text is then never read.
		const notice = buildFailedSpillNotice(
			redactedText ?? "",
			{
				tool: call.name,
				bytes: measured.bytes,
				lines: measured.lines,
				// The tool's own hint survives the failure; without one the
				// notice falls back to its "not saved" sentence, never to
				// advice about reading a file that is not there.
				hint: deps.hints.get(call.name),
				...others,
			},
			reason,
			{ excerpts: redactionSucceeded },
		);
		return replaced(result, normalised, notice, laterParts);
	};

	try {
		if (TOOLS_WITH_OWN_SPILL.includes(call.name)) return undefined;
		normalised = normaliseOutput(result.output);
		if (normalised === undefined) return undefined;
		// Rule 4: the honest size, taken from the result as the tool returned
		// it — before redaction and before any replacement.
		measured = measureToolOutput(normalised.payload);
		if (!exceedsToolOutput(normalised.payload)) return undefined;

		const chunked = await redactInChunks(normalised.payload, call.name, api.conversationId, deps.redact);
		// Anything but `ok`/`absent` is a failed spill: writing it unredacted
		// would do the harm the provider exists to prevent.
		if (!chunked.ok) return failed(chunked.reason);

		// The later text parts are the same text the provider was asked to
		// mask. Nothing is re-appended until they too are safe: with no
		// provider (`absent`) verbatim costs no call; with one, each part goes
		// through the same chunked redaction; and a failure here fails the
		// spill, so nothing but the notice reaches the conversation.
		const reAdded = await redactedLaterParts(normalised.later, chunked.masked, call.name, api.conversationId, deps.redact);
		if (!reAdded.ok) return failed(reAdded.reason);
		laterParts = reAdded.texts;
		// Only once EVERY redaction has returned its text may the notice excerpt:
		// a failure anywhere in step 3 is a redaction failure, and those carry no
		// excerpts (spec section 1, step 8). Assigned together so the flag and the
		// text cannot disagree.
		redactedText = chunked.text;
		redactionSucceeded = true;
		// Budget the notice against what is ACTUALLY re-appended — the redacted
		// parts — so a provider that shortens text does not shrink the excerpts
		// for nothing, and one that lengthens it cannot overrun the cap.
		others = measureOthers(laterParts);

		const workspace = await deps.workspaceFor(api, context);
		if (workspace === undefined) return failed("the conversation has no workspace");
		const env = await deps.envFor(api, context);
		if (env === undefined) return failed("the conversation has no execution environment");

		const written = await deps.writer.write(
			chunked.text,
			{
				tool: call.name,
				callId: call.id,
				conversationId: String(api.conversationId),
				workspace,
				env,
			},
			context,
		);
		if (!written.ok) return failed(written.reason);

		const notice = buildSpillNotice(chunked.text, {
			tool: call.name,
			bytes: measured.bytes,
			lines: measured.lines,
			path: written.path,
			// No default here: the notice builder fills its own when this is
			// undefined, so the sentence lives in exactly one place.
			hint: deps.hints.get(call.name),
			gitHint: deps.gitHintNeeded(workspace),
			...others,
		});
		return replaced(result, normalised, notice, laterParts);
	} catch (error) {
		// Rule 3: a throw here (from a dependency, or from the notice
		// builder) becomes the failed notice. The redaction flag decides
		// whether it may excerpt.
		try {
			return failed(`the spill failed: ${reasonOf(error)}`);
		} catch {
			// The failed path itself broke. Passing the result through is the
			// only option left that cannot reject a promise pi-durable is
			// waiting on; the text is then bounded exactly as it was before
			// this feature existed.
			return undefined;
		}
	}
}
