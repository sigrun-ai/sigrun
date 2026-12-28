/**
 * The interaction seam (spec: docs/approval-ux-seams.md; the block
 * mapping: UI-blocks design §9.1): core-owned, channel-neutral records for "this conversation is
 * waiting on a human decision", written by extensions through the host
 * context and answered by channels through one generic route.
 *
 * SPLIT (build-and-webui Task 1): the canonical TYPE declarations live in
 * the `@sigrun/shared` package (`shared/src/interactions.ts` — the records
 * ride the §5 wire as-is, so the shapes ARE the channel contract);
 * this module owns the docs, validation, and index RUNTIME, importing the
 * types (type-only — no runtime dependency on the built package).
 *
 * Layering (strict envelope / block-tree body / opaque details):
 *
 * - envelope: kind, callId, status, timestamps, answer — load-bearing for
 *   joining tool slots and lifecycle arbitration. Strictly validated.
 * - body: a block tree (placement `interaction` — a root `form` whose
 *   submit is the answer). Validated with `validateTree`; legacy-shaped
 *   bodies FAIL with paths (ruling 16 — no compatibility layer).
 * - details: opaque extension-owned JSON. Never interpreted.
 *
 * Answer transport: the generic route commits `answer` into the record.
 * First-answer-wins is enforced INSIDE the commit (the mutation line
 * serializes commits), mirroring the gated-doc-family pattern.
 * Resolution semantics (what allow/deny mean) stay extension-owned: the
 * extension reads the record through `api.snapshot` in its own poll loop.
 *
 * Enumerability: pi-durable's conversation view mounts only its five
 * built-in docs (dist/harness/view.js `MOUNTED`), and family docs are
 * excluded even there, so pending interactions need an index. The
 * `InteractionsIndexDoc` (session singleton) lists pending callIds per
 * conversation; every seed/answer/expire commit maintains it. Channels
 * read the list route, which snapshots the index and then the records.
 */

import { defineDoc, defineDocFamily, defineSignal } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	ConversationDocFamilyToken,
	ConversationId,
	Harness,
	JsonObject,
	Tx,
} from "@earendil-works/pi-durable";
import type {
	InteractionAnswer,
	InteractionRecord,
} from "@sigrun/shared/interactions";
import { validateTree } from "../blocks/validate.js";

export type {
	InteractionAnswer,
	InteractionRecord,
	InteractionStatus,
} from "@sigrun/shared/interactions";

/**
 * The stored record's `body`: the JSON mirror of `@sigrun/shared`'s
 * `Tree`. Identical at runtime — `validateInteraction` gates every write
 * through `validateTree` — but expressed structurally, because the wire
 * type's `body?: Tree` carries block interfaces (no implicit index
 * signature) and cannot satisfy pi-durable's `T extends JsonObject`
 * doc-family constraint.
 */
export type StoredTree = { readonly v: number; readonly root: JsonObject };

/**
 * The interaction record as the doc family stores it: the public wire
 * record with `body` mirrored (see `StoredTree`). Readers cast back to
 * `InteractionRecord` through {@link asInteractionRecord} — one spelling
 * of the cast, at one place.
 */
export type StoredInteractionRecord = Omit<InteractionRecord, "body"> & {
	readonly body?: StoredTree;
};

/**
 * Narrow a stored record to the public wire record. SAFETY: the two
 * shapes are identical at runtime — a stored body passed `validateTree`
 * (placement `interaction`) at write time, and a validated tree IS the
 * JSON the mirror describes; the cast only restores the type-level
 * naming `JsonObject`-erasure removed.
 */
export function asInteractionRecord(
	value: Readonly<StoredInteractionRecord>,
): Readonly<InteractionRecord> {
	// SAFETY: see the doc comment — the mirror differs only in the erased
	// body's structural naming; a validated tree is that JSON.
	return value as unknown as Readonly<InteractionRecord>;
}

/**
 * Widen the public wire record to the stored shape (the seed path's
 * `Object.assign` input). SAFETY: same runtime shape as
 * `asInteractionRecord` — the body was validated as a tree moments
 * before this cast in `validateInteraction`.
 */
export function asStoredInteractionRecord(
	value: Readonly<InteractionRecord>,
): Readonly<StoredInteractionRecord> {
	// SAFETY: see the doc comment — the mirror differs only in the erased
	// body's structural naming; a validated tree is that JSON.
	return value as unknown as Readonly<StoredInteractionRecord>;
}

/**
 * The signal a settling interaction delivers to the task that parked on it.
 *
 * A tool seeds a record with its own `parkedTaskId` and parks; whoever settles
 * the record delivers THIS signal under the callId, which wakes that task. The
 * value is deliberately thin — the callId and the terminal status — because the
 * woken tool must re-read its own record: a signal says "look again", never
 * "here is the answer". That keeps one authority (the record) instead of two.
 *
 * `version` is the value shape's, not the record's: a later change to what a
 * wake carries needs a new version here, never a silent reinterpretation.
 */
export const INTERACTION_SETTLED_SIGNAL_NAME = "sigrun.interaction.settled";

export const InteractionSettled = defineSignal({
	name: INTERACTION_SETTLED_SIGNAL_NAME,
	version: 1,
	schema: {
		type: "object",
		properties: {
			callId: { type: "string" },
			status: { type: "string" },
		},
		required: ["callId", "status"],
	},
});

/** The interaction record doc family: one record per callId, per conversation. */
export const InteractionDoc: ConversationDocFamilyToken<
	StoredInteractionRecord,
	string
> = defineDocFamily<StoredInteractionRecord, string>({
	kind: "sigrun.interaction",
	version: 1,
	scope: "conversation",
	checkpointWhen: () => false,
	history: "latest",
	fork: "current",
	family: true,
	initial: (callId: string) => ({
		kind: "",
		callId,
		status: "pending",
		createdAt: 0,
	}),
});

/**
 * The pending index (session singleton): conversationId -> pending callIds.
 * Maintained by the same commits that seed/answer records; the list route
 * snapshots this instead of scanning storage (family enumeration is not
 * exposed through Harness, and the conversation view mounts no extension
 * docs).
 */
export type InteractionsIndex = {
	/** Pending callIds keyed by conversationId (numeric string). */
	readonly pending: Record<string, string[]>;
}

export const InteractionsIndexDoc = defineDoc<InteractionsIndex>({
	kind: "sigrun.interactions.index",
	version: 1,
	scope: "session",
	checkpointWhen: () => false,
	initial: () => ({ pending: {} }),
});

/**
 * The queued human-message ledger (conversation singleton): when a human's
 * message is admitted while a conversation is busy (status "queued"), it
 * is recorded here keyed by submissionId. `seedInteraction` consults this
 * before committing a declinable record, so a question seeded after the
 * human's message is immediately declined. The record lives only while the
 * submission is queued; once placed or settled the entry is dropped by
 * `seedInteraction`'s commit, keeping the doc small.
 */
export type QueuedHumanInputs = {
	/** submissionId (numeric string) -> the submitting user, when known. */
	readonly byId: Record<string, { readonly user?: string }>;
};

export const QueuedHumanInputsDoc = defineDoc<QueuedHumanInputs>({
	kind: "sigrun.interactions.queued-human-inputs",
	version: 1,
	scope: "conversation",
	checkpointWhen: () => false,
	history: "latest",
	fork: "current",
	initial: () => ({ byId: {} }),
});

/** Terminal statuses: answering one of these is a no-op (first wins).
 * Exported for the event bus (W3 Task 4): the `interaction.pending` /
 * `interaction.settled` host-event split derives from the SAME set — one
 * definition, never two. */
export const TERMINAL: ReadonlySet<string> = new Set([
	"answered",
	"skipped",
	"expired",
	"cancelled",
]);

/**
 * Structural validation of one interaction record: the envelope's own
 * checks, then the body tree through `validateTree({placement:
 * "interaction"})`. Returns the error text (with the tree paths) or null.
 */
export function validateInteraction(value: unknown): string | null {
	if (typeof value !== "object" || value === null) {
		return "interaction record must be an object";
	}
	const r = value as Record<string, unknown>;
	if (typeof r.kind !== "string" || r.kind.length === 0) {
		return "kind must be a non-empty string";
	}
	if (typeof r.callId !== "string" || r.callId.length === 0) {
		return "callId must be a non-empty string";
	}
	if (typeof r.status !== "string" || !TERMINAL.has(r.status)) {
		if (r.status !== "pending") return `unknown status ${String(r.status)}`;
	}
	if (typeof r.createdAt !== "number") {
		return "createdAt must be a number";
	}
	if (r.expiresAt !== undefined && typeof r.expiresAt !== "number") {
		return "expiresAt must be a number";
	}
	if (r.settledAt !== undefined && typeof r.settledAt !== "number") {
		return "settledAt must be a number";
	}
	if (r.answer !== undefined) {
		const problem = validateAnswer(r.answer);
		if (problem !== null) return problem;
	}
	if (r.answeredBy !== undefined && r.answeredBy !== "human" && r.answeredBy !== "extension") {
		return "answeredBy must be 'human' or 'extension'";
	}
	if (r.declinable !== undefined && r.declinable !== true) {
		return "declinable must be true when present";
	}
	if (r.declinedVia !== undefined && r.declinedVia !== "button" && r.declinedVia !== "message") {
		return "declinedVia must be 'button' or 'message'";
	}
	if (
		r.parkedTaskId !== undefined &&
		(typeof r.parkedTaskId !== "number" || !Number.isInteger(r.parkedTaskId) || r.parkedTaskId < 1)
	) {
		return "parkedTaskId must be a positive integer when present";
	}
	if (r.body !== undefined) {
		// Ruling 16 (no compatibility layer): legacy-shaped bodies (objects
		// keyed text/options/fields/diff rather than {v, root}) fail HERE,
		// with the path — a tree is {v, root}.
		const result = validateTree(r.body, { placement: "interaction" });
		if (!result.ok) {
			const first = result.errors[0];
			if (first === undefined) return "body must be a block tree";
			// The tree-relative path joins the record's field ("body.root…")
			// so the error names where the record is wrong, not just the tree.
			return `body is not a valid interaction tree: body.${first.path} ${first.message}`;
		}
	}
	return null;
}

/**
 * An answer is `{values}` ONLY (ruling 20): every field's value under its
 * name. The legacy `{ids, text}` (and the string/number/boolean-only
 * `values`) are rejected — no compatibility layer.
 */
export function validateAnswer(value: unknown): string | null {
	if (typeof value !== "object" || value === null) {
		return "answer must be an object";
	}
	const a = value as Record<string, unknown>;
	const known = new Set(["values"]);
	const unknownKey = Object.keys(a).find((k) => !known.has(k));
	if (unknownKey !== undefined) {
		return `answer.${unknownKey} is not a valid field (an answer is {values})`;
	}
	if (a.values === undefined) {
		return "answer.values is required";
	}
	if (typeof a.values !== "object" || a.values === null || Array.isArray(a.values)) {
		return "answer.values must be an object";
	}
	return null;
}

/**
 * Add one conversation's pending callIds to the index (inside the caller's
 * commit; the draft is tracked, so mutation is the write).
 */
export function indexPending(
	draft: { pending: Record<string, readonly string[]> },
	conversationId: ConversationId,
	callId: string,
): void {
	const key = String(conversationId);
	const current = draft.pending[key] ?? [];
	if (!current.includes(callId)) {
		draft.pending[key] = [...current, callId];
	}
}

/**
 * Wake the task parked on a record that just became terminal.
 *
 * Call this AFTER the settling commit resolves, never inside it: the signal is
 * its own commit (`harness.signal()`), and a wake that landed before the record
 * was durable could run the tool against a record that still said pending. The
 * order is what makes the record authoritative — the woken tool re-reads it.
 *
 * Failures are NOT propagated: settling an interaction must succeed even when
 * the waiter is gone (a restart, a cancelled turn, an older seed with no
 * `parkedTaskId`). A `closed`/`not_found` answer means exactly that, and the
 * caller has nothing to do about it.
 */
export async function wakeParked(
	harness: {
		signal(
			taskId: never,
			token: typeof InteractionSettled,
			key: string,
			value: { callId: string; status: string },
			context: Context,
		): Promise<unknown>;
	},
	record: { readonly parkedTaskId?: number; readonly callId: string; readonly status: string },
	context: Context,
): Promise<void> {
	if (record.parkedTaskId === undefined) return;
	try {
		await harness.signal(
			record.parkedTaskId as never,
			InteractionSettled,
			record.callId,
			{ callId: record.callId, status: record.status },
			context,
		);
	} catch (error) {
		console.warn(
			`interactions: waking the task parked on ${record.callId} failed: ${String(error)}`,
		);
	}
}

/** Remove one conversation's callId from the index (idempotent). */
export function indexSettled(
	draft: { pending: Record<string, readonly string[]> },
	conversationId: ConversationId,
	callId: string,
): void {
	const key = String(conversationId);
	const current = draft.pending[key];
	if (current === undefined) return;
	const next = current.filter((id) => id !== callId);
	if (next.length === 0) {
		const { [key]: _drop, ...rest } = draft.pending;
		draft.pending = rest;
	} else if (next.length !== current.length) {
		draft.pending[key] = next;
	}
}

/** A JSON value that is structurally valid in an answer's `values`. */
function isJsonValue(value: unknown): boolean {
	if (value === null) return true;
	const t = typeof value;
	if (t === "string" || t === "number" || t === "boolean") return true;
	if (t !== "object") return false;
	if (Array.isArray(value)) return value.every(isJsonValue);
	for (const child of Object.values(value as Record<string, unknown>)) {
		if (!isJsonValue(child)) return false;
	}
	return true;
}

/**
 * The literal that replaces a `secret` field's value in every STORED answer
 * (Review Focus 4, U6 Task 2): the stored record, every HTTP read, and the
 * wire only ever carry this marker. The extension receives the true value
 * exactly once, transiently, through the host-side read (the delivery
 * table below).
 */
export const SECRET_MASK = "[secret]";

/**
 * The transient full-answer delivery table (supervisor ruling, U6 Task 2):
 * in-memory, runtime-owned, keyed (conversationId, callId). A `secret`
 * field's value never lands in the stored record — the answer commit
 * writes the MASK into the record and records the TRUE answer here, and
 * the extension-only read path (`host.snapshotInteraction`) merges the true
 * values back once, then deletes the entry (one-shot delivery; the
 * extension is expected to persist the secret in its own scoped stores).
 * The table is deliberately NOT durable: a crash between the answer commit
 * and the extension's poll loses the value and the human re-answers — the
 * safe failure mode (a raw secret must never survive a restart in the DB).
 */
/**
 * Delivery TTL (minor 5): a delivery whose interaction never settles and
 * is never polled (the host crashed mid-round-trip, the extension was
 * uninstalled) must not hold a raw secret forever — expire after an hour.
 */
const SECRET_DELIVERY_TTL_MS = 60 * 60 * 1000;

class SecretDeliveries {
	/** conversationId|callId → the true answer (+ recordedAt), waiting for one read. */
	readonly #pending = new Map<
		string,
		{ readonly answer: InteractionAnswer; readonly recordedAt: number }
	>();

	/** Drop entries older than the TTL (a never-settled secret has a bound). */
	#expire(now: number): void {
		for (const [key, entry] of this.#pending) {
			if (now - entry.recordedAt > SECRET_DELIVERY_TTL_MS) {
				this.#pending.delete(key);
			}
		}
	}

	/** Record the true answer for one settled interaction (answer path). */
	record(
		conversationId: ConversationId,
		callId: string,
		answer: InteractionAnswer,
	): void {
		const now = Date.now();
		this.#expire(now);
		this.#pending.set(`${String(conversationId)}|${callId}`, {
			answer,
			recordedAt: now,
		});
	}

	/**
	 * Take the delivery once, if present: the true answer, then delete.
	 * Returns `undefined` when nothing was recorded (no secret, or already
	 * delivered, or swept, or past the TTL).
	 */
	take(
		conversationId: ConversationId,
		callId: string,
	): InteractionAnswer | undefined {
		const now = Date.now();
		this.#expire(now);
		const key = `${String(conversationId)}|${callId}`;
		const entry = this.#pending.get(key);
		if (entry === undefined) return undefined;
		this.#pending.delete(key);
		return entry.answer;
	}

	/** Drop the entry without reading it (settle/expiry sweep — no leak). */
	sweep(conversationId: ConversationId, callId: string): void {
		this.#pending.delete(`${String(conversationId)}|${callId}`);
	}
}

/** The session-singleton delivery table (one per boot). */
const secretDeliveries = new SecretDeliveries();

/**
 * The names of the `secret` fields in an interaction's form tree: every
 * `field` node with `type: "secret"`, from the root form and its sections.
 * Used by the answer path to strip values before they land in the record.
 */
function secretFieldNames(body: unknown): ReadonlySet<string> {
	const names = new Set<string>();
	if (typeof body !== "object" || body === null) return names;
	const root = (body as { root?: unknown }).root;
	if (typeof root !== "object" || root === null) return names;

	/**
	 * The block schema's child slots: every place a nested block or field
	 * can live (schema.ts:17-22). A generic descent that walks ONLY these
	 * slots — recursing over every record/array value would trip on data
	 * props (rows, series) that happen to carry a `{type, name}` record.
	 */
	const walkNode = (node: unknown): void => {
		if (typeof node !== "object" || node === null) return;
		const rec = node as Record<string, unknown>;
		if (rec.type === "secret" && typeof rec.name === "string") {
			names.add(rec.name);
		}
		walkNodeList(rec.children);
		walkNodeList(rec.main);
		walkNodeList(rec.sidebar);
		walkNodeList(rec.detail);
		walkNode(rec.item);
		walkNode(rec.switcher);
		if (Array.isArray(rec.bulkActions)) {
			for (const bulk of rec.bulkActions) {
				if (typeof bulk !== "object" || bulk === null) continue;
				walkNode((bulk as { form?: { root?: unknown } }).form?.root);
			}
		}
	};
	const walkNodeList = (nodes: unknown): void => {
		if (!Array.isArray(nodes)) return;
		for (const child of nodes) {
			if (typeof child !== "object" || child === null) continue;
			// columns/grid children are `{weight?, block}` wrappers. Walk
			// BOTH: unknown props pass validation, so a stray `block` prop
			// on a real node must not shadow the node's own children.
			const rec = child as { block?: unknown };
			walkNode(child);
			if (rec.block !== undefined) walkNode(rec.block);
		}
	};
	walkNode(root);
	return names;
}

/**
 * The ONE masking rule (minor 3): secret names map to {@link SECRET_MASK},
 * every other value passes through. Shared by `applyAnswer` (the stored
 * write) and `maskedAnswerValues` (the route's response projection) so the
 * two can never drift. `dropNonJson` mirrors applyAnswer's belt: values
 * failing `isJsonValue` are skipped (the projection's inputs are already
 * validated, so it passes false and keeps every value).
 */
function maskValues(
	secrets: ReadonlySet<string>,
	values: Readonly<Record<string, JsonValue>>,
	dropNonJson = true,
): Record<string, JsonValue> {
	const masked: Record<string, JsonValue> = {};
	for (const [key, value] of Object.entries(values)) {
		if (dropNonJson && !isJsonValue(value)) continue;
		masked[key] = secrets.has(key) ? SECRET_MASK : value;
	}
	return masked;
}

/**
 * The committed answer for one record, or `undefined` when the record was
 * already terminal (first-answer-wins: the caller must NOT overwrite).
 * The draft is mutated in place — this runs inside the caller's commit.
 *
 * Review Focus 4: when the interaction's form carries `secret` fields, the
 * stored answer's values for those names are replaced by
 * {@link SECRET_MASK} and the TRUE answer is recorded in the delivery
 * table for the extension's one-shot read (`opts.conversationId` — the
 * table is keyed (conversation, callId), and only the caller knows the
 * conversation; omitting it skips the delivery).
 */
export function applyAnswer(
	draft: StoredInteractionRecord,
	answer: InteractionAnswer,
	answeredBy: "human" | "extension",
	now: number,
	answeredByUser?: string,
	opts?: { readonly conversationId?: ConversationId },
): boolean {
	if (draft.status !== "pending") return false;
	// Review Focus 4: the SECRET rule. The tree's secret field names decide
	// which values never persist: the stored copy carries the MASK, the
	// true copy rides the one-shot delivery table (extension-only read).
	const secrets = secretFieldNames(draft.body);
	const values = maskValues(secrets, answer.values ?? {});
	const hasSecret = Object.values(values).some((value) => value === SECRET_MASK);
	if (hasSecret && opts?.conversationId !== undefined) {
		secretDeliveries.record(opts.conversationId, draft.callId, {
			values: answer.values,
		});
	}

	// SAFETY: the draft's declared shape is readonly; the doc family's
	// tracked-draft write pattern mutates through a structural record view
	// (every key below exists on the stored record by construction).
	const mutable = draft as unknown as Record<string, unknown>;
	mutable.answer = { values };
	mutable.answeredBy = answeredBy;
	// The answering USER rides alongside the actor class (spec §5.9): who
	// answered matters to every participant a conversation is shared with.
	if (answeredByUser !== undefined) mutable.answeredByUser = answeredByUser;
	mutable.status = "answered";
	mutable.settledAt = now;
	return true;
}

/**
 * The committed decline for one record (ask-user Task 1): status
 * `"skipped"` with `declinedVia`, `answeredBy: "human"` (declining is a
 * human act — nothing auto-declines) and `answeredByUser` when given.
 * Returns `"declined"` on the applied transition, `"not_pending"` when
 * the record is already terminal (first-wins), `"not_declinable"` when
 * the record carries no `declinable: true` flag. The draft is mutated in
 * place — this runs inside the caller's commit.
 */
export function applyDecline(
	draft: StoredInteractionRecord,
	via: "button" | "message",
	now: number,
	user?: string,
): "declined" | "not_pending" | "not_declinable" {
	if (draft.status !== "pending") return "not_pending";
	if (draft.declinable !== true) return "not_declinable";
	// SAFETY: the draft's declared shape is readonly; the doc family's
	// tracked-draft write pattern mutates through a structural record view
	// (every key below exists on the stored record by construction).
	const mutable = draft as unknown as Record<string, unknown>;
	mutable.status = "skipped";
	mutable.settledAt = now;
	mutable.answeredBy = "human";
	if (user !== undefined) mutable.answeredByUser = user;
	mutable.declinedVia = via;
	return "declined";
}

/**
 * The admitted-message decline (ask-user Task 2): a human's message
 * admitted through `submitOp` declines every PENDING declinable record in
 * the conversation (`via: "message"`), in one commit, right after
 * admission. Only the seam host's own kinds are in scope — the index
 * lists every pending record, and the seed's `interactionKinds` gate
 * already restricted what can be pending, but the draft read re-checks
 * `declinable` so a record without the flag is never touched.
 *
 * Returns the callIds that transitioned. The caller (submitOp) passes
 * `user` (the submitting principal's user, when identified); an
 * unidentified submitter still declines, just without attribution.
 */
export async function declinePendingInTx(
	tx: Tx,
	conversationId: ConversationId,
	user: string | undefined,
	now: number,
): Promise<readonly string[]> {
	const index = await tx.doc(InteractionsIndexDoc);
	const pending = index.pending[String(conversationId)] ?? [];
	if (pending.length === 0) return [];
	const declined: string[] = [];
	for (const callId of pending) {
		const draft = await tx.doc(
			InteractionDoc,
			conversationId,
			callId,
			callId,
		);
		const outcome = applyDecline(draft, "message", now, user);
		if (outcome === "declined") {
			indexSettled(index, conversationId, callId);
			sweepSecretDelivery(conversationId, callId);
			declined.push(callId);
		}
	}
	return declined;
}

export async function declinePendingOnMessage(
	harness: Harness,
	conversationId: ConversationId,
	user: string | undefined,
	now: number,
	context: Context,
): Promise<readonly string[]> {
	// Collect the parked tasks while the decline commits: the record is the
	// only place the id lives, and it is read in the same transaction that
	// settles it.
	const parked: Array<{ callId: string; parkedTaskId?: number }> = [];
	const declined = await harness.commit(async (tx) => {
		const ids = await declinePendingInTx(tx, conversationId, user, now);
		for (const callId of ids) {
			const record = await tx.doc(InteractionDoc, conversationId, callId, callId);
			parked.push({ callId, parkedTaskId: record.parkedTaskId });
		}
		return ids;
	}, context);
	// AFTER the commit, exactly as the answer and decline routes do: a message
	// that declines an open question must wake the task waiting on it, or the
	// call stays parked with nobody left to settle it.
	for (const record of parked) {
		await wakeParked(harness, { ...record, status: "skipped" }, context);
	}
	return declined;
}

/**
 * Take one interaction's secret delivery (the extension-only read path):
 * the TRUE answer when a secret was answered and never yet read — the
 * entry is deleted by this very read (one-shot). The HTTP GETs NEVER call
 * this: only `host.snapshotInteraction` merges it back.
 */
export function takeSecretDelivery(
	conversationId: ConversationId,
	callId: string,
): InteractionAnswer | undefined {
	return secretDeliveries.take(conversationId, callId);
}

/**
 * Record one interaction's true-answer delivery WITHOUT settling the
 * record. @internal test-only (ask-user tests stage deliveries out of
 * band); production writes go through `applyAnswer`.
 */
export function recordSecretDelivery(
	conversationId: ConversationId,
	callId: string,
	answer: InteractionAnswer,
): void {
	secretDeliveries.record(conversationId, callId, answer);
}

/**
 * Drop one interaction's unread secret delivery without reading it (the
 * settle/expiry sweep: terminal transitions the extension never polled
 * must not leave raw values in the table).
 */
export function sweepSecretDelivery(
	conversationId: ConversationId,
	callId: string,
): void {
	secretDeliveries.sweep(conversationId, callId);
}

/**
 * The stored-answer projection of an input answer (the route's response
 * body): the values with every secret-field name replaced by
 * {@link SECRET_MASK} — EXACTLY what `applyAnswer` writes, computed
 * without a commit so the route can project it after the commit without
 * re-reading the mutated draft (the chord settled-overlay rule).
 */
export function maskedAnswerValues(
	body: unknown,
	answer: { readonly values: Readonly<Record<string, JsonValue>> },
): { values: Record<string, JsonValue> } {
	const secrets = secretFieldNames(body);
	return { values: maskValues(secrets, answer.values, false) };
}

/** Narrow an unvalidated route body to `{values: JsonObject}`, or null. */
export function answerFromBody(body: unknown): { values: JsonObject } | null {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return null;
	}
	const b = body as Record<string, unknown>;
	for (const key of Object.keys(b)) {
		if (key !== "values") return null;
	}
	const values = b.values;
	if (typeof values !== "object" || values === null || Array.isArray(values)) {
		return null;
	}
	for (const value of Object.values(values as Record<string, unknown>)) {
		if (!isJsonValue(value)) return null;
	}
	return { values: values as JsonObject };
}
