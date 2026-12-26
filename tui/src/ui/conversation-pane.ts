/**
 * The conversation pane (Task 6; restyled in C2, UI refresh): renders a
 * `ConversationViewWire`'s entries as TURNS (B1's `groupTurns`) instead
 * of raw entries — a user turn is the accent `▎` bar on every line, an
 * assistant turn is prose plus ONE collapsible activity line
 * (`▸ Thinking · 2 tools`; `▾` when open) that unfolds into the thinking
 * text and `✓ tool  preview` rows (`✗` error, `·` no result yet — the
 * wire carries no per-tool running marker, so `·` covers pending too).
 * `pi.compaction` renders the centred `── context compacted ──` divider.
 * A run that ended without an answer (`pi.live.runFailure`, pi-durable
 * 1.5.0) renders one dim `run ended: <reason>[: <detail>] · /continue
 * to resume` line under the last turn; the shared reader hides
 * user-caused endings, `nothing_to_answer`, and superseded failures.
 * The `[tool]`/`[thinking]` tags of
 * the entry-era pane are gone.
 *
 * Task 2c: an EXPANDED input (`/skill:name`, a prompt template) is one
 * entry (`sigrun.user.expanded`, `data {typed, command}`, the expanded
 * text on `model`) that groups as a USER turn — the body is the TYPED
 * command with a dim `▸ expanded from /name` chip line that folds the
 * full admitted text open/closed (closed by default).
 *
 * Focus (the C3 action layer's seam): `focusIndex` names the focused
 * turn (`undefined` = none — the ScrollView follows the end), the
 * focused turn's FIRST line carries the `surface2` background and a `›`
 * gutter marker; `lineRangeOf` reports the turn's line offsets from the
 * last render for `ScrollView.scrollTo`; `textOf`/`entryIdOf` are the
 * copy payload and wire identity of a turn.
 *
 * Mouse (additive — the pane is fully keyboard-usable): each activity
 * line is a `MouseRegion` whose left click toggles the fold; a click on
 * a turn's body sets the focus to that turn.
 *
 * The SSE contract (Task 4): every snapshot/frame is a FULL revision, so
 * {@link showView} REPLACES the rendered state wholesale. Folds and
 * focus are keyed by turn INDEX within the latest view — a replacement
 * re-derives the turns and keeps the index-based state (the action
 * layer owns re-targeting when the structure shifts).
 *
 * Unknown entry kinds render a fail-visible fallback naming the kind
 * (the webui's rule — a new server-side kind must never vanish silently).
 *
 * Error/notice lines (Task 7): the composer surfaces its immediate
 * failures as `[error]`/`[notice]` rows. They are NOT stream state, so
 * {@link showView}'s wholesale replacement preserves them (fix wave F4:
 * the shell discards them on every conversation swap via
 * {@link ConversationPane.clearNotices}).
 */

import {
	Container,
	Markdown,
	MouseRegion,
	Text,
	visibleWidth,
	type Component,
	type MarkdownTheme,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { liveRunFailure } from "@sigrun/shared/live";
import {
	activityLabel,
	entryAttachments,
	expandedUserEntry,
	groupTurns,
	typedText,
	type Turn,
} from "@sigrun/shared/turns";
import type { SurfaceTransport } from "@sigrun/shared/blocks";
import { plainTuiTheme, type TuiTheme } from "../theme.js";
import { isAuthFailureMessage, type ConversationViewWire } from "../api.js";
import { SurfaceState } from "../blocks/surface.js";
import { SurfaceView } from "../blocks/surface-view.js";
import { truncate } from "../blocks/width.js";

/** One §5 message's structural shape (B1's `TurnMessage` + content parts). */
interface MessageShape {
	readonly role: string;
	readonly content:
		| string
		| readonly {
				readonly type: string;
				readonly text?: string;
				readonly thinking?: string;
				readonly path?: string;
				readonly id?: string;
				readonly name?: string;
				readonly arguments?: unknown;
		  }[];
	readonly toolCallId?: string;	readonly toolName?: string;
	readonly isError?: boolean;
}

/** One §5 entry's structural shape (kind + optional model messages). */
export interface EntryShape {
	readonly id: number;
	readonly kind: string;
	readonly model?: readonly MessageShape[];
	/** The entry's kind-specific JSON payload — an expanded input's
	 *  `{typed, command}` (see `expandedUserEntry`). */
	readonly data?: unknown;
}

export interface ConversationPaneOptions {
	/** The token theme; defaults to the plain (identity) fallback. */
	readonly theme?: TuiTheme;
	/**
	 * U5 Task 4 (spec §8.2): the chat-block surface attach seam — one
	 * `sigrun.blocks` timeline event mounts the block's `SurfaceView`
	 * (the TUI's component host) over the transport this seam returns
	 * (the app's `ChatSurfaceHub`-backed attach). Absent, the pane
	 * renders the fail-visible placeholder (the unknown-kind rule).
	 */
	readonly attachChatTransport?: (
		conversationId: number,
		entryId: string,
	) => SurfaceTransport;
}

/**
 * The message's text: string content as-is, or its text blocks joined
 * with a blank line (the webui `messageText` rule, mirrored).
 */
function messageText(message: MessageShape): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (content === undefined) return "";
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n\n");
}

/** The message's non-text/non-thinking parts (uploads), as path markers. */
function attachmentMarkers(message: MessageShape): readonly string[] {
	const content = message.content;
	if (typeof content === "string" || content === undefined) return [];
	return content
		.filter((block) => block.type !== "text" && block.type !== "thinking")
		.map((block) => `[${block.type ?? "part"}: ${block.path ?? "?"}]`);
}

/** A turn's fallback body (an `other` kind's text), if any. */
function entryText(entry: EntryShape): string {
	return (entry.model ?? [])
		.map((message) => messageText(message))
		.filter((part) => part !== "")
		.join(" ");
}

/** A user entry's model-facing text (message texts + upload markers) — the
 *  plain-turn body, and the EXPANDED text an expanded turn's chip reveals. */
function userModelText(entry: EntryShape): string {
	const parts = (entry.model ?? []).flatMap((message) => [
		messageText(message),
		...attachmentMarkers(message),
	]);
	return parts.filter((part) => part !== "").join("\n");
}

/** The record-turn body: only the typed prose and its attachment markers. */
function recordUserText(entry: EntryShape): string {
	return [typedText(entry), ...recordAttachmentMarkers(entry)]
		.filter((part) => part !== "")
		.join("\n");
}

/** Byte sizes match the webui's attachment chips (B, then one-decimal KB/MB). */
function formatAttachmentBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Record-derived markers: one per attachment, without any admitted body. */
function recordAttachmentMarkers(entry: EntryShape): readonly string[] {
	return entryAttachments(entry).map(
		(attachment) =>
			`[attachment: ${attachment.name}${attachment.bytes === null ? "" : ` · ${formatAttachmentBytes(attachment.bytes)}`}]`,
	);
}

/** The markdown theme rides the TuiTheme's token colours. */
function markdownTheme(theme: TuiTheme): MarkdownTheme {
	return {
		heading: (text) => theme.bold(theme.fg("accent")(text)),
		link: theme.fg("accent"),
		linkUrl: theme.dim,
		code: theme.fg("code"),
		codeBlock: theme.fg("code"),
		codeBlockBorder: theme.fg("border"),
		quote: theme.italic,
		quoteBorder: theme.fg("border"),
		hr: theme.fg("border"),
		listBullet: theme.fg("accent"),
		bold: theme.bold,
		italic: theme.italic,
		strikethrough: (text) => text,
		underline: (text) => text,
	};
}

/** Clamp and centre a divider line by DISPLAY width (CJK/emoji-safe). */
function dividerLine(theme: TuiTheme, label: string): Component {
	return new (class implements Component {
		render(width: number): string[] {
			if (width <= 0) return [""];
			const line = truncate(label, width);
			const pad = Math.max(
				0,
				Math.floor((width - visibleWidth(line)) / 2),
			);
			return [theme.dim(`${" ".repeat(pad)}${line}`)];
		}
		invalidate(): void {}
	})();
}

/** Pad/centre the compaction divider to the render width. */
function compactionLine(theme: TuiTheme): Component {
	return dividerLine(theme, "── context compacted ──");
}

/** One composer-surfaced line: `error` for failures, `notice` for outcomes. */
interface PaneNotice {
	readonly kind: "error" | "notice";
	readonly text: string;
}

function noticeComponent(notice: PaneNotice): Component {
	return new Text(`[${notice.kind}] ${notice.text}`, 0, 0);
}

/** The notice backlog cap (fix wave A5 — most recent win). */
const MAX_NOTICES = 10;

/**
 * A one-line render slot whose text is painted by the owner each frame
 * (pi-tui's `Text` drops whitespace-only text and caches by content —
 * neither fits a line whose text changes under a `MouseRegion`).
 */
class RenderSlot implements Component {
	paint: (width: number) => string = () => "";
	render(width: number): string[] {
		return [this.paint(width)];
	}
	invalidate(): void {}
}

/** The folded note row's summary (spec §8.3): collapsed to this line;
 *  opening the turn's fold reveals the note text beneath it. */
export const NOTE_SUMMARY = "UI changes sent to the agent";

/** The blocks entry's title from its payload (the answer chip's label). */
function blocksTitleOf(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const title = (data as { readonly title?: unknown }).title;
	return typeof title === "string" && title !== "" ? title : undefined;
}

/** The answer entry's block entry id (spec §8.4's `data.entryId`). */
function answerEntryIdOf(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const entryId = (data as { readonly entryId?: unknown }).entryId;
	return typeof entryId === "string" && entryId !== "" ? entryId : undefined;
}

/** The blank separator between turns. */
const TURN_GAP = 1;

/** One mounted turn: its components plus the recorded line span. */
interface MountedTurn {
	/** The turn's first line index from the last render (incl. marker). */
	start: number;
	/** The first line index AFTER the turn (the next turn's gap line). */
	end: number;
	/** Components belonging to the turn, in render order. */
	readonly components: readonly Component[];
	/** Lines each component contributed at the last render. */
	readonly heights: number[];
}

export class ConversationPane implements Component {
	readonly #container = new Container();
	readonly #theme: TuiTheme;
	readonly #markdownTheme: MarkdownTheme;
	/** The chat-block attach seam (U5 Task 4; absent = placeholder). */
	readonly #attachChatTransport:
		| ((conversationId: number, entryId: string) => SurfaceTransport)
		| undefined;
	readonly #notices: PaneNotice[] = [];
	/** The notices' mounted components, aligned with `#notices`. */
	readonly #noticeComponents: Component[] = [];

	#turns: readonly Turn<EntryShape>[] = [];
	/** Deleted-conversations Task 4: the app sets this from the RAW list
	 *  row (re-checked per sidebar refresh and on conversation swap);
	 *  the dim line renders under the last turn until restored. */
	#deleted = false;
	/** The latest view's `run ended:` line (stream state — recomputed on
	 *  every `showView`, unlike the composer-owned notices). */
	#runFailureLine: string | undefined;
	/** The open view's conversation id (the chat-block attach's address). */
	#conversationId = 0;
	/** The mounted chat-block surface states, keyed by entry id
	 *  (`<conversationId>:<entryId>`). Every rebuild REUSES the state
	 *  (one `load`, one hub subscription per block); states are disposed
	 *  on conversation swap and when the block's event leaves the view
	 *  (a fork rewound the transcript). Without this, every stream frame
	 *  remounted a fresh state and subscription and never disposed the
	 *  old one — N frames = N stale subscriptions fanning out refetches. */
	readonly #surfaceStates = new Map<string, SurfaceState>();
	/** The surface keys `#mountTurn` mounted during the in-flight
	 *  `#rebuild` (undefined outside a rebuild) — the prune in `#rebuild`
	 *  disposes every cached state NOT in this set. */
	#mountKeysSeen: Set<string> | undefined;
	#focus: number | undefined;
	/** Fold state by turn index (assistant turns only fold). */
	readonly #open = new Set<number>();
	/** Line spans from the last render, aligned with `#turns`. */
	#ranges: { start: number; end: number }[] = [];
	/** The mounted turn records, aligned with `#turns`. */
	#mounted: MountedTurn[] = [];

	constructor(options?: ConversationPaneOptions) {
		this.#theme = options?.theme ?? plainTuiTheme();
		this.#markdownTheme = markdownTheme(this.#theme);
		this.#attachChatTransport = options?.attachChatTransport;
	}

	/** The current view's turns (B1 grouping), in render order. */
	turns(): readonly Turn<EntryShape>[] {
		return this.#turns;
	}


	/** The focused turn index; `undefined` = none (follow the end). */
	get focusIndex(): number | undefined {
		return this.#focus;
	}

	/** Focus a turn (or clear with `undefined`); repaints the marker. */
	setFocus(index: number | undefined): void {
		if (index !== undefined && (index < 0 || index >= this.#turns.length)) {
			return;
		}
		if (index === this.#focus) return;
		this.#focus = index;
		this.#container.invalidate();
	}

	/** Open/close an assistant turn's activity fold — or an expanded user
	 *  turn's chip disclosure (Task 2c: the full admitted text hides behind
	 *  the `expanded from /name` line, same fold state, same seam). */
	toggleFold(index: number): void {
		const turn = this.#turns[index];
		if (turn === undefined) return;
		const foldable =
			turn.kind === "assistant" ||
			(turn.kind === "user" && expandedUserEntry(turn.entry) !== undefined);
		if (!foldable) return;
		if (this.#open.has(index)) {
			this.#open.delete(index);
		} else {
			this.#open.add(index);
		}
		this.#rebuild();
	}

	/**
	 * The turn's line offsets from the last render (for
	 * `ScrollView.scrollTo`): `start` is the turn's first line, `end` the
	 * first line after it. Undefined before a render or out of range.
	 */
	lineRangeOf(index: number): { start: number; end: number } | undefined {
		return this.#ranges[index];
	}

	/** The turn's markdown source (the copy payload). */
	textOf(index: number): string {
		const turn = this.#turns[index];
		if (turn === undefined) return "";
		switch (turn.kind) {
			case "user": {
				// An expanded turn copies the TYPED command (what the user
				// wrote — re-submitting it re-expands server-side).
				const expanded = expandedUserEntry(turn.entry);
				if (expanded !== undefined) return expanded.typed;
				// sigrun.user copies the typed prose ALONE — the record's
				// inline markers are a render-only artifact (re-submitting
				// them as prose would leak them back into the transcript).
				return turn.entry.kind === "sigrun.user"
					? typedText(turn.entry)
					: userModelText(turn.entry);
			}
			case "assistant":
				return turn.text;
			case "mark":
				return turn.label;
			case "other":
				return entryText(turn.entry);
		}
	}

	/** The workspace paths of a user turn's non-error attachments (A1:
	 *  the Edit carry's payload — what a re-send must re-attach). []
	 *  for non-user turns, unknown indices, or attachments whose delivery
	 *  failed (those never reached the workspace). */
	attachmentsOf(index: number): readonly string[] {
		const turn = this.#turns[index];
		if (turn === undefined || turn.kind !== "user") return [];
		return entryAttachments(turn.entry)
			.filter((attachment) => attachment.delivery !== "error")
			.map((attachment) => attachment.path);
	}

	/** The turn's wire identity: the user entry id / assistant lastEntryId. */
	entryIdOf(index: number): number {
		const turn = this.#turns[index];
		if (turn === undefined) return -1;
		switch (turn.kind) {
			case "user":
				return turn.entry.id;
			case "assistant":
				return turn.lastEntryId;
			case "mark":
				return turn.entry.id;
			case "other":
				return turn.entry.id;
		}
	}

	/**
	 * Replace the pane with the projection of `wire` (the SSE rule: a full
	 * revision replaces; a reconnect's snapshot subsumes missed frames).
	 * Composer notices are not stream state: they re-render after the
	 * turns.
	 */
	showView(wire: ConversationViewWire): void {
		const conversationId = wire.conversation.id;
		if (conversationId !== this.#conversationId) {
			// Conversation swap: dispose every surface state (unsubscribe +
			// cancel timers) — a stale state would keep refetching the OLD
			// conversation's block on every hub event.
			for (const state of this.#surfaceStates.values()) state.dispose();
			this.#surfaceStates.clear();
		}
		this.#conversationId = conversationId;
		this.#turns = groupTurns(wire.entries as readonly EntryShape[]);
		const runFailure = liveRunFailure(wire);
		this.#runFailureLine =
			runFailure === undefined
				? undefined
				: `run ended: ${runFailure.reason}${runFailure.detail ? `: ${runFailure.detail}` : ""} · /continue to resume`;
		if (this.#focus !== undefined && this.#focus >= this.#turns.length) {
			this.#focus = undefined;
		}
		this.#rebuild();
	}

	/** Dispose every mounted chat-block surface state (the shell calls
	 *  this on teardown — the pane never leaves a hub subscription or an
	 *  action timer behind). */
	dispose(): void {
		for (const state of this.#surfaceStates.values()) state.dispose();
		this.#surfaceStates.clear();
	}

	/** The cached surface state for a blocks entry id (test/debug seam —
	 *  the turn components dispatch through their own closures). */
	surfaceStateFor(entryId: number): SurfaceState | undefined {
		return this.#surfaceStates.get(`${this.#conversationId}:${entryId}`);
	}

	/** Append an `[error]` line (a failed composer action's surface). */
	showError(text: string): void {
		this.#appendNotice({ kind: "error", text });
	}

	/** Deleted-conversations Task 4: show (or clear) the dim deleted
	 *  line. The app drives it from the raw list rows, never the view
	 *  stream (which carries no meta). */
	setDeleted(deleted: boolean): void {
		if (deleted === this.#deleted) return;
		this.#deleted = deleted;
		this.#rebuild();
	}

	/** Append a `[notice]` line (an outcome, e.g. an abort that settled). */
	showNotice(text: string): void {
		this.#appendNotice({ kind: "notice", text });
	}

	/**
	 * Discard all composer-surfaced lines (fix wave F4): the shell calls
	 * this on every conversation swap so a stale error never renders in
	 * the new conversation. The AUTH FAILURE notice is exempt (polish
	 * task 12): a revoked credential is process state, not conversation
	 * state — the swap must not silently drop the one line that explains
	 * why everything is failing.
	 */
	clearNotices(): void {
		if (this.#notices.length === 0) return;
		const kept: PaneNotice[] = [];
		const keptComponents: Component[] = [];
		for (let index = 0; index < this.#notices.length; index++) {
			const notice = this.#notices[index];
			if (notice === undefined) continue;
			if (isAuthFailureMessage(notice.text)) {
				kept.push(notice);
				const component = this.#noticeComponents[index];
				if (component !== undefined) keptComponents.push(component);
				continue;
			}
			const component = this.#noticeComponents[index];
			if (component !== undefined) this.#container.removeChild(component);
		}
		this.#notices.length = 0;
		this.#notices.push(...kept);
		this.#noticeComponents.length = 0;
		this.#noticeComponents.push(...keptComponents);
		this.#container.invalidate();
	}

	#appendNotice(notice: PaneNotice): void {
		// The auth failure is process-wide (a revoked token makes EVERY
		// stream 401 at once): dedupe it to one line regardless of kind,
		// and never let the backlog cap evict it — it is the only notice
		// that tells the operator why everything stopped working.
		if (isAuthFailureMessage(notice.text)) {
			const index = this.#notices.findIndex(
				(existing) => existing.text === notice.text,
			);
			if (index >= 0) {
				// Not a plain no-op skip: the splice-and-remount REPLACES the
				// stored notice and its component so the rendered kind
				// refreshes when the dup arrives via the other channel
				// (notice vs error — e.g. the events watcher after the
				// conversation watch already posted).
				this.#notices.splice(index, 1, notice);
				const component = this.#noticeComponents.splice(
					index,
					1,
					noticeComponent(notice),
				)[0];
				if (component !== undefined) {
					this.#container.removeChild(component);
					// Re-append: the dup is rare and the auth line is the last
					// thing added on both failure paths anyway — position drift
					// is cosmetic and the #rebuild path re-mounts in order.
					this.#container.addChild(this.#noticeComponents[index]!);
				}
				this.#container.invalidate();
				return;
			}
		}
		this.#notices.push(notice);
		const component = noticeComponent(notice);
		this.#noticeComponents.push(component);
		this.#container.addChild(component);
		while (this.#notices.length > MAX_NOTICES) {
			const evictIndex = this.#notices.findIndex(
				(existing) => !isAuthFailureMessage(existing.text),
			);
			if (evictIndex < 0) break;
			this.#notices.splice(evictIndex, 1);
			const oldest = this.#noticeComponents.splice(evictIndex, 1)[0];
			if (oldest === undefined) break;
			this.#container.removeChild(oldest);
		}
		this.#container.invalidate();
	}

	/** Rebuild the container from the current turns + folds + notices. */
	#rebuild(): void {
		this.#container.clear();
		this.#noticeComponents.length = 0;
		this.#mountKeysSeen = new Set<string>();
		this.#mounted = this.#turns.map((turn, index) =>
			this.#mountTurn(turn, index),
		);
		// Prune states whose block left the view (a fork rewound the
		// transcript): an orphaned state would keep its live hub
		// subscription + action timers forever. `#mountTurn` records the
		// keys it mounted this pass in `#mountKeysSeen`.
		const seen = this.#mountKeysSeen;
		if (seen !== undefined) {
			for (const [key, state] of this.#surfaceStates) {
				if (!seen.has(key)) {
					state.dispose();
					this.#surfaceStates.delete(key);
				}
			}
			this.#mountKeysSeen = undefined;
		}
		for (const mounted of this.#mounted) {
			for (const component of mounted.components) {
				this.#container.addChild(component);
			}
			this.#container.addChild(new RenderSlot()); // turn gap
		}
		// The run-failure line rides UNDER the last turn (a stream-derived
		// line, not a composer notice — `showView`'s replacement owns it).
		if (this.#runFailureLine !== undefined) {
			this.#container.addChild(
				new Text(this.#theme.dim(this.#runFailureLine), 0, 0),
			);
		}
		// The deleted dim line (deleted-conversations Task 4) rides under
		// the transcript, above the composer notices — verbatim copy from
		// the plan's Global Constraints.
		if (this.#deleted) {
			this.#container.addChild(
				new Text(
					this.#theme.dim(
						"this conversation is deleted · /restore to restore it",
					),
					0,
					0,
				),
			);
		}
		for (const notice of this.#notices) {
			const component = noticeComponent(notice);
			this.#noticeComponents.push(component);
			this.#container.addChild(component);
		}
		this.#container.invalidate();
	}

	/** Project one turn into its components (mouse regions included). */
	#mountTurn(turn: Turn<EntryShape>, index: number): MountedTurn {
		const components: Component[] = [];
		const focusThis = (): TuiMouseEventResult => {
			this.setFocus(index);
			return { handled: true };
		};
		const body = (component: Component): Component =>
			new MouseRegion(component, (event) =>
				event.type === "click" && event.button === "left"
					? focusThis()
					: undefined,
			);
		switch (turn.kind) {
			case "user": {
				const expanded = expandedUserEntry(turn.entry);
				if (expanded !== undefined) {
					// The expanded turn (Task 2c): the TYPED command is the body
					// (the accent bar still marks it a user turn); a dim chip line
					// folds the full admitted text — closed by default, or
					// `/skill:greet hej` would dump the whole skill body.
					components.push(
						body(new Markdown(expanded.typed, 0, 0, this.#markdownTheme)),
					);
					// A1/A2: an expanded turn's attachments render as record
					// markers under the typed body — the expanded chip discloses
					// the admitted text, but the marker row is what tells the
					// user a file was sent alongside the command.
					for (const marker of recordAttachmentMarkers(turn.entry)) {
						components.push(body(new Markdown(marker, 0, 0, this.#markdownTheme)));
					}
					const slot = new RenderSlot();
					slot.paint = () =>
						this.#theme.dim(
							`${this.#open.has(index) ? "▾" : "▸"} expanded from /${expanded.command ?? "…"}`,
						);
					components.push(
						new MouseRegion(slot, (event) => {
							if (event.type === "click" && event.button === "left") {
								this.toggleFold(index);
								return { handled: true };
							}
							return undefined;
						}),
					);
					if (this.#open.has(index)) {
						for (const line of userModelText(turn.entry).split("\n")) {
							components.push(
								new Text(this.#theme.dim(line), 0, 0),
							);
						}
					}
					break;
				}
				// The plain-user body: the typed prose + the record attachment
				// markers (markers are RENDER-only — textOf is the copy/edit
				// payload and must NOT carry them, A1/A2).
				const text =
					turn.entry.kind === "sigrun.user"
						? recordUserText(turn.entry)
						: userModelText(turn.entry);
				if (text !== "") {
					components.push(body(new Markdown(text, 0, 0, this.#markdownTheme)));
				}
				// U5 Task 4 (spec §8.4): a block answer is a user turn whose
				// chip names the surface it answered (`from <title>` — the
				// `sigrun.blocks` entry's title, else its entry id).
				if (turn.entry.kind === "sigrun.blocks.answer") {
					const answerEntryId = answerEntryIdOf(turn.entry.data);
					const title = this.#turns
						.map((candidate) =>
							candidate.kind === "assistant"
								? candidate.entries.find(
										(entry) =>
											entry.kind === "sigrun.blocks" &&
											String(entry.id) === answerEntryId,
									)
								: undefined,
						)
						.map((entry) =>
							entry === undefined ? undefined : blocksTitleOf(entry.data),
						)
						.find((candidate) => candidate !== undefined);
					components.push(
						new Text(
							this.#theme.dim(
								`from ${title ?? `entry ${answerEntryId ?? "?"}`}`,
							),
							0,
							0,
						),
					);
				}
				break;
			}
			case "assistant": {
				if (turn.text.trim() !== "") {
					components.push(
						body(new Markdown(turn.text, 0, 0, this.#markdownTheme)),
					);
				}
				// U5 Task 4: the chat-block surfaces render INLINE, OUTSIDE
				// the folded activity line (the surface is the turn's visible
				// artifact, never hidden behind the fold). Each mounts a
				// SurfaceView over the attach seam's transport (the hub's
				// onChanged refreshes it when another viewer edits the block).
				for (const event of turn.timeline) {
					if (event.kind !== "blocks") continue;
				const attach = this.#attachChatTransport;
				const key = `${this.#conversationId}:${event.entryId}`;
				// Reuse the cached state across rebuilds; create + load once.
				let state = this.#surfaceStates.get(key);
				if (state !== undefined) this.#mountKeysSeen?.add(key);
				if (state === undefined && attach !== undefined) {
					const fresh = new SurfaceState(
						attach(this.#conversationId, String(event.entryId)),
					);
					void fresh.load();
					fresh.onChange(() => {
						// Surface rejections/toasts as pane notices (the chat
						// pane owns no toast surface of its own).
						for (const notice of fresh.consumeNotices()) {
							this.#appendNotice({ kind: "error", text: notice });
						}
						this.#container.invalidate();
					});
					this.#surfaceStates.set(key, fresh);
					this.#mountKeysSeen?.add(key);
					state = fresh;
				}
				if (attach === undefined) {
						components.push(
							new Text(
								this.#theme.dim(
									`[blocks entry ${event.entryId} — no chat transport]`,
								),
								0,
								0,
							),
						);
						continue;
					}
					// Narrowed above (state === undefined implies attach was too).
					components.push(
						new SurfaceView(state as SurfaceState, {
							theme: this.#theme,
							unicode: true,
						}),
					);
				}
				const notes = turn.timeline.filter((event) => event.kind === "note");
				const label = activityLabel(turn);
				const summaryParts = [
					...(label === "" ? [] : [label]),
					...(notes.length > 0
						? [
								notes.length === 1
									? NOTE_SUMMARY
									: `${notes.length}× ${NOTE_SUMMARY}`,
							]
						: []),
				];
				if (summaryParts.length > 0) {
					// The slot renders one line; the fold marker + label are
					// painted per frame (the fold state changes after mount, and
					// a Text's content cache would pin the stale marker).
					const slot = new RenderSlot();
					slot.paint = () =>
						this.#theme.dim(
							`${this.#open.has(index) ? "▾" : "▸"} ${summaryParts.join(" · ")}`,
						);
					components.push(
						new MouseRegion(slot, (event) => {
							if (event.type === "click" && event.button === "left") {
								this.toggleFold(index);
								return { handled: true };
							}
							return undefined;
						}),
					);
					if (this.#open.has(index)) {
						for (const thinking of turn.thinking) {
							if (thinking.trim() === "") continue;
							components.push(
								new Text(this.#theme.dim(this.#theme.italic(thinking)), 0, 0),
							);
						}
						for (const tool of turn.tools) {
							const glyph = tool.isError
								? "✗"
								: tool.resultEntryId === undefined
									? "·"
									: "✓";
							const preview =
								tool.preview === "" ? "" : `  ${tool.preview}`;
							const row = `${glyph} ${tool.name}${preview}`;
							components.push(
								new Text(
									tool.isError ? this.#theme.fg("muted")(row) : row,
									0,
									0,
								),
							);
						}
						// The note texts ride the SAME fold (the note row's
						// disclosure): opening the fold reveals the notes
						// the turn admitted, in timeline order.
						for (const event of turn.timeline) {
							if (event.kind !== "note") continue;
							const entry = turn.entries.find(
								(candidate) => candidate.id === event.entryId,
							);
							const text =
								entry === undefined ? "" : entryText(entry);
							for (const line of text.split("\n")) {
								if (line.trim() === "") continue;
								components.push(
									new Text(this.#theme.dim(line), 0, 0),
								);
							}
						}
					}
				}
				break;
			}
			case "mark": {
				components.push(dividerLine(this.#theme, `── ${turn.label} ──`));
				break;
			}
			case "other": {
				if (turn.entry.kind === "pi.compaction") {
					components.push(compactionLine(this.#theme));
					break;
				}
				const text = entryText(turn.entry);
				if (turn.entry.kind === "pi.system") {
					if (text !== "") components.push(new Text(text, 0, 0));
				} else {
					// Fail visible (the webui rule): name the kind plus any text.
					const suffix = text === "" ? "" : ` — ${text}`;
					components.push(
						new Text(
							`unsupported entry kind: ${turn.entry.kind}${suffix}`,
							0,
							0,
						),
					);
				}
				break;
			}
		}
		return { start: 0, end: 0, components, heights: [] };
	}

	render(width: number): string[] {
		const lines = [...this.#container.render(width)];
		this.#recordRanges(lines, width);
		return this.#decorate(lines, width);
	}

	/**
	 * Record each turn's line span from the render: every turn is followed
	 * by one blank gap line (see `#rebuild`), so heights + TURN_GAP walk
	 * the offsets deterministically.
	 */
	#recordRanges(_lines: string[], width: number): void {
		const ranges: { start: number; end: number }[] = [];
		let offset = 0;
		for (const mounted of this.#mounted) {
			let height = 0;
			mounted.heights.length = 0;
			for (const component of mounted.components) {
				const componentHeight = component.render(width).length;
				mounted.heights.push(componentHeight);
				height += componentHeight;
			}
			mounted.start = offset;
			mounted.end = offset + height;
			ranges.push({ start: mounted.start, end: mounted.end });
			offset += height + TURN_GAP;
		}
		this.#ranges = ranges;
	}

	/**
	 * Apply the focus + user-bar chrome: the focused turn's FIRST line
	 * gets the `surface2` background and the `›` gutter marker; every line
	 * of a user turn carries the accent `▎` bar. The two are independent —
	 * a focused user turn's first line composes `› ▎ …` on surface2.
	 */
	#decorate(lines: string[], width: number): string[] {
		const out = [...lines];
		for (const [index, mounted] of this.#mounted.entries()) {
			const turn = this.#turns[index];
			if (turn === undefined) continue;
			const focused = index === this.#focus;
			const bar =
				turn.kind === "user"
					? `${this.#theme.fg("accent")("▎")} `
					: "";
			for (let line = mounted.start; line < mounted.end; line++) {
				const original = out[line] ?? "";
				if (line === mounted.start && focused) {
					const marked = `› ${bar}${original}`;
					out[line] = this.#theme.bg("surface2")(
						marked + " ".repeat(Math.max(0, width - marked.length)),
					);
				} else if (turn.kind === "user") {
					out[line] = `${bar}${original}`;
				} else if (focused) {
					out[line] = `  ${original}`;
				}
			}
		}
		return out;
	}

	invalidate(): void {
		this.#container.invalidate();
	}
}
