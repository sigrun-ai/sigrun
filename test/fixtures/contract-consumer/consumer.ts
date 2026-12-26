/**
 * The contract consumer fixture (W5 Task 1): a realistic extension
 * factory — every contract field populated, host APIs exercised —
 * compiled against the EMITTED `dist/extension.d.ts` through this
 * fixture's tsconfig `paths` mapping. This is the consumer's-eye check:
 * what an extension package's own `tsc` sees when it depends on
 * `@sigrun/sigrun` and imports the types-only subpath.
 *
 * The file is COMPILED, never executed: every import of the contract is
 * `import type` — nothing loads at runtime, exactly the documented
 * posture.
 */

import { defineExtension, section } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createProvider } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type { Provider } from "@earendil-works/pi-ai";
import type {
	Access,
	AmbientRecord,
	CurationChangeDetails,
	CurationHint,
	CurationRunResult,
	CurationTarget,
	DirectoryUserWire,
	ExtensionCommandContribution,
	ExtensionLifecyclePayload,
	ExtensionRouteContribution,
	ExtensionWorker,
	HandlerContext,
	HostJobInfo,
	InteractionRecord,
	JobSpec,
	MaintenanceBudget,
	MaintenanceReport,
	ModelEntry,
	NotifierContribution,
	ProviderContribution,
	PublishedHook,
	PublishedHookCall,
	PublishedHookResult,
	RunSettledEvent,
	Sharing,
	SigrunExtensionFactory,
	SigrunExtensionResult,
	SigrunHost,
	SlashCommand,
	WebuiBundleContribution,
} from "@sigrun/sigrun/extension";

// ---------------------------------------------------------------------------
// Field-level pins: the shapes are specific, not `unknown` — assignments
// that only compile against the real contract types.
// ---------------------------------------------------------------------------

const sharing: Sharing = { scope: "household", level: "read" };
const sharingLevel: "read" | "write" = sharing.level;

const worker: ExtensionWorker = {
	name: "curator",
	// wakeOn-only: `every` is not a field of the type (ruling 12).
	wakeOn: ["conversationIdle"],
	run: async (context, wake) => {
		const signal: AbortSignal | undefined = context.abortSignal;
		signal?.throwIfAborted();
		if (wake !== undefined) {
			const where: number = wake.conversationId;
			void where;
		}
	},
};

const job: JobSpec = {
	name: "nightly-prune",
	schedule: { cron: "0 3 * * *" },
	action: { kind: "task", task: "prune" },
};

const interaction: InteractionRecord = {
	kind: "gating.confirm",
	callId: "call-1",
	status: "pending",
	createdAt: 0,
	body: {
		v: 1,
		root: {
			type: "form",
			id: "ask",
			bind: "/values",
			mode: "submit",
			children: [
				{
					type: "choice",
					name: "decision",
					label: "allow this?",
					options: [
						{ id: "allow", label: "Allow", tone: "good" },
						{ id: "deny", label: "Deny", tone: "bad" },
					],
				},
			],
		},
	},
};

const ambient: AmbientRecord = {
	key: "acme",
	owner: "acme",
	place: "status",
	expires: "never",
	updatedAt: 0,
	body: { v: 1, root: { type: "markdown", text: "ok" } },
};
void ambient;

const user: DirectoryUserWire = {
	user: "alice",
	admin: true,
	createdAt: 0,
	source: "invite",
};
const userName: string = user.user;

const route: ExtensionRouteContribution = {
	method: "POST",
	path: "hook",
	auth: "public",
	handler: async (request, ctx) => {
		const body: string = await request.text();
		void ctx.host;
		void ctx.principal?.user;
		return Response.json({ received: body });
	},
};

const command: ExtensionCommandContribution = {
	name: "hello",
	description: "say hi",
	run: async (ctx) => {
		const id: number = ctx.conversationId;
		void id;
		void ctx.principal;
		void ctx.host;
		return { notice: `hi ${ctx.args}` };
	},
};

const notifier: NotifierContribution = {
	name: "acme-notify",
	notify: async (event, ctx) => {
		const title: string = event.title;
		void title;
		void event.url;
		void ctx.host;
	},
};

// The provider contribution, built the way a real plugin builds one
// (docs/extending.md "Contributing model providers"): a `createProvider`
// result with an empty BASELINE catalog (the purely-dynamic shape — the
// refresh fills it) and a synchronous readiness tracker.
const provider: Provider = createProvider({
	id: "acme",
	name: "Acme",
	auth: {
		apiKey: {
			name: "Acme API key",
			resolve: async () => undefined,
		},
	},
	models: [],
});

const contribution: ProviderContribution = {
	provider,
	defaultModel: { provider: "acme", modelId: "acme-1" },
	readiness: () => ({ status: "ready" }),
};

const bundle: WebuiBundleContribution = { name: "acme-webui", dir: "../webui" };

// A lifecycle payload read: the handler's event is the payload of the
// event the handler names, not a generic bag.
const createdPayload: ExtensionLifecyclePayload["conversationCreated"] = {
	conversationId: 7 as ConversationId,
};
const createdId: number = createdPayload.conversationId;

const onSettled = async (
	event: RunSettledEvent,
	api: Parameters<NonNullable<SigrunExtensionResult["runSettled"]>>[1],
	context: Parameters<NonNullable<SigrunExtensionResult["runSettled"]>>[2],
): Promise<void> => {
	const texts: readonly string[] = event.inputTexts;
	void texts;
	if (event.outcome.status === "answered") {
		const answerId: number = event.outcome.answerEntryId;
		void answerId;
		const entry = await api.entry(event.outcome.answerEntryId, context);
		void entry;
		return;
	}
	const reason: string = event.outcome.reason;
	void reason;
	context.abortSignal?.throwIfAborted();
};

void [sharingLevel, userName, createdId];

// ---------------------------------------------------------------------------
// The factory: a full result, every field, typed by the contract.
// ---------------------------------------------------------------------------

// A curation target (curator P7): the field-level pin — the target's
// shape is specific, not `unknown`, and the budget/report result types
// flow through `maintain`.
const curationTarget: CurationTarget = {
	name: "notes",
	tools: ["notes_write"],
	guidance: (user) => ["Put deploy lessons in the notes target.", user],
	undo: async (user: string, changeId: string, ctx: HandlerContext) => {
		void user;
		void changeId;
		ctx.abortSignal?.throwIfAborted();
	},
	maintain: async (
		user: string,
		ctx: HandlerContext,
		budget: MaintenanceBudget,
	): Promise<MaintenanceReport> => {
		const deadline: number = budget.deadline;
		const runs: number = budget.runs;
		void deadline;
		void runs;
		const result: CurationRunResult = await budget.run(
			"Prune stale notes",
			["notes_write"],
		);
		const status: "completed" | "cancelled" | "failed" | "deadline" =
			result.status;
		const text: string = result.text;
		void status;
		void text;
		ctx.abortSignal?.throwIfAborted();
		return { changes: [{ changeId: "change-1", summary: "pruned" }] };
	},
};

// The details.curation convention (P7/P8): a tool result's curation
// record shape.
const changeDetails: CurationChangeDetails = {
	changeId: "change-1",
	summary: "created acme-deploy",
};
void changeDetails.changeId;

// One recorded review hint (P9): the wrapper's capture record.
const hint: CurationHint = {
	id: "hint-1",
	tool: "notes_write",
	args: { text: "remember this" },
	at: "2026-10-31T00:00:00.000Z",
};
void hint.at;

// A published hook (knowledge C7): the field-level pin — schema-carrying,
// `run` takes the validated payload plus the call context.
const recallEcho: PublishedHook = {
	name: "recall.echo",
	description: "echo the text back",
	input: obj({ text: str() }, { open: true }),
	output: obj({ echo: str() }, { open: true }),
	run: async (payload: unknown, call: PublishedHookCall) => {
		const caller: string = call.caller;
		const user: string | undefined = call.user;
		const conversation: ConversationId | undefined = call.conversationId;
		const signal: AbortSignal | undefined = call.abortSignal;
		void caller;
		void user;
		void conversation;
		signal?.throwIfAborted();
		const text = (payload as { text: string }).text;
		return { echo: text };
	},
};

const factory: SigrunExtensionFactory = (host: SigrunHost) => {
	void host.stores.secrets;
	void host.stores.settings;
	void host.stores.paths.cache;

	const result: SigrunExtensionResult = {
		extension: defineExtension({
			name: "@acme/tool",
			sections: [section("acme-note", () => "acme tool loaded")],
		}),
		providers: [contribution],
		webuiBundles: [bundle],
		health: () => "ok",
		runSettled: onSettled,
		conversationCreated: async (event, _api, context) => {
			const id: number = event.conversationId;
			void id;
			context.abortSignal?.throwIfAborted();
			await host.seedInteraction(event.conversationId, interaction, context);
		},
		conversationForked: async (event) => {
			void event.childId;
			void event.parentId;
		},
		conversationArchived: async (event) => {
			void event.archived;
		},
		conversationIdle: async (event) => {
			void event.idleMs;
		},
		harnessShutdown: async () => {},
		userDeleted: async (event) => {
			const from: string = event.user;
			const to: string = event.transferTo;
			void from;
			void to;
		},
		interactionKinds: ["gating.confirm"],
		ambientKinds: ["acme"],
		workers: [worker],
		curationTargets: [curationTarget],
		publishedHooks: [recallEcho],
		jobs: [job],
		routes: [route],
		commands: [command],
		notifiers: [notifier],
	};

	// The host APIs the contract declares (the conversation/identity/
	// access surfaces land with their implementation): the SIGNATURES are
	// pinned here so the task that binds them cannot change them quietly.
	// `7 as ConversationId` stands in for an id the host returned — the
	// brand is opaque to an extension, which only passes ids around.
	void (async () => {
		const created: ConversationId = await host.conversations.create({
			owner: "alice",
			sharing: { scope: "private" },
			source: "acme",
			job: "ext:acme:nightly-prune",
		});
		const submitted = await host.conversations.submit(
			created,
			[{ type: "text", text: "hello" }],
			{ user: "alice", whenBusy: "followUp" },
		);
		const submittedId: number = submitted.id;
		void submittedId;
		const listed = await host.conversations.list({ owner: "alice" });
		void listed[0]?.name;
		const meta = await host.conversations.meta(created);
		void meta.name;
		const stop = await host.conversations.watch(created, (view) => {
			const viewId: number = view.conversation.id;
			void viewId;
		});
		await stop();

		const foundJob: HostJobInfo | undefined = await host.jobs.get(
			"ext:acme:nightly-prune",
		);
		if (foundJob !== undefined) {
			const jobState: HostJobInfo["state"] = foundJob.state;
			void jobState;
		}

		const users: readonly DirectoryUserWire[] = await host.users.list();
		void users;
		const found: DirectoryUserWire | undefined = await host.users.get("alice");
		void found;

		const access: Access = await host.access.accessOf(
			{ user: "bob" },
			{ owner: "alice", sharing: { scope: "household", level: "read" } },
		);
		void access;

		const acting: string | undefined = await host.identity.actingUser(created);
		void acting;

		// Gateway C4b: the files/models/commands surfaces.
		const uploaded: { path: string } = await host.conversations.upload(created, {
			name: "a.txt",
			mime: "text/plain",
			bytes: new Uint8Array([104, 105]),
		});
		const uploadedPath: string = uploaded.path;
		void uploadedPath;
		const read: { bytes: Uint8Array; mime?: string } =
			await host.conversations.readFile(created, uploaded.path);
		const readBytes: Uint8Array = read.bytes;
		const readMime: string | undefined = read.mime;
		void readBytes;
		void readMime;

		const models: readonly ModelEntry[] = await host.models.list();
		void models;

		const catalog: readonly SlashCommand[] = await host.commands.list();
		void catalog;

		// Knowledge C7: the published-hook surface — lookup + call, with the
		// result-union narrowing pinned.
		const published = host.publishedHooks.get("recall.echo");
		if (published !== undefined) {
			const provider: string = published.provider;
			void provider;
		}
		const called: PublishedHookResult = await host.publishedHooks.call(
			"recall.echo",
			{ text: "hi" },
			{ user: "alice", conversationId: created },
		);
		if (called.status === "ok") {
			const value: unknown = called.value;
			void value;
		}
		const runResult: { notice?: string } = await host.commands.run(
			created,
			"hello",
			"bob",
			{ user: "alice" },
		);
		const notice: string | undefined = runResult.notice;
		void notice;
	})();

	return result;
};

export default factory;
