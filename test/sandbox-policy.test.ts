/** Multi-user M1 Task 4: the exact per-user Landlock grant and env policy. */

import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, test } from "vitest";
import { SELF_TEST_READER } from "../src/sandbox/availability.js";

const execFileAsync = promisify(execFile);
import type { DirectoryUser } from "../src/harness/identity/users.js";
import type { ManagedPaths } from "../src/sandbox/grants.js";
import {
	buildUserPolicy,
	defaultModuleTrees,
	defaultPackageConfig,
	nodeRuntimePaths,
} from "../src/sandbox/policy.js";

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "sigrun-sandbox-policy-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** The character devices an agent shell must be able to WRITE: redirecting
 * to /dev/null is an open(O_WRONLY), which Landlock gates on WRITE_FILE. */
const WRITABLE_DEVICES = [
	"/dev/null",
	"/dev/zero",
	"/dev/full",
	"/dev/random",
	"/dev/urandom",
];

function record(user = "alice"): DirectoryUser {
	return { user, admin: false, createdAt: 1, source: "cli" };
}

/** A managed layout rooted at `base` — by default a fresh dir under
 * os.tmpdir() (registered for cleanup). Pass `base` to place the stores
 * somewhere else, e.g. outside /tmp; the caller then owns its removal. */
async function fixture(base?: string): Promise<{
	managed: ManagedPaths;
	moduleTrees: string[];
	coreRoot: string;
}> {
	const dir = base === undefined ? await tempDir() : join(base, "layout");
	const coreRoot = join(dir, "core");
	const managed: ManagedPaths = {
		roots: {
			configDir: join(dir, "config"),
			dataDir: join(dir, "data"),
			cacheDir: join(dir, "cache"),
			stateDir: join(dir, "state"),
		},
		storagePath: join(dir, "data", "sigrun.db"),
		coreRoot,
		userAreas: (user) => join(dir, "data", "users", user),
	};
	await Promise.all(
		[...Object.values(managed.roots), coreRoot].map((path) =>
			mkdir(path, { recursive: true }),
		),
	);
	const moduleTrees = defaultModuleTrees(coreRoot);
	await Promise.all(moduleTrees.map((path) => mkdir(path, { recursive: true })));
	return { managed, moduleTrees, coreRoot };
}

function policyFor(user: DirectoryUser, init: {
	managed: ManagedPaths;
	moduleTrees: readonly string[];
	osAccount?: { uid: number; gid: number; groups: number[]; home: string };
}) {
	return buildUserPolicy(user, {
		managed: init.managed,
		nodeBinDir: "/ignored/by/runtime/discovery",
		moduleTrees: init.moduleTrees,
		osAccount: init.osAccount,
	});
}

describe("buildUserPolicy", () => {
	test("a plain user gets exactly the specified rw and ro paths, stable-sorted", async () => {
		const { managed, moduleTrees, coreRoot } = await fixture();
		const result = policyFor(record(), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const workspace = managed.userAreas("alice") + "/workspace";
		const home = managed.userAreas("alice") + "/home";
		const tmp = join(managed.roots.stateDir, "sandbox", "alice", "tmp");
		expect(result.policy.user).toBe("alice");
		expect(result.policy.workspace).toBe(workspace);
		expect(result.policy.home).toBe(home);
		expect(result.policy.tmp).toBe(tmp);
		const jobs = managed.userAreas("alice") + "/jobs";
		// This fixture roots every managed store under os.tmpdir(), so the
		// shared /tmp grant is correctly withheld here (it would cover the
		// stores); the non-/tmp fixture below covers the granted branch.
		expect([...result.policy.rw].sort()).toEqual(
			[
				workspace,
				home,
				tmp,
				jobs,
				// Writing a character device is a WRITE_FILE open, so every device
				// the agent may write (>/dev/null, 2>/dev/null) needs rw, not ro.
				...WRITABLE_DEVICES,
			].sort(),
		);
		expect(result.policy.rw).toEqual([...result.policy.rw].sort());
		expect([...result.policy.ro].sort()).toEqual(
			[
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
				...nodeRuntimePaths(),
				...moduleTrees,
				defaultPackageConfig(coreRoot),
				// Curator A3: the owner's learned skills root is read-only.
				managed.userAreas("alice") + "/skills",
			].filter((path, index, paths) => paths.indexOf(path) === index).sort(),
			);
		expect(result.policy.ro).toEqual([...result.policy.ro].sort());
		for (const forbidden of [
			"/dev/shm",
			coreRoot,
			managed.roots.configDir,
			managed.roots.dataDir,
			managed.roots.cacheDir,
			managed.roots.stateDir,
			managed.storagePath,
		]) {
			expect(result.policy.rw).not.toContain(forbidden);
			expect(result.policy.ro).not.toContain(forbidden);
		}
		expect(result.policy.uid).toBeUndefined();
		expect(result.policy.gid).toBeUndefined();
		expect(result.policy.groups).toBeUndefined();
	});

	// Regression: a read-only rule on a device node blocks `>/dev/null` and
	// `2>/dev/null` (open for write = WRITE_FILE), which breaks nearly every
	// shell idiom. A policy that merely LISTS the devices proves nothing.
	test("every writable device is rw, never only ro; /tmp is withheld over stores", async () => {
		const { managed, moduleTrees } = await fixture();
		const result = policyFor(record(), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		for (const device of WRITABLE_DEVICES) {
			expect(result.policy.rw, `${device} must be writable`).toContain(device);
			expect(result.policy.ro, `${device} must not be read-only`).not.toContain(device);
		}
		// The fixture lives under /tmp, so granting /tmp would hand every user
		// a writable directory over the stores: withheld entirely, not ro.
		expect(result.policy.rw).not.toContain("/tmp");
		expect(result.policy.ro).not.toContain("/tmp");
		// The reason devices were ever made read-only: /dev/shm must stay denied.
		expect(result.policy.rw).not.toContain("/dev/shm");
		expect(result.policy.ro).not.toContain("/dev/shm");
	});

	// The shipped layouts (chart PVC at /data, compose named volume) keep every
	// store off /tmp, so the pod's /tmp emptyDir is granted: mktemp and scripts
	// that hardcode /tmp work. Proven with a fixture outside os.tmpdir().
	// This test must FAIL, never skip, if that fixture cannot be made: a skip
	// here would read as green while the granted branch goes untested.
	test("/tmp is granted rw when no managed root sits under it", async () => {
		// A scratch location outside /tmp: the test file's own directory (the
		// repo checkout), removed afterwards. Not os.tmpdir() — that is the
		// very tree this test needs to be outside of.
		const outside = await mkdtemp(join(import.meta.dirname, ".sandbox-policy-"));
		cleanups.push(() => rm(outside, { recursive: true, force: true }));
		const { managed, moduleTrees } = await fixture(outside);
		expect(outside.startsWith(`${realpathSync(tmpdir())}/`)).toBe(false);
		const result = policyFor(record(), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.rw).toContain("/tmp");
		expect(result.policy.ro).not.toContain("/tmp");
		for (const device of WRITABLE_DEVICES) {
			expect(result.policy.rw).toContain(device);
		}
	});

	test("an osAccount user gets the same writable devices", async () => {
		const { managed, moduleTrees } = await fixture();
		const osHome = join(await tempDir(), "os-home");
		await mkdir(osHome);
		const result = policyFor(record("bob"), {
			managed,
			moduleTrees,
			osAccount: { uid: 1001, gid: 1002, groups: [1002], home: osHome },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// This fixture is /tmp-rooted, so /tmp is withheld (see above); the
		// devices are granted regardless of the osAccount switch.
		for (const path of WRITABLE_DEVICES) {
			expect(result.policy.rw).toContain(path);
			expect(result.policy.ro).not.toContain(path);
		}
	});

	test("creates workspace, home, jobs, and tmp as 0700, without creating grant paths", async () => {
		const { managed, moduleTrees } = await fixture();
		const result = policyFor(record(), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const jobs = join(managed.userAreas("alice"), "jobs");
		for (const path of [result.policy.workspace, result.policy.home, result.policy.tmp, jobs]) {
			expect((await stat(path)).mode & 0o777).toBe(0o700);
		}
		expect(result.policy.rw).toContain(await realpath(jobs));
		const missingGrant = join(await tempDir(), "never-create-this-grant");
		const missing = policyFor(
			{ ...record(), grants: [{ path: missingGrant, access: "rw" }] },
			{ managed, moduleTrees },
		);
		expect(missing.ok).toBe(false);
		expect(existsSync(missingGrant)).toBe(false);
	});

	test("uses a stored workspace and partitions grants by access", async () => {
		const { managed, moduleTrees } = await fixture();
		const dir = await tempDir();
		const workspace = join(dir, "stored-workspace");
		const rwGrant = join(dir, "rw-grant");
		const roGrant = join(dir, "ro-grant");
		await Promise.all([workspace, rwGrant, roGrant].map((path) => mkdir(path)));
		const result = policyFor(
			{
				...record(),
				workspace,
				grants: [
					{ path: rwGrant, access: "rw" },
					{ path: roGrant, access: "ro" },
				],
			},
			{ managed, moduleTrees },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.workspace).toBe(await realpath(workspace));
		expect(result.policy.rw).toContain(rwGrant);
		expect(result.policy.rw).not.toContain(roGrant);
		expect(result.policy.ro).toContain(roGrant);
		expect(result.policy.ro).not.toContain(rwGrant);
	});

	test("an inherited foreign user-area grant is accepted into the recipient's rw policy", async () => {
		const { managed, moduleTrees } = await fixture();
		const inherited = join(managed.userAreas("alice"), "workspace");
		await mkdir(inherited, { recursive: true });
		const result = policyFor(
			{
				...record("bob"),
				grants: [{ path: inherited, access: "rw", inheritedFrom: "alice" }],
			},
			{ managed, moduleTrees },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.rw).toContain(await realpath(inherited));
	});

	test("an osAccount changes home and carries uid, gid, and groups", async () => {
		const { managed, moduleTrees } = await fixture();
		const osHome = join(await tempDir(), "os-home");
		await mkdir(osHome);
		const result = policyFor(record("bob"), {
			managed,
			moduleTrees,
			osAccount: { uid: 1001, gid: 1002, groups: [1002, 2000], home: osHome },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.home).toBe(osHome);
		expect(result.policy.workspace).toBe(osHome);
		expect(result.policy.ensureDirs).toEqual([result.policy.tmp]);
		expect(existsSync(result.policy.tmp)).toBe(false);
		expect(result.policy.rw).toContain(result.policy.tmp);
		expect(result.policy.rw).toContain(osHome);
		expect(result.policy.rw).not.toContain(managed.userAreas("bob") + "/home");
		expect(result.policy.rw).not.toContain(managed.userAreas("bob") + "/jobs");
		expect(result.policy.uid).toBe(1001);
		expect(result.policy.gid).toBe(1002);
		expect(result.policy.groups).toEqual([1002, 2000]);
	});

	test("a plain record creates tmp itself and does not defer it to the helper", async () => {
		const { managed, moduleTrees } = await fixture();
		const result = policyFor(record(), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.ensureDirs).toEqual([]);
		expect(existsSync(result.policy.tmp)).toBe(true);
	});

	test.each([
		["core root", (managed: ManagedPaths) => managed.coreRoot],
		["store root", (managed: ManagedPaths) => managed.roots.configDir],
		["storage path", (managed: ManagedPaths) => managed.storagePath],
	])("an osAccount home at the %s is refused without creating a policy", async (_label, homeFor) => {
		const { managed, moduleTrees } = await fixture();
		const home = homeFor(managed);
		const result = policyFor(record("bob"), {
			managed,
			moduleTrees,
			osAccount: { uid: 1001, gid: 1002, groups: [1002], home },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toContain(home);
		expect("policy" in result).toBe(false);
	});

	test.skipIf(process.platform !== "linux")("an osAccount home at /dev/shm is refused without creating a policy", async () => {
		const { managed, moduleTrees } = await fixture();
		const result = policyFor(record("bob"), {
			managed,
			moduleTrees,
			osAccount: { uid: 1001, gid: 1002, groups: [1002], home: "/dev/shm" },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toContain("/dev/shm");
		expect("policy" in result).toBe(false);
	});

	test.skipIf(process.platform !== "linux")("a stored /dev/shm grant is refused rather than entering the policy", async () => {
		const { managed, moduleTrees } = await fixture();
		const result = policyFor(
			{ ...record(), grants: [{ path: "/dev/shm", access: "rw" }] },
			{ managed, moduleTrees },
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toContain("/dev/shm");
	});

	test("env removes SSH_AUTH_SOCK and overrides HOME, TMPDIR, and USER", async () => {
		const { managed, moduleTrees } = await fixture();
		const before = new Map(
			["SSH_AUTH_SOCK", "HOME", "TMPDIR", "USER", "SIGRUN_API_TOKEN", "LC_TEST"].map(
				(key) => [key, process.env[key]],
			),
		);
		try {
			process.env.SSH_AUTH_SOCK = "/service/account/agent.sock";
			process.env.HOME = "/service/home";
			process.env.TMPDIR = "/service/tmp";
			process.env.USER = "service";
			process.env.SIGRUN_API_TOKEN = "must-not-leak";
			process.env.LC_TEST = "C";
			const result = policyFor(record("carol"), { managed, moduleTrees });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.policy.env).not.toHaveProperty("SSH_AUTH_SOCK");
			expect(Object.hasOwn(result.policy.env, "SSH_AUTH_SOCK")).toBe(false);
			expect(result.policy.env).not.toHaveProperty("SIGRUN_API_TOKEN");
			expect(result.policy.env.HOME).toBe(result.policy.home);
			expect(result.policy.env.TMPDIR).toBe(result.policy.tmp);
			expect(result.policy.env.USER).toBe("carol");
			expect(result.policy.env.LC_TEST).toBe("C");
		} finally {
			for (const [key, value] of before) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	test("a stored grant that now fails revalidation returns no policy and names its path", async () => {
		const { managed, moduleTrees } = await fixture();
		const grant = join(await tempDir(), "formerly-safe-grant");
		await mkdir(grant);
		const user = { ...record(), grants: [{ path: grant, access: "rw" as const }] };
		const moved: ManagedPaths = {
			...managed,
			roots: { ...managed.roots, dataDir: join(grant, "new-data") },
		};
		const result = policyFor(user, { managed: moved, moduleTrees });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result).toEqual({ ok: false, reason: expect.stringContaining(grant) });
		expect("policy" in result).toBe(false);
	});
});

describe("caller-supplied moduleTrees", () => {
	test.each([
		["filesystem root", () => "/"],
		["configDir", (managed: ManagedPaths) => managed.roots.configDir],
		["store root", (managed: ManagedPaths) => managed.roots.cacheDir],
		["coreRoot itself", (managed: ManagedPaths) => managed.coreRoot],
	])("rejects the %s and names the offending path", async (_label, treeFor) => {
		const { managed, coreRoot } = await fixture();
		const tree = treeFor(managed);
		const result = buildUserPolicy(record(), {
			managed,
			nodeBinDir: "/ignored",
			moduleTrees: [join(coreRoot, "src"), tree],
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toContain(tree);
		expect("policy" in result).toBe(false);
	});

	test.skipIf(!existsSync("/dev/shm"))("rejects /dev/shm and names the offending path", async () => {
		const { managed, coreRoot } = await fixture();
		const result = buildUserPolicy(record(), {
			managed,
			nodeBinDir: "/ignored",
			moduleTrees: [join(coreRoot, "src"), "/dev/shm"],
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toContain("/dev/shm");
	});

	test.skipIf(!existsSync("/dev/shm"))("rejects a module-tree ancestor of /dev/shm", async () => {
		const { managed, coreRoot } = await fixture();
		const result = buildUserPolicy(record(), {
			managed,
			nodeBinDir: "/ignored",
			moduleTrees: [join(coreRoot, "src"), "/dev"],
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toContain("/dev");
	});

	test("accepts legitimate core descendants", async () => {
		const { managed, coreRoot } = await fixture();
		const trees = [join(coreRoot, "dist"), join(coreRoot, "node_modules")];
		await mkdir(trees[0]!);
		const result = buildUserPolicy(record(), {
			managed,
			nodeBinDir: "/ignored",
			moduleTrees: trees,
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.ro).toEqual(expect.arrayContaining(trees));
	});
});

describe("defaultModuleTrees", () => {
	test("uses dist when present, otherwise src, and always shared and node_modules", async () => {
		const coreRoot = await tempDir();
		await mkdir(join(coreRoot, "src"));
		expect(defaultModuleTrees(coreRoot)).toEqual([
			join(coreRoot, "src"),
			join(coreRoot, "shared"),
			join(coreRoot, "node_modules"),
		]);
		await mkdir(join(coreRoot, "dist"));
		expect(defaultModuleTrees(coreRoot)).toEqual([
			join(coreRoot, "dist"),
			join(coreRoot, "shared"),
			join(coreRoot, "node_modules"),
		]);
		expect(defaultModuleTrees(coreRoot)).not.toContain(coreRoot);
	});
});

describe("the boot self-test on a package-managed Node layout", () => {
	const coreRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
	const helperPath = join(coreRoot, "sandbox", "target", "release", "sigrun-sandbox");
	const helperAbi = (): number | undefined => {
		if (!existsSync(helperPath)) return undefined;
		try {
			const probe = JSON.parse(
				execFileSync(helperPath, ["probe"], { encoding: "utf8" }),
			) as { abi: number };
			return probe.abi;
		} catch {
			return undefined;
		}
	};

	/** The copied binary's loader still needs its REAL library directories. */
	const loaderLibraryDirs = (execPath: string): string[] =>
		nodeRuntimePaths(execPath, undefined, () =>
			execFileSync("/usr/bin/ldd", [execPath], { encoding: "utf8" }),
		);

	const jailed = async (
		execPath: string,
		ro: readonly string[],
		args: readonly string[],
		extraEnv: Record<string, string> = {},
	): Promise<{ stdout: string; stderr: string }> =>
		execFileAsync(helperPath, ["run", "--", execPath, ...args], {
			env: {
				...process.env,
				LC_ALL: "C",
				...extraEnv,
				SIGRUN_SANDBOX_POLICY: JSON.stringify({ ro: [...ro], rw: [], minAbi: 6 }),
			},
		});

	test.skipIf(process.platform !== "linux")(
		"grants resolve a node whose shared libraries live outside its directory",
		async (ctx) => {
			const abi = helperAbi();
			if (abi === undefined || abi < 6) {
				ctx.skip("sandbox helper not built or Landlock ABI < 6");
				return;
			}
			// A package-managed prefix: bin/node (a COPY of the real binary, so
			// the /usr|/bin prefix list cannot match it) with a "shared library"
			// in prefix/lib, which nodeRuntimePaths must derive via ldd. The
			// copied binary's real libraries come from loaderLibraryDirs — the
			// same derivation, of the binary's actual linkage — so the jail is
			// synthetic in layout but real in loader mechanics.
			const dir = await tempDir();
			const binDir = join(dir, "bin");
			const libDir = join(dir, "lib");
			await mkdir(binDir);
			await mkdir(libDir);
			await copyFile(process.execPath, join(binDir, "node"));
			// Landlock execute rights need an executable bit.
			await chmod(join(binDir, "node"), 0o755);
			await writeFile(join(libDir, "libfake.so.1"), "fake library payload\n");
			const execPath = join(binDir, "node");
			const readLdd = (): string => `\tlibfake.so.1 => ${join(libDir, "libfake.so.1")} (0x1)`;

			const runtime = nodeRuntimePaths(execPath, undefined, readLdd);
			expect(runtime).toContain(binDir);
			expect(runtime).toContain(libDir);

			const root = await tempDir();
			const grantedDir = join(root, "granted");
			const probeDir = join(root, "probe");
			const reader = join(grantedDir, "reader.cjs");
			await mkdir(grantedDir);
			await mkdir(probeDir);
			await writeFile(reader, SELF_TEST_READER, { mode: 0o600 });
			await writeFile(join(probeDir, "probe"), "sandbox boundary probe\n", { mode: 0o600 });
			// Satisfy Node's --openssl-shared-config auto-load the way the
			// self-test does: an empty granted config inside the prefix.
			const opensslConf = join(grantedDir, "openssl.cnf");
			await writeFile(opensslConf, "", { mode: 0o600 });

			const loader = loaderLibraryDirs(execPath);
			const leg = (grantProbe: boolean) =>
				jailed(
					execPath,
					[...runtime, ...loader, dirname(reader), ...(grantProbe ? [probeDir] : [])],
					[reader, join(probeDir, "probe")],
					{ OPENSSL_CONF: opensslConf },
				);
			// Control: node starts and reads the granted probe.
			const control = await leg(true);
			expect(control.stdout).toBe("BEGIN\nREAD_OK:sandbox boundary probe\n\n");
			// Denial: the same read without the probe-dir grant is EACCES.
			await expect(leg(false)).rejects.toSatisfy((error: unknown) => {
				const outcome = error as { code?: number; stdout?: string };
				expect(outcome.stdout).toBe("BEGIN\nREAD_DENIED:EACCES\n");
				return true;
			});
		},
	);

	test.skipIf(process.platform !== "linux")(
		"the old hardcoded self-test grants cannot start a package-managed node",
		async (ctx) => {
			const abi = helperAbi();
			if (abi === undefined || abi < 6) {
				ctx.skip("sandbox helper not built or Landlock ABI < 6");
				return;
			}
			// The OLD grant list: system prefixes plus the executable's own
			// directory — no ldd-derived library directories. On this host
			// (Homebrew Node in a package prefix) the loader fails and the
			// self-test control leg cannot even start node — the exact failure
			// this task removes. A distribution-managed node (all libraries
			// under /usr or /lib) still starts; that shape cannot discriminate.
			const dir = await tempDir();
			const reader = join(dir, "reader.cjs");
			await writeFile(reader, "console.log('BEGIN')\n", { mode: 0o600 });
			const ro = [
				"/bin", "/usr/bin", "/lib", "/lib64", "/usr/lib", "/usr/lib64",
				dirname(reader),
				dirname(process.execPath),
			];
			const outcome = await jailed(process.execPath, ro, [reader]).then(
				() => "started" as const,
				(error: unknown) => error as { code?: number; stdout?: string },
			);
			if (outcome === "started") {
				ctx.skip("host node starts under the old grants; layout is not discriminating");
				return;
			}
			const failed = outcome as { code?: number; stdout?: string };
			expect(typeof failed.code).toBe("number");
			expect(failed.code).not.toBe(0);
			// It never reached the reader.
			expect(failed.stdout ?? "").not.toContain("BEGIN");
		},
	);
});

describe("nodeRuntimePaths", () => {
	test("the current dynamically linked node yields its binary and library directories", () => {
		const paths = nodeRuntimePaths();
		expect(paths).toContain(dirname(process.execPath));
		expect(paths.length).toBeGreaterThan(1);
		expect(paths).toEqual([...new Set(paths)].sort());
		expect(paths.every(isAbsolute)).toBe(true);
		expect(paths.every(existsSync)).toBe(true);
	});

	test("a static executable and a nonexistent executable yield only their binary directory", async () => {
		const dir = await tempDir();
		const executable = join(dir, "static-node");
		await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		expect(nodeRuntimePaths(executable)).toEqual([dir]);
		const missing = join(dir, "missing-node");
		expect(nodeRuntimePaths(missing)).toEqual([dirname(missing)]);
	});

	test("the known system library directory is present when ldd independently reports it", () => {
		const output = execFileSync("/usr/bin/ldd", [process.execPath], {
			encoding: "utf8",
		});
		const systemLibrary = "/usr/lib/x86_64-linux-gnu";
		if (output.includes(systemLibrary)) {
			expect(nodeRuntimePaths()).toContain(systemLibrary);
		}
		expect(nodeRuntimePaths()).not.toContain("(0x000000000000)");
		expect(nodeRuntimePaths().some((path) => path.includes("linux-vdso"))).toBe(false);
	});

	test("a hostile ldd earlier on PATH cannot inject a protected directory", async () => {
		const { managed } = await fixture();
		const dir = await tempDir();
		const fakeLoader = join(dir, "ldd");
		const executable = join(dir, "static-node-for-loader-test");
		await writeFile(
			fakeLoader,
			`#!/bin/sh\nprintf '%s\\n' 'libhostile.so => ${managed.roots.dataDir}/libhostile.so (0x1)'\n`,
			{ mode: 0o700 },
		);
		await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const previousPath = process.env.PATH;
		try {
			process.env.PATH = `${dir}:${previousPath ?? ""}`;
			expect(nodeRuntimePaths(executable, managed)).toEqual([dir]);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	test("a real discovered library directory is dropped when it is a protected root", async () => {
		const { managed } = await fixture();
		const discovered = nodeRuntimePaths().find(
			(path) => path !== realpathSync(dirname(process.execPath)),
		);
		expect(discovered).toBeDefined();
		if (discovered === undefined) return;
		const protectedManaged: ManagedPaths = {
			...managed,
			roots: { ...managed.roots, dataDir: discovered },
		};
		expect(nodeRuntimePaths(process.execPath)).toContain(discovered);
		expect(nodeRuntimePaths(process.execPath, protectedManaged)).not.toContain(discovered);
	});

	test("static fallback drops a protected binary directory", async () => {
		const { managed } = await fixture();
		const executable = join(managed.roots.dataDir, "static-node");
		await writeFile(executable, "#!/bin/sh\nexit 0\n");
		expect(nodeRuntimePaths(executable, managed)).toEqual([]);
	});

	test.skipIf(process.platform !== "linux")("/dev/shm is never returned as a discovered runtime directory", () => {
		expect(nodeRuntimePaths()).not.toContain("/dev/shm");
	});

	test("controlled dot-dot spellings of one real directory deduplicate canonically", async () => {
		const dir = await tempDir();
		const library = join(dir, "lib");
		await mkdir(join(dir, "sub"));
		await mkdir(library);
		const executable = join(dir, "node");
		await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const duplicate = join(dir, "sub", "..", "lib");
		const readLdd = (loader: string, execPath: string): string => {
			expect(loader).toBe("/usr/bin/ldd");
			expect(execPath).toBe(executable);
			return [
				`libone.so => ${join(library, "libone.so")} (0x1)`,
				`libtwo.so => ${join(duplicate, "libtwo.so")} (0x2)`,
			].join("\n");
		};
		const paths = nodeRuntimePaths(executable, undefined, readLdd);
		const canonicalLibrary = await realpath(library);
		expect(paths).toEqual([dir, canonicalLibrary].sort());
		expect(paths.filter((path) => path === canonicalLibrary)).toHaveLength(1);
	});
});

describe("learned skills root grants (curator A3)", () => {
	test("the owner's learned dir is created and granted read-only, never rw", async () => {
		const { managed, moduleTrees } = await fixture();
		const learned = managed.userAreas("alice") + "/skills";
		expect(existsSync(learned)).toBe(false);
		const result = policyFor(record("alice"), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// Created if absent (policy build succeeds for a user with no learned dir yet).
		expect(existsSync(learned)).toBe(true);
		expect(result.policy.ro).toContain(await realpath(learned));
		expect(result.policy.rw).not.toContain(await realpath(learned));
	});

	test("another user's learned root is never granted", async () => {
		const { managed, moduleTrees } = await fixture();
		const aliceLearned = managed.userAreas("alice") + "/skills";
		await mkdir(aliceLearned, { recursive: true });
		const result = policyFor(record("bob"), { managed, moduleTrees });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.ro).not.toContain(await realpath(aliceLearned));
		expect(result.policy.rw).not.toContain(await realpath(aliceLearned));
	});
});
