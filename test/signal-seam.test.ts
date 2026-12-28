/**
 * The signal seam (feature work unlocked by pi-durable 1.12): a tool parks,
 * something outside the invocation delivers a signal, and the call runs again.
 *
 * This pins the ONE mechanism both consumers depend on — ask-user's durable
 * question and the gateway's receipt wait — at the seam, where a regression is
 * a core regression rather than a consumer's.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../src/config.js";
import { openHarness } from "../src/harness/boot.js";
import { seededIdentity } from "./helpers/identity.js";

/** The parked-tool fixture (an extension must load from a specifier). */
const SEAM_SPECIFIER = pathToFileURL(
	join(import.meta.dirname, "fixtures", "fixture-signal-seam", "index.js"),
).href;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function boot(dir: string) {
	const config = loadConfig({
		SIGRUN_DEFAULT_MODEL: "faux/m",
		SIGRUN_STORAGE_PATH: join(dir, "sigrun.db"),
		SIGRUN_AUTH: "none",
		SIGRUN_WORKSPACE_PATH: dir,
		SIGRUN_CONFIG_DIR: join(dir, "config"),
		SIGRUN_DATA_DIR: join(dir, "data"),
	});
	return await openHarness(config, {
		identity: await seededIdentity(dir),
		env: { SIGRUN_CONFIG_DIR: join(dir, "config") },
		settingsDir: dir,
		builtins: false,
		extensionSpecifiers: [SEAM_SPECIFIER],
	});
}

async function withHarness(run: (opened: Awaited<ReturnType<typeof boot>>) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "sigrun-signal-seam-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const opened = await boot(dir);
	cleanups.push(() => opened.harness.close(BACKGROUND_CONTEXT));
	await run(opened);
}

test("the host contract exposes a signals member beside the interaction seams", async () => {
	await withHarness(async (opened) => {
		const host = opened.seamHosts.get("acme-signal-seam");
		expect(host).toBeDefined();
		expect(host?.signals).toBeDefined();
		expect(typeof host?.signals.deliver).toBe("function");
	});
});

test("a parked tool reports the task id the delivering side must use", async () => {
	await withHarness(async (opened) => {
		const conversation = await opened.harness.root(BACKGROUND_CONTEXT, {
			agent: { model: opened.defaultModel },
		});
		const tool = (await conversation.agent(BACKGROUND_CONTEXT)).callable.find(
			(candidate) => candidate.name === "test_wait_for_answer",
		);
		expect(tool).toBeDefined();
		// A park carries no result fields, and it holds no invocation.
		const parked = await tool!.execute(
			{ key: "q1" },
			{
				conversationId: conversation.id,
				taskId: 4242 as never,
				callId: "call-1",
				wake: undefined,
				checkpoint: undefined,
			} as never,
			BACKGROUND_CONTEXT,
		);
		expect(parked).toMatchObject({ kind: "sleep" });
		const fixture = (await import(SEAM_SPECIFIER)) as unknown as {
			lastPark?: { taskId: number; key: string };
		};
		expect(fixture.lastPark).toEqual({ taskId: 4242, key: "q1" });
	});
});

test("deliver() reports not_found for a task that is not live rather than throwing", async () => {
	await withHarness(async (opened) => {
		const host = opened.seamHosts.get("acme-signal-seam")!;
		const fixture = (await import(SEAM_SPECIFIER)) as unknown as {
			ANSWER: Parameters<typeof host.signals.deliver>[1];
		};
		// The durable contract a consumer relies on: delivering to a task that
		// ended (a restart, a cancelled turn) is an ordinary ANSWER, not a
		// thrown error — the consumer must not special-case a dead waiter.
		const result = await host.signals.deliver(
			999_999 as never,
			fixture.ANSWER,
			"q1",
			{ text: "yes" },
			BACKGROUND_CONTEXT,
		);
		expect(result).toBe("not_found");
	});
});
