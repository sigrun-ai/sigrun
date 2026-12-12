/**
 * Defensive inputs: `sigrun.tool-result-cap` — the hooks-only core
 * extension that bounds an oversized tool result's `details`.
 *
 * `details` is a separate channel from the model-visible `output`, and
 * nothing bounded it: an MCP tool that returns a whole page in
 * `{content:[{type:"text",text:"<!DOCTYPE…"}]}` stores the entire payload
 * in the entry record even when the model only ever sees a head. Entry
 * 28691 on the deployed instance was 8.1 MB for exactly this reason —
 * 7.2 KB of model-visible text beside 8.5 MB of `details` — and every
 * consumer that materializes the record paid for it.
 *
 * The cap keeps the small `details` (diffs, structured summaries, block
 * state) exactly as written and replaces an oversized one with a marker
 * object naming the size, so a UI can still render the row and see that
 * it was elided.
 *
 * Hermetic pattern (curation-gate.test.ts): faux provider + tmpdir +
 * `openHarness` with `builtins: false`, plus the fixture tool that
 * reports a large `details`.
 */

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
import type { ConversationId, HarnessSettings, JsonObject } from "@earendil-works/pi-durable";
import type { ResolvedExtensionInput } from "../src/harness/loader.js";
import { loadConfig, type Env } from "../src/config.js";
import { openHarness, type OpenedHarness } from "../src/harness/boot.js";
import type { ProviderContributor } from "../src/harness/providers/index.js";
import {
	TOOL_RESULT_CAP_EXTENSION,
	createToolResultCapExtension,
} from "../src/harness/tool-result-cap.js";
import { LEAN_RETRY_EXTENSION } from "../src/harness/lean-retry.js";
import { TOOL_OUTPUT_SPILL_EXTENSION } from "../src/harness/tool-output-spill.js";
import { createConversationOp, configureOp } from "../src/server/conversation-ops.js";
import type { ServerContext } from "../src/server/context.js";
import { seededIdentity } from "./helpers/identity.js";

const FIXTURE_SPECIFIER = pathToFileURL(
	join(import.meta.dirname, "fixtures", "fixture-big-details", "index.js"),
).href;

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
	for (const teardown of cleanups.splice(0)) await teardown();
});

/** Boot one hermetic harness with the big-details fixture tool installed. */
async function boot(env: Env = {}, settings?: HarnessSettings): Promise<OpenedHarness> {
	const dir = await mkdtemp(join(tmpdir(), "sigrun-details-cap-"));
	// The tool result the model sees is tiny; only `details` is huge.
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "m", contextWindow: 128_000 }],
	});
	faux.setResponses([
		fauxAssistantMessage(
			[fauxToolCall("big-result", { bytes: 200_000 } as JsonObject)],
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
		...(settings === undefined ? {} : { settings }),
		extensionEntries: [
			{ name: "fixture-big-details", entry: FIXTURE_SPECIFIER } satisfies ResolvedExtensionInput,
		],
	});
	cleanups.push(async () => {
		await opened.harness.close(BACKGROUND_CONTEXT);
		await rm(dir, { recursive: true, force: true });
	});
	return opened;
}

/**
 * One conversation that SELECTS the fixture tool, submits a turn, and
 * returns the conversation id — tools come from the selected extensions,
 * so the fixture must be on the agent like any user-installed extension.
 */
async function runFixture(opened: OpenedHarness): Promise<number> {
	const snapshot = opened.registry.snapshot();
	const extension = snapshot.extension("fixture-big-details");
	if (extension === undefined) throw new Error("fixture extension missing");
	// Hooks apply where the extension is SELECTED, so the cap rides the
	// agent alongside the fixture — exactly what boot's default selection
	// does for a real conversation.
	const cap = snapshot.extension(TOOL_RESULT_CAP_EXTENSION);
	if (cap === undefined) throw new Error("cap extension missing");
	const conversation = await opened.harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: { model: opened.defaultModel, extensions: [extension, cap] },
		},
		BACKGROUND_CONTEXT,
	);
	const submission = await conversation.submit(
		{ type: "input", content: "fetch it" },
		BACKGROUND_CONTEXT,
	);
	const settled = await submission.wait(BACKGROUND_CONTEXT);
	expect(settled.status).toBe("done");
	return conversation.id as number;
}

/** The stored `details` of the conversation's one tool result. */
async function toolResultDetails(
	opened: OpenedHarness,
	id: number,
): Promise<{ details: unknown; textBytes: number }> {
	const conversation = await opened.harness.conversation(
		id as ConversationId,
		BACKGROUND_CONTEXT,
	);
	if (conversation === undefined) throw new Error("conversation vanished");
	const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	for (const entry of page.items) {
		if (entry.kind !== "pi.tool-result") continue;
		for (const message of entry.model ?? []) {
			if (message.role !== "toolResult") continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((block) => block.type === "text")
							.map((block) => block.text)
							.join("");
			return { details: (message as { details?: unknown }).details, textBytes: text.length };
		}
	}
	throw new Error("no tool result entry");
}

describe("the tool-result details cap", () => {
	test("an oversized details object is replaced by a marker naming its size", { timeout: 20_000 }, async () => {
		const opened = await boot();
		const id = await runFixture(opened);
		const { details, textBytes } = await toolResultDetails(opened, id);
		// The model-visible output is untouched (the tool decided its own
		// model-facing size); only `details` was elided.
		expect(textBytes).toBeLessThan(1_000);
		const record = details as { capped?: boolean; bytes?: number; kind?: string };
		expect(record.capped).toBe(true);
		expect(record.bytes).toBeGreaterThan(200_000);
		// And the marker says what was there, so a UI can explain the elision.
		expect(record.kind).toBe("object");
	});

	test("a small details object passes through byte-identical", { timeout: 20_000 }, async () => {
		const opened = await boot({ SIGRUN_MAX_INLINE_FILE_BYTES: "999999" });
		const id = await runFixture(opened);
		const { details } = await toolResultDetails(opened, id);
		// Under the cap: the fixture's real object survives intact.
		expect((details as { capped?: boolean }).capped).toBeUndefined();
		expect((details as { payload?: string }).payload?.length).toBe(200_000);
	});

	test("the cap honors SIGRUN_MAX_INLINE_FILE_BYTES (configurable)", { timeout: 20_000 }, async () => {
		const opened = await boot({ SIGRUN_MAX_INLINE_FILE_BYTES: "500" });
		const id = await runFixture(opened);
		const { details } = await toolResultDetails(opened, id);
		expect((details as { capped?: boolean }).capped).toBe(true);
	});

	test("boot's DEFAULT selection carries the cap AND lean retry — no conversation opts in", { timeout: 20_000 }, async () => {
		const opened = await boot();
		// A plain root conversation (no explicit extension list): the host
		// default must already include BOTH core-owned invariant names,
		// which is the whole point of a host-owned invariant rather than an
		// optional extension. Lean retry (attachments Task 5) is the second
		// name — its `afterResponse` clear runs only where it is selected,
		// so default-presence is load-bearing for crash recovery.
		const conversation = await opened.harness.root(BACKGROUND_CONTEXT, {
			agent: { model: opened.defaultModel },
		});
		const agent = await conversation.agent(BACKGROUND_CONTEXT);
		const names = agent.extensions.map((one) => one.name);
		expect(names).toContain(TOOL_RESULT_CAP_EXTENSION);
		expect(names).toContain(LEAN_RETRY_EXTENSION);
	});

	test("the extension is installed by boot and is hooks-only", () => {
		const extension = createToolResultCapExtension(50 * 1024);
		expect(extension.name).toBe(TOOL_RESULT_CAP_EXTENSION);
		expect(extension.tools).toBeUndefined();
		expect(extension.sections).toBeUndefined();
		expect(extension.hooks).toHaveLength(1);
	});
});

describe("the cap and explicit selections", () => {
	// THREE core-owned names, TWO rules (tool-output-spill Task 7). The cap
	// stays HOST-DEFAULT-ONLY by design: an exact array may omit it, which is
	// the recorded opt-out. Lean retry AND the tool-output spill ride every
	// exact selection the server resolution paths produce — a conversation
	// that lost either would regain the crash or the silent cut. The raw
	// `harness.createConversation` shape below is a direct harness call and
	// does not route through those paths, so it shows neither append.
	test("a caller-supplied HOST default still gets ALL THREE core-owned names appended", { timeout: 20_000 }, async () => {
		// The host default (`settings.extensions`) resolves through boot's
		// getter, which appends the cap, lean retry AND the tool-output spill
		// when the caller-supplied list omits any — an operator narrowing the
		// default selection cannot accidentally unbound `details`, nor
		// disable the crash-recovery hook, nor restore the silent cut for
		// every conversation. The CALLER-supplied arm (a host list handed to
		// `openHarness` as `settings.extensions`) is what this asserts: the
		// wiring suite's boot-default test only reaches the
		// `registry.installed()` arm.
		const opened = await boot({}, {
			// A caller-supplied host default that OMITS the cap and lean retry
			// AND lists the spill in a non-final slot: the getter must append
			// the first two and MOVE the spill last, which is what the
			// `at(-1)` assertion below proves (a plain append would leave the
			// spill first).
			extensions: [
				{ name: TOOL_OUTPUT_SPILL_EXTENSION },
				{ name: "fixture-big-details" },
			],
		});
		const agent = await opened.harness
			.root(BACKGROUND_CONTEXT, { agent: { model: opened.defaultModel } })
			.then((conversation) => conversation.agent(BACKGROUND_CONTEXT));
		const names = agent.extensions.map((one) => one.name);
		expect(names).toContain("fixture-big-details");
		expect(names).toContain(TOOL_RESULT_CAP_EXTENSION);
		expect(names).toContain(LEAN_RETRY_EXTENSION);
		expect(names).toContain(TOOL_OUTPUT_SPILL_EXTENSION);
		// Exactly once, and last: the getter filters the caller's slot out
		// before pushing the installed extension back on the tail.
		expect(names.filter((one) => one === TOOL_OUTPUT_SPILL_EXTENSION)).toHaveLength(1);
		expect(names.at(-1)).toBe(TOOL_OUTPUT_SPILL_EXTENSION);
	});

	test("an EXACT conversation selection stays exact (cap-only opt-out)", { timeout: 20_000 }, async () => {
		const opened = await boot();
		const fixture = opened.registry
			.snapshot()
			.extension("fixture-big-details");
		if (fixture === undefined) throw new Error("fixture extension missing");
		// An exact array is the deliberate opt-out seam FOR THE CAP —
		// bounded consequences (details unbounded, nothing else). Named
		// here so the boundary is explicit rather than assumed.
		// NOTE the deliberate asymmetry: lean retry and the tool-output
		// spill have NO such opt-out. Both are force-appended to every
		// exact selection the server resolution path produces (see the
		// cases below); the raw `harness.createConversation` shape
		// exercised here remains a direct harness call and does not route
		// through that path.
		const conversation = await opened.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { model: opened.defaultModel, extensions: [fixture] },
			},
			BACKGROUND_CONTEXT,
		);
		const agent = await conversation.agent(BACKGROUND_CONTEXT);
		expect(agent.extensions.map((one) => one.name)).toEqual([
			"fixture-big-details",
		]);
	});

	test("an exact selection through createConversationOp gains lean retry but NOT the cap", { timeout: 20_000 }, async () => {
		// The server create op (`POST /v1/conversations` with
		// `agent.extensions`) is one of the exact-array entry points named
		// by the crash-guard and spill rulings. Lean retry AND the spill
		// MUST ride the resolved selection: otherwise the afterResponse
		// clear never runs for this conversation (the marker lingers
		// forever) and the spill never sees the result (the silent cut
		// back). The cap stays host-default-only — an exact pin opts out
		// of it deliberately.
		const opened = await boot();
		const ctx = { opened } as unknown as ServerContext;
		const created = await createConversationOp(ctx, {
			agent: { extensions: ["fixture-big-details"] },
		});
		const conversation = await opened.harness.conversation(
			created.id as ConversationId,
			BACKGROUND_CONTEXT,
		);
		if (conversation === undefined) throw new Error("conversation missing");
		const agent = await conversation.agent(BACKGROUND_CONTEXT);
		const names = agent.extensions.map((one) => one.name);
		expect(names).toContain(LEAN_RETRY_EXTENSION);
		expect(names).toContain("fixture-big-details");
		expect(names).not.toContain(TOOL_RESULT_CAP_EXTENSION);
	});

	test("an exact selection through configureOp gains lean retry but NOT the cap", { timeout: 20_000 }, async () => {
		// `POST /v1/conversations/:id/configure` with `extensions` — the
		// exact-array edit the host bridge's `conversations.configure`
		// also funnels through (host-bridge.ts calls configureOp).
		const opened = await boot();
		const ctx = { opened } as unknown as ServerContext;
		const created = await createConversationOp(ctx, {});
		const conversation = await opened.harness.conversation(
			created.id as ConversationId,
			BACKGROUND_CONTEXT,
		);
		if (conversation === undefined) throw new Error("conversation missing");
		await configureOp(ctx, conversation, {
			extensions: ["fixture-big-details"],
		});
		const agent = await conversation.agent(BACKGROUND_CONTEXT);
		const names = agent.extensions.map((one) => one.name);
		expect(names).toContain(LEAN_RETRY_EXTENSION);
		// The spill rides this resolution path too (configureOp's own
		// force-append): without it a reconfigured conversation regains the
		// silent cut. This is the assertion that fails if the append at
		// conversation-ops.ts's `configureOp` site is deleted.
		expect(names).toContain(TOOL_OUTPUT_SPILL_EXTENSION);
		expect(names).toContain("fixture-big-details");
		expect(names).not.toContain(TOOL_RESULT_CAP_EXTENSION);
	});
});
