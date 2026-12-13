/**
 * Where a spilled tool result lands: the per-conversation folder under the
 * owner's workspace, and the writer that puts the text there.
 *
 * WHY THE CONVERSATION'S ENVIRONMENT. The file must be created by the same
 * jailed user the agent runs as, in the same workspace it can already read
 * — a `node:fs` write in the server process would land with the server's
 * identity and outside the jail's view. So every step goes through the
 * conversation's `ExecutionEnv`, with the hook's `Context` passed straight
 * through: a spill is then aborted with the run that caused it, exactly
 * like the tool call that produced the output.
 *
 * WHY ONLY `writeFile`. The environment has no exclusive, no-follow create
 * at a chosen path: `createTempFile` always lands in a fresh
 * `mkdtemp(os.tmpdir())` — outside the workspace, and ephemeral — while
 * `writeFile` follows symlinks and overwrites. The mitigation is a name the
 * agent cannot predict at all: `spill-<uuid>.txt`, minted in the hook. An
 * agent can edit a spill file afterwards (it owns the workspace); it cannot
 * redirect the write onto a path it chose before the write happens.
 *
 * WHY THE CONVERSATION FOLDER IS SANITIZED. The conversation id reaches
 * this module from a request path. `sanitizeSpillPart` folds every byte
 * outside `[A-Za-z0-9._-]` to `_`, so `/` cannot open a nested component
 * and the value is always exactly one path component; a `..` left inside a
 * longer name (`7_.._9`) is an ordinary file name. The `canonicalPath`
 * check below is the second line of defence: whatever the environment
 * resolves the folder to, it must stay under the workspace's
 * `.sigrun/tool-output`, or nothing is written.
 *
 * Files are kept indefinitely; nothing here prunes.
 */

import { randomUUID } from "node:crypto";
import { join, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** The workspace-relative folder every conversation's spill files live under. */
const SPILL_ROOT = [".sigrun", "tool-output"] as const;

/** How much of a conversation id survives; longer ids fold to one bounded component. */
const PART_MAX = 56;

/** What a spill needs to know beyond its text: who produced it, where, and through what. */
export interface SpillWriteInput {
	/** The tool that produced the output; informational, never part of the file name. */
	readonly tool: string;
	/** The tool call's id; informational, never part of the file name. */
	readonly callId: string;
	/** The conversation owning the folder; sanitized before it becomes a path component. */
	readonly conversationId: string;
	/** The conversation's workspace root. */
	readonly workspace: string;
	/** The conversation's execution environment: the write happens as the jailed user. */
	readonly env: ExecutionEnv;
}

/** Writes spill text into the conversation's folder; every failure is returned, never thrown. */
export interface SpillWriter {
	write(text: string, input: SpillWriteInput, context: Context): Promise<{ ok: true; path: string } | { ok: false; reason: string }>;
}

/**
 * `value` as exactly one safe path component: every byte outside
 * `[A-Za-z0-9._-]` becomes `_`, the result is capped at 56 characters, and
 * a value that is exactly `.` or `..` becomes `_`.
 *
 * Because `/` and a backslash fold, the result can never contain a
 * separator; a `..` that survives is always part of a longer name and
 * therefore an ordinary file name, not an upward step.
 */
export function sanitizeSpillPart(value: string): string {
	const folded = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, PART_MAX);
	return folded === "." || folded === ".." ? "_" : folded;
}

/** The folder holding one conversation's spill files: `<workspace>/.sigrun/tool-output/<id>`. */
export function spillDirectory(workspace: string, conversationId: string): string {
	return join(workspace, ...SPILL_ROOT, sanitizeSpillPart(conversationId));
}

/**
 * A writer whose file names come from `randomId` (a fresh UUID by default).
 *
 * Each step goes through `input.env` and each failure is returned as
 * `{ ok: false, reason }` carrying the environment's own message, so the
 * caller can put that reason in a failed-spill notice.
 */
export function createSpillWriter(randomId: () => string = randomUUID): SpillWriter {
	return {
		async write(text, input, context) {
			const directory = spillDirectory(input.workspace, input.conversationId);
			const created = await input.env.createDir(directory, { recursive: true }, context);
			if (!created.ok) return { ok: false, reason: created.error.message };

			const root = join(input.workspace, ...SPILL_ROOT);
			const canonicalDirectory = await input.env.canonicalPath(directory, context);
			if (!canonicalDirectory.ok) return { ok: false, reason: canonicalDirectory.error.message };
			const canonicalRoot = await input.env.canonicalPath(root, context);
			if (!canonicalRoot.ok) return { ok: false, reason: canonicalRoot.error.message };
			if (!isUnder(canonicalDirectory.value, canonicalRoot.value)) {
				return { ok: false, reason: `spill folder resolves outside ${root}` };
			}

			const path = join(canonicalDirectory.value, `spill-${randomId()}.txt`);
			const written = await input.env.writeFile(path, text, context);
			if (!written.ok) return { ok: false, reason: written.error.message };
			return { ok: true, path };
		},
	};
}

/** Whether `candidate` names something strictly below `root`, never `root` itself. */
function isUnder(candidate: string, root: string): boolean {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}
