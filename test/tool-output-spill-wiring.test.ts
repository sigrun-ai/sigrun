/**
 * The tool-output spill, wired (Task 7): boot installs the hook, the seam
 * host exposes `spillHints` to extension factories, and the spill rides
 * every exact extension selection the way lean retry does.
 *
 * Hermetic pattern (`tool-result-cap.test.ts`): faux provider + tmpdir +
 * `openHarness` with `builtins: false`, plus the on-disk fixture that
 * contributes both halves the proof needs — a tool whose single text part
 * is as large as the call asks for, and a provider of `sigrun.redact-text`.
 *
 * Two shapes matter here and are easy to get wrong:
 *
 * - The proof conversation is created with NO explicit extension array
 *   (`harness.root(…, { agent: { model } })`). An exact array bypasses
 *   boot's getter AND the force-append sites by design, so an exact
 *   `[fixture]` pin would run no spill hook at all and the proof would
 *   fail confusingly.
 * - The spill path is read off the NOTICE TEXT, never off
 *   `JSON.stringify(entries)`: in JSON the newline after the path is
 *   escaped to two non-space characters that `\S+` would swallow.
 */

import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId, JsonObject } from "@earendil-works/pi-durable";
import type { ResolvedExtensionInput } from "../src/harness/loader.js";
import { loadConfig, type Env } from "../src/config.js";
import { openHarness, type OpenedHarness } from "../src/harness/boot.js";
import type { ProviderContributor } from "../src/harness/providers/index.js";
import { TOOL_OUTPUT_SPILL_EXTENSION } from "../src/harness/tool-output-spill.js";
import { LEAN_RETRY_EXTENSION } from "../src/harness/lean-retry.js";
import { createConversationOp } from "../src/server/conversation-ops.js";
import type { ServerContext } from "../src/server/context.js";
import { seededIdentity } from "./helpers/identity.js";
import {
	redactCalls,
	resetFixtureSpill,
	setMaskedText,
} from "./fixtures/fixture-spill-redact/index.js";

const FIXTURE_SPECIFIER = pathToFileURL(
	join(import.meta.dirname, "fixtures", "fixture-spill-redact", "index.js"),
).href;

/** The extension's own `defineExtension` name: what an exact selection lists. */
const FIXTURE_NAME = "fixture-spill-redact";

/** The fixture's hint, set through `host.spillHints` in its factory. */
const FIXTURE_HINT = "Use `limit` to page through results.";

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
	for (const teardown of cleanups.splice(0)) await teardown();
});

/** Boot one hermetic harness with the spill/redact fixture installed. */
async function boot(env: Env = {}): Promise<OpenedHarness> {
	const dir = await mkdtemp(join(tmpdir(), "sigrun-spill-wiring-"));
	// 60 000 bytes: over the 50 KiB cap, one 60 000-character chunk, so the
	// fixture's provider answers exactly once and the file holds exactly its
	// text.
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "m", contextWindow: 128_000 }],
	});
	faux.setResponses([
		fauxAssistantMessage(
			[fauxToolCall("fixture-big-result", { bytes: 60_000 } as JsonObject)],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	const contributor: ProviderContributor = {
		name: "ext-faux",
		providers: [{ provider: faux.provider }],
	};
	const config = loadConfig({
		SIGRUN_DEFAULT_MODEL: "faux/m",
		SIGRUN_STORAGE_PATH: join(dir, "sigrun.db"),
		SIGRUN_WORKSPACE_PATH: dir,
		...env,
	});
	await writeFile(join(dir, "settings.json"), '{"namingModel": false}');
	const opened = await openHarness(config, {
		identity: await seededIdentity(dir),
		extensions: [contributor],
		builtins: false,
		env: {},
		settingsDir: dir,
		extensionEntries: [
			{ name: FIXTURE_NAME, entry: FIXTURE_SPECIFIER } satisfies ResolvedExtensionInput,
		],
	});
	cleanups.push(async () => {
		await opened.harness.close(BACKGROUND_CONTEXT);
		await rm(dir, { recursive: true, force: true });
	});
	return opened;
}

/**
 * The proof conversation: the reserved root, with NO explicit extension
 * array, so boot's getter and the force-append sites are what select the
 * extensions — exactly the path a user conversation takes.
 */
async function rootConversation(opened: OpenedHarness): Promise<Conversation> {
	return await opened.harness.root(BACKGROUND_CONTEXT, {
		agent: { model: opened.defaultModel },
	});
}

/** Submit one turn and wait for it to settle. */
async function runTurn(conversation: Conversation): Promise<void> {
	const submission = await conversation.submit(
		{ type: "input", content: "fetch it" },
		BACKGROUND_CONTEXT,
	);
	const settled = await submission.wait(BACKGROUND_CONTEXT);
	expect(settled.status).toBe("done");
}

/** Every text part of every `pi.tool-result` entry, joined with newlines. */
async function toolResultText(conversation: Conversation): Promise<string> {
	const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	const texts: string[] = [];
	for (const entry of page.items) {
		if (entry.kind !== "pi.tool-result") continue;
		for (const message of entry.model ?? []) {
			if (message.role !== "toolResult") continue;
			if (typeof message.content === "string") {
				texts.push(message.content);
				continue;
			}
			for (const part of message.content ?? []) {
				if (part.type === "text") texts.push(part.text ?? "");
			}
		}
	}
	return texts.join("\n");
}

describe("the tool-output spill, wired by boot", () => {
	test("boot installs the spill and the getter places it last", { timeout: 20_000 }, async () => {
		const opened = await boot();
		const conversation = await rootConversation(opened);
		const names = (await conversation.agent(BACKGROUND_CONTEXT)).extensions.map(
			(one) => one.name,
		);
		expect(names.indexOf(TOOL_OUTPUT_SPILL_EXTENSION)).toBeGreaterThan(-1);
		// MOVED to the end, not appended only when absent: where the spill is
		// last it receives text an earlier redaction pass already masked.
		expect(names.at(-1)).toBe(TOOL_OUTPUT_SPILL_EXTENSION);
	});

	test("redaction reaches the file through the real registry", { timeout: 30_000 }, async () => {
		resetFixtureSpill();
		setMaskedText("MASKED-BY-PROVIDER");
		const opened = await boot();
		const conversation = await rootConversation(opened);
		await runTurn(conversation);
		// The path comes off the NOTICE TEXT. Through JSON the newline after
		// it is escaped to two non-space characters, which `\S+` swallows.
		const notice = await toolResultText(conversation);
		const path = /saved at (\S+)/m.exec(notice)?.[1];
		expect(path, "the notice names the saved file").toBeDefined();
		// THE PROOF: the file on disk holds the provider's text, not the payload.
		expect(readFileSync(path!, "utf8")).toBe("MASKED-BY-PROVIDER");
		expect(redactCalls.length).toBeGreaterThan(0);
		expect(redactCalls[0]!.tool).toBe("fixture-big-result");
	});

	test("the seam host carries the hint the fixture set in its factory", { timeout: 30_000 }, async () => {
		const opened = await boot();
		const conversation = await rootConversation(opened);
		await runTurn(conversation);
		// Through BOOT, not a constructed map: the fixture sets a hint for its
		// own tool through the `host` its factory is given; the proof is the
		// notice the model receives carrying that hint.
		const notice = await toolResultText(conversation);
		expect(notice).toContain(FIXTURE_HINT);
	});

	test("an EXACT conversation selection still gets the spill, like lean retry", { timeout: 20_000 }, async () => {
		const opened = await boot();
		// Through the SERVER op, where the force-append sites live: a raw
		// harness call with an explicit array bypasses them for BOTH guards.
		const ctx = { opened } as unknown as ServerContext;
		const created = await createConversationOp(ctx, {
			agent: { extensions: [FIXTURE_NAME] },
		});
		const conversation = await opened.harness.conversation(
			created.id as ConversationId,
			BACKGROUND_CONTEXT,
		);
		if (conversation === undefined) throw new Error("conversation missing");
		const names = (await conversation.agent(BACKGROUND_CONTEXT)).extensions.map(
			(one) => one.name,
		);
		expect(names).toContain(LEAN_RETRY_EXTENSION);
		expect(names).toContain(TOOL_OUTPUT_SPILL_EXTENSION);
	});
});
