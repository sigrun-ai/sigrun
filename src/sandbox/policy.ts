/** Build the complete, deterministic Landlock policy for one directory user. */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { agentEnv } from "../harness/agent-env.js";
import type { DirectoryUser } from "../harness/identity/users.js";
import { learnedSkillsDir } from "../curation/paths.js";
import type { ManagedPaths } from "./grants.js";
import { revalidate, validateGrantPath } from "./grants.js";

export interface UserPolicy {
	readonly user: string;
	readonly workspace: string;
	readonly home: string;
	readonly tmp: string;
	readonly ro: readonly string[];
	readonly rw: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly uid?: number;
	readonly gid?: number;
	readonly groups?: readonly number[];
	/** Directories the helper creates after switching to the mapped account. */
	readonly ensureDirs: readonly string[];
}

type PolicyFailure = { ok: false; reason: string };
type PolicyResult = { ok: true; policy: UserPolicy } | PolicyFailure;

function canonical(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function sortedUnique(paths: readonly string[]): string[] {
	return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
}

function sortedUniqueCanonical(paths: readonly string[]): string[] {
	return sortedUnique(
		paths.flatMap((path) => {
			const real = canonical(path);
			return real === undefined ? [] : [real];
		}),
	);
}

function inside(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function protectedRuntimePath(path: string, managed: ManagedPaths): boolean {
	const protectedPaths = [
		...Object.values(managed.roots),
		managed.storagePath,
		managed.coreRoot,
	];
	return protectedPaths.some((protectedPath) => {
		const real = canonical(protectedPath) ?? resolve(protectedPath);
		return inside(path, real) || inside(real, path);
	});
}

function filteredRuntimePaths(
	paths: readonly string[],
	managed: ManagedPaths | undefined,
): string[] {
	return paths.filter(
		(path) =>
			!inside("/dev/shm", path) &&
			(managed === undefined || !protectedRuntimePath(path, managed)),
	);
}

/**
 * The node binary directory plus every existing shared-library directory
 * reported by a trusted absolute ldd (/usr/bin/ldd, then /bin/ldd). Static
 * builds and loader failures fall back to the binary directory alone. Only
 * absolute ldd targets are read; virtual entries have no such target. All
 * candidates are realpath-canonicalized before deduplication and sorting.
 * The raw cache is keyed by execPath; protected-root filtering is per call,
 * so one managed layout can never reuse another layout's filtered result.
 */
export function nodeRuntimePaths(
	execPath: string = process.execPath,
	managed?: ManagedPaths,
	readLdd?: (loader: string, execPath: string) => string,
): string[] {
	const binaryDirectory = canonical(dirname(resolve(execPath)));
	// Injected loader output is a test seam, never a production cache identity.
	const cached = readLdd === undefined ? runtimePaths.get(execPath) : undefined;
	if (cached !== undefined) {
		return filteredRuntimePaths(cached, managed);
	}

	const paths = binaryDirectory === undefined ? [] : [binaryDirectory];
	const loader = ["/usr/bin/ldd", "/bin/ldd"].find((path) => existsSync(path));
	if (loader !== undefined) {
		try {
			const output = readLdd === undefined
				? execFileSync(loader, [execPath], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
					})
				: readLdd(loader, execPath);
			for (const match of output.matchAll(/=>\s+(\/[^\s]+)/g)) {
				const target = match[1];
				if (target !== undefined && isAbsolute(target)) {
					paths.push(dirname(target));
				}
			}
		} catch {
			// A static executable, a missing executable, or ldd failure adds nothing.
		}
	}
	const result = sortedUniqueCanonical(paths);
	if (readLdd === undefined) runtimePaths.set(execPath, result);
	return filteredRuntimePaths(result, managed);
}

const runtimePaths = new Map<string, string[]>();

/** Only the core module trees, never the core installation root itself. */
export function defaultModuleTrees(coreRoot: string): string[] {
	const code = existsSync(join(coreRoot, "dist"))
		? join(coreRoot, "dist")
		: join(coreRoot, "src");
	return [code, join(coreRoot, "shared"), join(coreRoot, "node_modules")];
}

/**
 * The worker's ESM scope resolution reads coreRoot/package.json even when
 * the entry lives in a granted module tree; an unreadable package config
 * is a fatal startup error, so the worker policy grants this one file.
 */
export function defaultPackageConfig(coreRoot: string): string {
	return join(coreRoot, "package.json");
}

/**
 * One per-user path against the grant validator (Task 10 exports it:
 * the workspace history's `workspaceRoot` resolves the SAME precedence
 * as `buildUserPolicy` and must refuse the same paths).
 */
export function validateUserPath(
	path: string,
	record: DirectoryUser,
	managed: ManagedPaths,
	inheritedFrom?: string,
): ReturnType<typeof validateGrantPath> {
	const candidate = canonical(path) ?? resolve(path);
	if (inside(candidate, "/dev/shm") || inside("/dev/shm", candidate)) {
		return { ok: false, reason: "path is or contains /dev/shm" };
	}
	return validateGrantPath(path, {
		managed,
		user: record.user,
		...(inheritedFrom === undefined ? {} : { inheritedFrom }),
	});
}

function failedStoredPath(
	record: DirectoryUser,
	managed: ManagedPaths,
): string | undefined {
	if (
		record.workspace !== undefined &&
		!validateUserPath(record.workspace, record, managed).ok
	) {
		return record.workspace;
	}
	return record.grants?.find(
		(grant) =>
			!validateUserPath(grant.path, record, managed, grant.inheritedFrom).ok,
	)?.path;
}

function invalidReason(path: string, reason: string): PolicyFailure {
	return { ok: false, reason: `${path}: ${reason}` };
}

function canonicalModuleTrees(
	trees: readonly string[],
	managed: ManagedPaths,
): { ok: true; paths: string[] } | PolicyFailure {
	const coreRoot = canonical(managed.coreRoot);
	if (coreRoot === undefined) {
		return invalidReason(managed.coreRoot, "core root cannot be resolved");
	}
	const paths: string[] = [];
	for (const tree of trees) {
		// Every path source is canonicalized, then checked by its KIND:
		// module trees are STRICT core descendants (never coreRoot itself);
		// runtime libraries exclude protected roots; user paths use the full
		// validator. A tree may neither sit inside nor contain a store root or
		// /dev/shm (defence in depth if coreRoot ever overlaps one); an ancestor
		// such as / is already excluded by the strict-descendant rule.
		const candidate = canonical(tree);
		if (candidate === undefined) {
			return invalidReason(tree, "module tree does not exist or cannot be resolved");
		}
		if (candidate === coreRoot || !inside(candidate, coreRoot)) {
			return invalidReason(tree, "module tree must be a strict descendant of coreRoot");
		}
		if (
			inside(candidate, "/dev/shm") ||
			inside("/dev/shm", candidate) ||
			Object.values(managed.roots).some((root) => {
				const protectedRoot = canonical(root) ?? resolve(root);
				return inside(candidate, protectedRoot) || inside(protectedRoot, candidate);
			})
		) {
			return invalidReason(tree, "module tree is inside a protected root or /dev/shm");
		}
		paths.push(candidate);
	}
	return { ok: true, paths };
}

/**
 * Character devices an agent shell must be able to WRITE. Redirecting to
 * /dev/null is open(O_WRONLY), gated by Landlock's WRITE_FILE right, so a
 * read-only rule on these breaks `>/dev/null`, `2>/dev/null` and
 * `command -v x >/dev/null`. They are device NODES (not directories), so a
 * rule on one grants only file rights over that one node.
 */
const WRITABLE_DEVICES = [
	"/dev/null",
	"/dev/zero",
	"/dev/full",
	"/dev/random",
	"/dev/urandom",
];

/** Build a user's grants and environment, or fail closed with the bad path. */
export function buildUserPolicy(
	record: DirectoryUser,
	ctx: {
		managed: ManagedPaths;
		/** Retained for the M1 caller contract; runtime discovery supersedes it. */
		nodeBinDir: string;
		moduleTrees: readonly string[];
		osAccount?: { uid: number; gid: number; groups: number[]; home: string };
	},
): PolicyResult {
	const validation = revalidate(record, ctx.managed);
	if (!validation.ok) {
		const path = failedStoredPath(record, ctx.managed);
		return {
			ok: false,
			reason: `${path ?? "stored workspace or grant"}: ${validation.reason}`,
		};
	}

	// EVERY per-user path passes the same validator before entering policy:
	// stored workspace/grants via revalidate, and workspace/home/jobs again below.
	// An osAccount home must validate BEFORE any directory is created.
	// tmp is the ONE sanctioned stateDir exception: it is derived only from
	// stateDir/sandbox/<user>/tmp and never silently routed around validation.
	const userArea = ctx.managed.userAreas(record.user);
	const requestedWorkspace = record.workspace ?? ctx.osAccount?.home ?? join(userArea, "workspace");
	const requestedHome = ctx.osAccount?.home ?? join(userArea, "home");
	const requestedJobs = join(userArea, "jobs");
	if (ctx.osAccount !== undefined) {
		const validation = validateUserPath(requestedHome, record, ctx.managed);
		if (!validation.ok) return invalidReason(requestedHome, validation.reason);
	}
	const tmp = join(ctx.managed.roots.stateDir, "sandbox", record.user, "tmp");
	for (const path of [requestedWorkspace, requestedHome, tmp, requestedJobs]) {
		if (ctx.osAccount !== undefined && (path === tmp || path === requestedJobs)) continue;
		mkdirSync(path, { recursive: true, mode: 0o700 });
	}
	// Curator A3: the owner's learned skills root exists and is granted
	// read-only below. Created here (the designed empty case is an absent
	// dir), validated like every other per-user path before entering
	// policy — never another user's root.
	const learned = learnedSkillsDir(userArea);
	mkdirSync(learned, { recursive: true, mode: 0o700 });
	const learnedValidation = validateUserPath(learned, record, ctx.managed);
	if (!learnedValidation.ok) {
		return invalidReason(learned, learnedValidation.reason);
	}
	const workspaceValidation = validateUserPath(requestedWorkspace, record, ctx.managed);
	if (!workspaceValidation.ok) {
		return invalidReason(requestedWorkspace, workspaceValidation.reason);
	}
	const homeValidation = validateUserPath(requestedHome, record, ctx.managed);
	if (!homeValidation.ok) return invalidReason(requestedHome, homeValidation.reason);
	const jobsValidation = ctx.osAccount === undefined
		? validateUserPath(requestedJobs, record, ctx.managed)
		: undefined;
	if (jobsValidation !== undefined && !jobsValidation.ok) {
		return invalidReason(requestedJobs, jobsValidation.reason);
	}
	const realTmp = canonical(tmp) ?? (ctx.osAccount === undefined
		? undefined
		: resolve(tmp));
	if (realTmp === undefined) return invalidReason(tmp, "path cannot be resolved");
	const realWorkspace = workspaceValidation.realpath;
	const realHome = homeValidation.realpath;
	const realJobs = jobsValidation?.realpath;

	// A source checkout that has ever been built has BOTH src/ and dist/;
	// defaultModuleTrees picks one while the worker entry may use the other
	// (dist worker.js when present, src worker.ts via tsx otherwise).
	// Grant whichever sibling code tree exists so both shapes stay readable.
	const siblingTree = join(ctx.managed.coreRoot, "src");
	const extraTrees =
		existsSync(siblingTree) && !ctx.moduleTrees.includes(siblingTree)
			? [...ctx.moduleTrees, siblingTree]
			: ctx.moduleTrees;
	const moduleTrees = canonicalModuleTrees(extraTrees, ctx.managed);
	if (!moduleTrees.ok) return moduleTrees;

	const grants = [];
	for (const grant of record.grants ?? []) {
		const result = validateUserPath(
			grant.path,
			record,
			ctx.managed,
			grant.inheritedFrom,
		);
		if (!result.ok) return invalidReason(grant.path, result.reason);
		grants.push({ ...grant, path: result.realpath });
	}
	// The pod's /tmp is granted writable so tools that hardcode it work
	// (see rw below). It must not overlap any managed root: a store or the
	// core install under /tmp would make one shared, all-users-writable
	// directory cover another user's workspace, the database or the running
	// code. No shipped layout does this (roots live on the data volume), so
	// rather than refusing the policy, such a layout simply goes without
	// the /tmp grant and keeps behaving as it did before.
	const sharedTmp: readonly string[] = protectedRuntimePath("/tmp", ctx.managed)
		? []
		: ["/tmp"];

	const rw = sortedUnique([
		realWorkspace,
		...grants.flatMap((grant) => (grant.access === "rw" ? [grant.path] : [])),
		realHome,
		realTmp,
		...(realJobs === undefined ? [] : [realJobs]),
		// The pod's /tmp, when it is safe to grant (see sharedTmp): tools that
		// hardcode /tmp instead of honouring TMPDIR (mktemp without a template,
		// scripts, build tools) need it writable. TMPDIR still points at the
		// per-user scratch dir.
		...sharedTmp,
		// Opening a character device for writing is a WRITE_FILE open, which
		// Landlock checks at open(2): a read-only rule makes every
		// `>/dev/null` and `2>/dev/null` fail with EACCES. Device nodes are
		// files, so a rule on them grants only file rights and cannot expose
		// anything else under /dev.
		...WRITABLE_DEVICES,
	]);
	const ro = sortedUnique([
		"/dev",
		"/dev/tty",
		"/dev/pts",
		"/usr",
		"/bin",
		"/sbin",
		"/lib",
		"/lib32",
		"/lib64",
		"/etc",
		"/opt",
		"/proc",
		"/sys",
		...nodeRuntimePaths(process.execPath, ctx.managed),
		...moduleTrees.paths,
		defaultPackageConfig(ctx.managed.coreRoot),
		...grants.flatMap((grant) => (grant.access === "ro" ? [grant.path] : [])),
		// Curator A3: read access to the owner's own learned skills (support
		// files are read with ordinary file tools); writes go through P3.
		learnedValidation.realpath,
	]);
	const env = agentEnv();
	delete env.SSH_AUTH_SOCK;
	env.HOME = realHome;
	env.TMPDIR = realTmp;
	env.USER = record.user;

	const policy: UserPolicy = {
		user: record.user,
		workspace: realWorkspace,
		home: realHome,
		tmp: realTmp,
		ro,
		rw,
		ensureDirs: ctx.osAccount === undefined ? [] : [realTmp],
		env,
	};
	if (ctx.osAccount !== undefined) {
		return {
			ok: true,
			policy: {
				...policy,
				uid: ctx.osAccount.uid,
				gid: ctx.osAccount.gid,
				groups: ctx.osAccount.groups,
			},
		};
	}
	return { ok: true, policy };
}
