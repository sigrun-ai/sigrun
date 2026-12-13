import { expect, test } from "vitest";
import { redact } from "pi-warden"; // a devDependency of this test only: the redactor the warden wraps
import { PUBLISHED_HOOK_MAX_BYTES } from "../src/harness/published-hooks.js";
import { REDACT_CHUNK_TARGET, planRedactChunks, redactInChunks, type RedactText } from "../src/harness/tool-output-redact.js";

type ConversationId = import("@earendil-works/pi-durable").ConversationId;
const PIPELINE_ID = 7 as unknown as ConversationId;
const CAP = PUBLISHED_HOOK_MAX_BYTES;

const row = (i: number) => `{"id":${i},"name":"row ${i} ${"x".repeat(40)}","token":"sk-${"k".repeat(32)}"}`;
const rows = (count: number) => Array.from({ length: count }, (_, i) => row(i));

/**
 * A multi-line private-key block, BUILT AT RUNTIME. Its marker lines are
 * never written as literals anywhere in this repo: pi-warden's redactor
 * treats a literal one as a live secret and replaces it, which is how the
 * first version of this fixture arrived on disk already masked.
 */
const marker = (verb: string) => ["-----", verb, " ", "RSA", " ", "PRIVATE", " ", "KEY", "-----"].join("");
const pemBlock = () => [marker("BEGIN"), ...("M".repeat(64).match(/.{1,64}/g) ?? []), marker("END")];
const hasBegin = (line: string) => line.startsWith("-----") && line.includes("PRIVATE KEY") && !line.includes("END");
const hasEnd = (line: string) => line.startsWith("-----") && line.includes("PRIVATE KEY") && line.includes("END");
const leaked = (text: string) => /sk-k{20}/.test(text) || hasBegin(text.split("\n")[0] ?? "") || text.split("\n").some((l) => /^M{64}$/.test(l));

/** A redact seam backed by the REAL pi-warden redact, with the registry's own cap check. */
function realRedactSeam() {
	const sizes: number[] = [];
	// Measured with the payload's OWN tool: the planner reserves 120 characters for it (toolLength = 120),
	// so a real tool name can only make the payload smaller. Asserting against the target still pins the planner.
	const seam: RedactText = async ({ text, tool }, { conversationId }) => {
		const size = JSON.stringify({ text, tool }).length;
		sizes.push(size);
		if (size > CAP) return { status: "failed", provider: "fixture", reason: "too-large", error: "over cap" };
		expect(conversationId).toBe(PIPELINE_ID); // the branded id arrives intact
		return { status: "ok", provider: "fixture", value: { text: redact(text) } };
	};
	return { redact: seam, sizes };
}

test("the fixture is a real block that the redactor masks", () => {
	const block = pemBlock().join("\n");
	// If this fails, the fixture is not a private key and every boundary test below is vacuous.
	// `hasBegin` is a per-line predicate, so it is applied to the block's first line, not the join.
	expect(hasBegin(pemBlock()[0] as string)).toBe(true);
	expect(redact(block)).not.toBe(block);
	expect(redact(block)).not.toContain("M".repeat(64));
});

test.each([500, 5000, 20000, 60000])("%i rows: chunked redaction equals one-shot redaction, and every chunk fits the channel", async (count) => {
	const text = rows(count).join("\n");
	const seam = realRedactSeam();
	const result = await redactInChunks(text, "acme/list", PIPELINE_ID, seam.redact);
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	expect(result.text).toBe(redact(text));
	expect(leaked(result.text)).toBe(false);
	for (const size of seam.sizes) expect(size).toBeLessThanOrEqual(REDACT_CHUNK_TARGET);
});

test("line-dense output: every chunk still fits the channel, because the escaped newline is counted at two", async () => {
	// ~400k one-character lines. Under the old count (newline = 1) these planned under the target and were sent over the cap.
	// 600,000 lines. Sized so the OLD one-character newline count would plan ONE chunk of about 1.25 MB, over the
	// registry cap: under that regression this test fails with a refusal. The two-character count plans two chunks.
	const text = Array.from({ length: 600_000 }, (_, i) => (i % 2 ? "x" : "")).join("\n");
	const seam = realRedactSeam();
	const result = await redactInChunks(text, "t", PIPELINE_ID, seam.redact);
	expect(result.ok, result.ok ? "" : result.reason).toBe(true);
	for (const size of seam.sizes) expect(size).toBeLessThanOrEqual(CAP);
	expect(result.ok && result.text === redact(text)).toBe(true);
});

test("a private-key block on a chunk boundary is masked whole", async () => {
	const base = rows(20000);
	const boundaries = planRedactChunks(base, 120).slice(0, -1).map((c) => c.endLine);
	expect(boundaries.length).toBeGreaterThan(0);
	for (const at of boundaries.flatMap((b) => [b - 2, b - 1, b])) {
		const text = [...base.slice(0, at), ...pemBlock(), ...base.slice(at)].join("\n");
		const seam = realRedactSeam();
		const result = await redactInChunks(text, "t", PIPELINE_ID, seam.redact);
		expect(result.ok, `block starting at line ${at}: ${result.ok ? "" : result.reason}`).toBe(true);
		if (!result.ok) return;
		expect(result.text).toBe(redact(text));
		expect(leaked(result.text)).toBe(false);
	}
});

test("planning never ends a chunk between the two marker lines", () => {
	const base = rows(20000);
	for (const at of planRedactChunks(base, 120).slice(0, -1).map((c) => c.endLine - 1)) {
		const lines = [...base.slice(0, at), ...pemBlock(), ...base.slice(at)];
		for (const chunk of planRedactChunks(lines, 120)) {
			const inside = lines.slice(chunk.first, chunk.endLine);
			expect(inside.filter(hasBegin).length, `chunk [${chunk.first},${chunk.endLine}) with the block at ${at}`).toBe(inside.filter(hasEnd).length);
		}
	}
});

test("a single line too large for the channel is refused before any call", async () => {
	const text = "sk-" + "z".repeat(2 * 1024 * 1024);
	const seam = realRedactSeam();
	const result = await redactInChunks(text, "t", PIPELINE_ID, seam.redact);
	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.reason).toMatch(/too large/);
	expect(seam.sizes).toHaveLength(0);
});

test("the planner always yields non-empty chunks, even when the first line alone is over the target", () => {
	const lines = ["z".repeat(REDACT_CHUNK_TARGET + 10), "short", "short"];
	const chunks = planRedactChunks(lines, 120);
	expect(chunks.map((c) => c.endLine - c.first)).toEqual([1, 2]);
});

test("any chunk failure fails the whole redaction, carrying the provider's reason", async () => {
	const failing: RedactText = async () => ({ status: "failed", provider: "p", reason: "timeout", error: "deadline" });
	const result = await redactInChunks(rows(20000).join("\n"), "t", PIPELINE_ID, failing);
	expect(result).toEqual({ ok: false, reason: expect.stringContaining("timeout") });
});

// The caller decides whether text re-emitted BESIDE the spill may go out
// verbatim, and `masked` is that decision's only input: `false` means every
// chunk came back `absent`, so nothing masked the payload either. Getting it
// backwards either re-appends raw text beside a masked notice or pays a second
// call to a provider that already said no one is home.
test("masked reports whether a provider answered, separately from ok", async () => {
	const text = rows(20).join("\n");
	const absent = await redactInChunks(text, "t", PIPELINE_ID, async () => ({ status: "absent" }));
	expect(absent.ok && absent.masked).toBe(false);
	expect(absent.ok && absent.text).toBe(text);

	const seam = realRedactSeam();
	const answered = await redactInChunks(text, "t", PIPELINE_ID, seam.redact);
	expect(answered.ok && answered.masked).toBe(true);
});
