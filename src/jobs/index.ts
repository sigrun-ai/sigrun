/**
 * Jobs Task 3 — the `JobsService`: the service surface over the three
 * job record families (spec §8.3 + §8.4's service half; Task 4 owns the
 * routes).
 *
 * ONE object per opened harness, constructed at boot and exposed as
 * `OpenedHarness.jobs`. Every method is a thin composition over the
 * Task-2 primitives (`writeJobChange`, `scanJobs`, `listRuns`,
 * `listRevisions`, `patchJob`, `pruneHistory`) plus the Task-3
 * reconciliation (`reconcileJobs` — every API write reconciles that one
 * job) and `fireJob` (run-now).
 *
 * - `list`/`get`/`runs`/`revisions` READ records only — the job record
 *   is the listing table; task records are never enumerated for
 *   listing, and `runs`/`revisions` still answer for a RETIRED job
 *   until retention trims them.
 * - `createApi`/`updateApi`/`deleteApi`/`transfer` WRITE through
 *   `writeJobChange` (version bump + revision, one commit); declared
 *   ids (`file:`/`ext:`) throw {@link JobDeclaredError}.
 * - `runNow` fires `fireJob` with the manual fire key.
 * - `reconcile` delegates to {@link reconcileJobs} (boot's post-resume
 *   call and the ownership participant's follow-up).
 *
 * `access` on the wire rows is NOT computed here — the route derives it
 * per principal (§5.9 `accessOf`); the service serves raw rows.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import type {
	JobRevisionWire,
	JobRunWire,
	JobSpec,
	JobWire,
} from "@sigrun/shared/jobs";
import {
	JobDoc,
	listRevisions,
	listRuns,
	patchJob,
	pruneHistory,
	readJob,
	scanJobs,
	writeJobChange,
	type JobRecord,
} from "./docs.js";
import { fireJob, type JobRuntimeDeps } from "./fire.js";
import {
	reconcileJobs,
	createExecutor,
	liveScheduleTasksByJob,
	type ReconcileSources,
} from "./reconcile.js";
import { removeJobState, warnJobStateRemoval } from "./state-dir.js";
import { specHash } from "./spec.js";
import type { SettingsFile } from "../harness/settings.js";

/** Thrown when an API write targets a `file:`/`ext:` job id (409 `job_declared`). */
export class JobDeclaredError extends Error {
	constructor(id: string) {
		super(`job ${id} is declared by its source — edit the source instead`);
		this.name = "JobDeclaredError";
	}
}

/** Thrown when an API write targets a missing job. */
export class JobNotFoundError extends Error {
	constructor(id: string) {
		super(`job ${id} does not exist`);
		this.name = "JobNotFoundError";
	}
}

/** Thrown when `resume` targets a job that is not restart-limited (409 `not_blocked`). */
export class JobNotBlockedError extends Error {
	constructor(id: string) {
		super(`job ${id} is not blocked by the restart limit`);
		this.name = "JobNotBlockedError";
	}
}

/**
 * The `job.changed` publish hook (W4 Task 4): invoked with the job id
 * after EVERY job-record change — from ANY path (this service's API
 * writes, the executor's status patches, the observers' settles, the
 * transfer rewrites, reconciliation, retirements). Boot wires the
 * EventHub publish here; injected so the service stays hub-agnostic.
 */
export type JobOnChange = (jobId: string) => void;

/** The live `jobHistory` limits (spec §8.1, ruling 14 — read per call). */
function historyLimits(
	settings: () => SettingsFile,
): { runs: number; revisions: number } {
	const jobHistory = settings().jobHistory;
	return {
		runs: jobHistory?.runs ?? 50,
		revisions: jobHistory?.revisions ?? 50,
	};
}

/** The wire row of a record (access left for the caller: the ROUTE
 *  computes it per principal; the raw row carries the neutral default).
 *  Exported for boot's `job.changed` publication (W4 Task 4). The
 *  effective owner is resolved by the caller; the stored record and its
 *  spec hash remain untouched (spec §6.5). */
export function jobWireOf(
	id: string,
	record: JobRecord,
	owner: string | undefined,
): JobWire {
	return {
		id,
		name: record.spec.name,
		source: record.source,
		...(record.spec.description === undefined
			? {}
			: { description: record.spec.description }),
		...(owner === undefined ? {} : { owner }),
		...(record.sharing === undefined
			? {}
			: { sharing: JSON.parse(JSON.stringify(record.sharing)) }),
		schedule: record.spec.schedule,
		action: record.spec.action,
		enabled: record.enabled,
		state: record.state,
		...(record.reason === undefined ? {} : { reason: record.reason }),
		version: record.version,
		...(record.nextRun === undefined ? {} : { nextRun: record.nextRun }),
		...(record.lastRun === undefined
			? {}
			: { lastRun: record.lastRun }),
		// The route computes access per principal; the service's raw row
		// carries the neutral default.
		access: "write",
	};
}

export interface JobsServiceDeps {
	readonly harness: Harness;
	/** `OpenedHarness.storage` — the records-only scans' handle. */
	readonly storage: Storage;
	/** The fire deps (clock, tz, models, registry). */
	readonly runtime: JobRuntimeDeps;
	/** Resolve absent/orphaned owners against the live directory (§6.5). */
	readonly effectiveOwner: (owner: string | undefined) => string | undefined;
	/** The root conversation id — the schedule tasks' owner. */
	readonly rootId: number;
	/** The declared sources, read live per reconcile. */
	readonly sources: () => ReconcileSources;
	/** The selected record owner's persistent job-state root. */
	readonly jobsRoot?: (owner: string | undefined) => string | undefined;
	/** The settings store's live read (jobHistory). */
	readonly settings: () => SettingsFile;
	/**
	 * The `job.changed` publish hook (W4 Task 4): called with the job id
	 * after every `sigrun.job` record change the harness commits, from
	 * any writer. Boot wires the EventHub publish. Optional so pre-wire
	 * callers (Task 3's tests) boot unchanged — absent means no
	 * observation, never partial observation.
	 */
	readonly onChange?: JobOnChange;
}

export interface JobsService {
	list(): Promise<JobWire[]>;
	get(id: string): Promise<JobWire | undefined>;
	createApi(spec: JobSpec, owner: string | undefined): Promise<JobWire>;
	updateApi(
		id: string,
		patch: Partial<JobSpec> & { enabled?: boolean },
		changedBy: string,
	): Promise<JobWire>;
	runs(id: string, limit: number): Promise<JobRunWire[]>;
	revisions(id: string): Promise<JobRevisionWire[]>;
	deleteApi(id: string, changedBy: string): Promise<void>;
	/** Clear persistent state for any live job, without changing its record. */
	resetState(id: string): Promise<void>;
	/**
	 * The resolved job-state root for one owner (the same resolution
	 * `resetState`/delete/reconcile use before removal) — exposed so the
	 * transfer catch-path warning names the REAL root, never a guessed
	 * layout.
	 */
	jobStateRoot(owner: string | undefined): string | undefined;
	runNow(id: string): Promise<{
		outcome: "running" | "skipped" | "blocked";
		conversationId?: number;
	}>;
	/**
	 * Re-arm a restart-limited job (D2): state `waiting`, `reason`
	 * cleared, and the executor recreated through reconcile's
	 * `createExecutor` path. Works for every source (api, file,
	 * extension). Throws {@link JobNotFoundError} for an unknown id and
	 * {@link JobNotBlockedError} unless the record is exactly
	 * `state: "blocked", reason: "restart_limit"`.
	 */
	resume(id: string): Promise<JobWire>;
	reconcile(): Promise<void>;
}

/** Create the service (boot constructs exactly one per opened harness). */
export function createJobsService(deps: JobsServiceDeps): JobsService {
	const ctx: Context = BACKGROUND_CONTEXT;
	const limits = (): { runs: number; revisions: number } =>
		historyLimits(deps.settings);
	const wireOf = (id: string, record: JobRecord): JobWire =>
		jobWireOf(id, record, deps.effectiveOwner(record.owner));
	const stateRoot = (owner: string | undefined): string | undefined =>
		deps.jobsRoot?.(owner);
	const removeStateBestEffort = async (
		root: string | undefined,
		id: string,
	): Promise<void> => {
		try {
			await removeJobState(root, id);
		} catch (error) {
			warnJobStateRemoval("job state", root, id, error);
		}
	};

	// `job.changed` observation (W4 Task 4): ONE commit subscription over
	// the `sigrun.job` family invokes the injected hook after EVERY record
	// change — the service's own API writes, the executor's status patches
	// (task.ts), the run-settle observers, the ownership transfer, and
	// reconciliation's declared upserts/retires all land through
	// `harness.commit` on this doc family, so no call-site threading can
	// miss a path. Per-call-site hooks would double-publish against this;
	// the subscription is the only publish trigger.
	if (deps.onChange !== undefined) {
		const onChange = deps.onChange;
		deps.harness.observeCommits({
			advance: (publication) => {
				try {
					const seen = new Set<string>();
					for (const change of publication.changes) {
						if (change.type !== "document") continue;
						if (change.record.kind !== JobDoc.definition.kind) continue;
						const jobId = change.record.key;
						if (jobId === undefined || seen.has(jobId)) continue;
						seen.add(jobId);
						onChange(jobId);
					}
				} catch (error) {
					console.error("jobs/index: commit observer failed", error);
				}
			},
			end: (end) => {
				if (end.kind === "ended") return;
				if (end.kind === "failed" && end.error instanceof Error && end.error.message === "session closed") return;
				console.error("jobs/index: commit observation failed", end.kind === "failed" ? end.error : end);
			},
		});
	}

	/** Reconcile that one job's executor after a write. */
	const reconcileOne = async (): Promise<void> =>
		await reconcileJobs(
			{
				harness: deps.harness,
				storage: deps.storage,
				runtime: deps.runtime,
				rootId: deps.rootId,
				sources: deps.sources,
				...(deps.jobsRoot === undefined ? {} : { jobsRoot: deps.jobsRoot }),
			},
			ctx,
		);

	return {
		async list(): Promise<JobWire[]> {
			const records = await scanJobs(deps.storage, ctx);
			return records.map(({ id, record }) => wireOf(id, record));
		},

		async get(id: string): Promise<JobWire | undefined> {
			const record = await readJob(deps.harness, id, ctx);
			return record === undefined ? undefined : wireOf(id, record);
		},

		async createApi(
			spec: JobSpec,
			owner: string | undefined,
		): Promise<JobWire> {
			const id = `api:${crypto.randomUUID()}`;
			const hash = specHash(id, spec);
			const nowIso = new Date(deps.runtime.now()).toISOString();
			await deps.harness.commit(
				async (tx) => {
					await writeJobChange(
						tx,
						id,
						{
							source: "api",
							spec: JSON.parse(JSON.stringify(spec)),
							// The record's owner is the SERVER-STAMPED creator (the
						// route passes principal.user; a body-carried spec.owner
						// never reaches here — the route strips it, §5.9). The
						// record's sharing mirrors spec.sharing exactly like a
						// declared record (the PATCH share surface).
							...(owner === undefined ? {} : { owner }),
							...(spec.sharing === undefined ? {} : { sharing: spec.sharing }),
							enabled: spec.enabled ?? true,
							createdAt: nowIso,
							hash,
							state: "waiting",
						},
						owner ?? "api",
						nowIso,
					);
				},
				ctx,
			);
			await pruneHistory(
				deps.storage,
				deps.harness,
				id,
				limits(),
				ctx,
			);
			await reconcileOne();
			const record = await readJob(deps.harness, id, ctx);
			if (record === undefined) throw new JobNotFoundError(id);
			return wireOf(id, record);
		},

		async updateApi(
			id: string,
			patch: Partial<JobSpec> & { enabled?: boolean },
			changedBy: string,
		): Promise<JobWire> {
			const prior = await readJob(deps.harness, id, ctx);
			if (prior === undefined) throw new JobNotFoundError(id);
			if (prior.source !== "api") throw new JobDeclaredError(id);
			const spec: JobSpec = {
				...prior.spec,
				...patch,
			};
			const enabled = patch.enabled ?? prior.enabled;
			const hash = specHash(id, spec);
			const nowIso = new Date(deps.runtime.now()).toISOString();
			await deps.harness.commit(
				async (tx) => {
					await writeJobChange(
						tx,
						id,
						{
							source: "api",
							spec: JSON.parse(JSON.stringify(spec)),
							// The record's owner is preserved (the transfer path and
						// the create stamp own it; a PATCH body carrying `owner` is
						// rejected at the route, §5.9's server-stamped posture),
							// while sharing mirrors the MERGED spec's sharing — the
						// PATCH share surface (a patch without `sharing` keeps the
						// prior share through the spread merge).
							...(prior.owner === undefined ? {} : { owner: prior.owner }),
							...(spec.sharing === undefined ? {} : { sharing: spec.sharing }),
							enabled,
							createdAt: prior.createdAt,
							hash,
							// Status fields the caller omitted are preserved
							// by writeJobChange's draft-merge; state resets to
							// waiting so a re-enable's executor re-derives it.
							state: enabled ? "waiting" : "disabled",
						},
						changedBy,
						nowIso,
					);
				},
				ctx,
			);
			await pruneHistory(
				deps.storage,
				deps.harness,
				id,
				limits(),
				ctx,
			);
			await reconcileOne();
			const record = await readJob(deps.harness, id, ctx);
			if (record === undefined) throw new JobNotFoundError(id);
			return wireOf(id, record);
		},

		async runs(id: string, limit: number): Promise<JobRunWire[]> {
			return await listRuns(deps.storage, id, Math.max(0, limit), ctx);
		},

		async revisions(id: string): Promise<JobRevisionWire[]> {
			return await listRevisions(deps.storage, id, ctx);
		},

		async deleteApi(id: string, changedBy: string): Promise<void> {
			const prior = await readJob(deps.harness, id, ctx);
			if (prior === undefined) throw new JobNotFoundError(id);
			if (prior.source !== "api") throw new JobDeclaredError(id);
			// Resolve against the prior owner: the retiring commit removes the
			// record, and state cleanup must not fall back to another user.
			const root = stateRoot(prior.owner);
			const nowIso = new Date(deps.runtime.now()).toISOString();
			await deps.harness.commit(
				async (tx) => {
					// The final `enabled:false` revision, then the retire.
					await writeJobChange(
						tx,
						id,
						{ ...prior, enabled: false },
						changedBy,
						nowIso,
					);
					await tx.retireDoc(JobDoc, id);
				},
				ctx,
			);
			await removeStateBestEffort(root, id);
			await reconcileOne();
		},

		async resetState(id: string): Promise<void> {
			const record = await readJob(deps.harness, id, ctx);
			if (record === undefined) throw new JobNotFoundError(id);
			// Unlike delete/transfer/reconcile, an explicit reset surfaces I/O
			// failure to its caller; it never rewrites or retires the job.
			await removeJobState(stateRoot(record.owner), id);
		},

		jobStateRoot(owner: string | undefined): string | undefined {
			return stateRoot(owner);
		},

		async runNow(id: string): Promise<{
			outcome: "running" | "skipped" | "blocked";
			conversationId?: number;
		}> {
			// ONE clock reading: the manual fire key and the run's fireAt must
			// agree — the settle path re-derives the run-record key from
			// fireAt, and two readings would write the settle under a
			// different key than the fire stored the run under.
			const now = deps.runtime.now();
			const fireKey = `${id}:manual:${now}`;
			return await fireJob(deps.runtime, id, fireKey, now, ctx);
		},

		async resume(id: string): Promise<JobWire> {
			const prior = await readJob(deps.harness, id, ctx);
			if (prior === undefined) throw new JobNotFoundError(id);
			if (prior.state !== "blocked" || prior.reason !== "restart_limit") {
				throw new JobNotBlockedError(id);
			}
			// Re-arm: waiting + no reason, then the executor through the
			// SAME creation path reconcile uses.
			await patchJob(
				deps.harness,
				id,
				(draft) => {
					draft.state = "waiting";
					delete draft.reason;
				},
				ctx,
			);
			const rearmed = await readJob(deps.harness, id, ctx);
			if (rearmed === undefined) throw new JobNotFoundError(id);
			// Double-executor guard: if a live executor with the record's
			// hash already exists (a raced reconcile created one between the
			// block and the resume), reuse it instead of creating a second.
			const live = await liveScheduleTasksByJob(deps.storage, ctx);
			const existing = (live.get(id) ?? []).find(
				(task) =>
					(task.input as { hash?: unknown }).hash === rearmed.hash,
			);
			if (existing === undefined) {
				await createExecutor(
					{
						harness: deps.harness,
						storage: deps.storage,
						runtime: deps.runtime,
						rootId: deps.rootId,
						sources: deps.sources,
						...(deps.jobsRoot === undefined
							? {}
							: { jobsRoot: deps.jobsRoot }),
					},
					id,
					rearmed,
					ctx,
				);
			}
			const record = await readJob(deps.harness, id, ctx);
			if (record === undefined) throw new JobNotFoundError(id);
			return wireOf(id, record);
		},

		reconcile: reconcileOne,
	};
}

export { reconcileJobs } from "./reconcile.js";
