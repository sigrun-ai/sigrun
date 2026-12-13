/**
 * Tool output spill: the conversation folder and the spill writer.
 *
 * A spill is written as the jailed user, through the conversation's own
 * `ExecutionEnv` — never through `node:fs` in the server process. The
 * environment has no exclusive, no-follow create at a chosen path, so the
 * mitigation for a symlink or an overwrite is a name the agent cannot
 * predict: a UUID minted in the hook. The traversal test here asserts on
 * the recorded call log, not only on the result, so a writer that wrote
 * first and checked afterwards cannot pass it.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { expect, test } from "vitest";
import { createSpillWriter, sanitizeSpillPart, spillDirectory, type SpillWriteInput } from "../src/harness/tool-output-spill-store.js";

type Call = { op: string; args: unknown[] };

/** A stand-in for the conversation's execution environment: records every call. */
function fakeEnv(options: { outside?: string; refuse?: boolean } = {}) {
	const calls: Call[] = [];
	const fail = (message: string) => ({ ok: false as const, error: { message, code: "EACCES" } });
	return {
		calls,
		createDir: async (...args: unknown[]) => { calls.push({ op: "createDir", args }); return { ok: true as const, value: undefined }; },
		canonicalPath: async (...args: unknown[]) => { calls.push({ op: "canonicalPath", args }); const p = args[0] as string; return { ok: true as const, value: options.outside !== undefined && p.includes(".sigrun") ? options.outside : p }; },
		writeFile: async (...args: unknown[]) => { calls.push({ op: "writeFile", args }); return options.refuse ? fail("permission denied") : { ok: true as const, value: undefined }; },
		appendFile: async () => fail("unexpected appendFile"),
		createTempFile: async () => fail("unexpected createTempFile: it lands in the system temp dir, outside the workspace"),
	};
}
const input = (workspace: string, env: ExecutionEnv): SpillWriteInput => ({ tool: "x", callId: "c", conversationId: "7", workspace, env });

test("unsafe bytes fold to one path component and the length is capped", () => {
	// "/" folds, so the result is ONE component; ".." as a whole value is the only remaining danger.
	expect(sanitizeSpillPart("mcp-gateway/list")).toBe("mcp-gateway_list");
	expect(sanitizeSpillPart("..")).toBe("_");
	expect(sanitizeSpillPart(".")).toBe("_");
	expect(sanitizeSpillPart("a".repeat(500)).length).toBeLessThanOrEqual(56);
	expect(sanitizeSpillPart("7/../9")).toBe("7_.._9"); // one component; cannot traverse
	expect(spillDirectory("/ws", "7/../9")).toBe("/ws/.sigrun/tool-output/7_.._9");
});

test("the file is written through the environment into the conversation folder under an unpredictable name", async () => {
	const root = await mkdtemp(join(tmpdir(), "spill-store-"));
	const env = fakeEnv();
	const result = await createSpillWriter(() => "FIXEDUUID").write("the whole text", input(root, env as unknown as ExecutionEnv), BACKGROUND_CONTEXT);
	expect(result).toEqual({ ok: true, path: join(spillDirectory(root, "7"), "spill-FIXEDUUID.txt") });
	expect(env.calls.map((c) => c.op)).toEqual(["createDir", "canonicalPath", "canonicalPath", "writeFile"]);
	const write = env.calls.find((c) => c.op === "writeFile")!;
	expect(write.args[1]).toBe("the whole text");
	expect(write.args[2]).toBe(BACKGROUND_CONTEXT);
});

test("the file name carries nothing from the tool name or call id", async () => {
	const root = await mkdtemp(join(tmpdir(), "spill-store-"));
	const env = fakeEnv();
	const result = await createSpillWriter(() => "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").write("t", { ...input(root, env as unknown as ExecutionEnv), tool: "evil-tool", callId: "evil-call" }, BACKGROUND_CONTEXT);
	expect(result.ok && result.path.endsWith("/spill-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.txt")).toBe(true);
});

test("a conversation folder that resolves outside the spill folder is refused before any write", async () => {
	const root = await mkdtemp(join(tmpdir(), "spill-store-"));
	const env = fakeEnv({ outside: join(root, "elsewhere") });
	const result = await createSpillWriter().write("t", input(root, env as unknown as ExecutionEnv), BACKGROUND_CONTEXT);
	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.reason).toContain("spill folder");
	expect(env.calls.map((c) => c.op)).not.toContain("writeFile");
});

test("a refused write is a failed spill carrying the environment's message", async () => {
	const root = await mkdtemp(join(tmpdir(), "spill-store-"));
	const env = fakeEnv({ refuse: true });
	const result = await createSpillWriter().write("t", input(root, env as unknown as ExecutionEnv), BACKGROUND_CONTEXT);
	expect(result).toEqual({ ok: false, reason: "permission denied" });
});
