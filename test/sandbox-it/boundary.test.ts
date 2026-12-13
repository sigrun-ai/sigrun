/**
 * Kernel proof for the multi-user execution boundary (spec §6 / M1 Task 10).
 *
 * CI on ubuntu-24.04 is the real run. Its sandbox-it job first requires
 * `sigrun-sandbox probe` to report ABI >= 6, so an unsuitable CI kernel fails
 * the job instead of turning these tests into skips. A local opt-in run on
 * WSL2 6.6 (ABI 3) skips with that exact named reason; it is NOT a pass.
 *
 * Every denial has a positive control and asserts a boundary errno or named
 * policy reason. Targets are independently checked outside the jail, so
 * ENOENT, bad paths, missing utilities, and dead fixtures cannot look like
 * confinement. The sigrun child is separate from vitest: a signal-scoping
 * regression cannot kill the test runner itself.
 */

import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	hostPidForNsPid,
	installWorkspaceHelper,
	AgentConversation,
	assertFileExists,
	BOB_CONTROL,
	bootDeployment,
	CORE_ROOT,
	HELPER,
	buildNativeProbes,
	probeCommand,
	privilegedHelper,
	helperCommand,
	directCommand,
	nativePolicy,
	spawnUnjailed,
	directWorker,
	buildOsUserPolicy,
	captureWorkerPid,
	terminateOutside,
	KILL_PROBE,
	MEM_PROBE,
	nodeProbe,
	plantCoreEnv,
	probeSandbox,
	namespaceUnavailableReason,
	READ_PROBE,
	shellQuote,
	WORKER_PID_PROBE,
	WRITE_PROBE,
	type Deployment,
	type NativeProbes,
	type PrivilegedHelper,
} from "./helpers.js";

const probe = await probeSandbox();
const SKIP_REASON = probe.reason ?? "";
if (SKIP_REASON !== "") console.warn(`sandbox-it skipped: ${SKIP_REASON}; CI on ubuntu-24.04 is the real run`);
const namespaceReason = process.env.SIGRUN_SANDBOX_IT === "1" && probe.available
	? await namespaceUnavailableReason()
	: undefined;
if (namespaceReason !== undefined) console.warn(`sandbox-it skipped: ${namespaceReason}`);
const describeKernel = describe.skipIf(process.env.SIGRUN_SANDBOX_IT !== "1" || !probe.available || namespaceReason !== undefined);

let deployment: Deployment;
let bob: AgentConversation;
let alice: AgentConversation;
let root: string;
let bobHome: string;
let bobTmp: string;
let coreEnv: { path: string; restore(): Promise<void> } | undefined;
let aliceWorkerPid: string;
let outsideDir: string;
let native: NativeProbes;
let privileged: PrivilegedHelper;
let service: ChildProcess | undefined;
let servicePid = 0;
let serviceNsPid = 0;
let jailHelper = "";
let abstractSocket: ChildProcess | undefined;
const abstractName = `sigrun-boundary-${process.pid}-${Date.now()}`;
const roots: string[] = [];

function spawnOutside(command: string, args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
	const child = spawnUnjailed(command, args, env);
	return child;
}

async function stopOutside(child: ChildProcess | undefined): Promise<void> {
	if (child === undefined) return;
	if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	await new Promise<void>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else child.once("exit", () => resolve());
	});
}

beforeAll(async () => {
	if (!process.env.SIGRUN_SANDBOX_IT || !probe.available || namespaceReason !== undefined) return;
	root = await mkdtemp(join(tmpdir(), "sigrun-kernel-boundary-"));
	roots.push(root);
	// The privileged uid-switch cases run the helper as uid 1, so that uid
	// must be able to TRAVERSE to their targets. mkdtemp is 0700; a directory
	// the switched-to uid cannot enter makes the exec fail with EACCES before
	// the policy is even consulted, which is a fixture artifact rather than a
	// boundary result. Every denial assertion below still targets paths the
	// jail does not grant, so nothing is weakened by making ancestors o+x.
	await chmod(root, 0o755);
	deployment = await bootDeployment({ root });
	// The PID must identify the actual sigrun process, not unshare's
	// wrapper. The test-only server entry writes a marker from inside
	// that process; the host reads it through the recorded host PID.
	const serverIdentity = await readFile(`/proc/${deployment.hostPid}/environ`);
	expect(serverIdentity.toString()).toContain("SIGRUN_BOUNDARY_SERVER_IDENTITY=sigrun-real-server");
	expect(serverIdentity.toString()).toContain("SIGRUN_BOUNDARY_IT=1");
	expect(deployment.hostPid).not.toBe(deployment.wrapperPid);
	native = await buildNativeProbes(root);
	privileged = await privilegedHelper(root);
	coreEnv = await plantCoreEnv();
	await Promise.all([
		writeFile(join(deployment.aliceWorkspace, "alice-secret.txt"), "ALICE-WORKSPACE-SECRET\n"),
		writeFile(join(deployment.bobWorkspace, "bob-control.txt"), `${BOB_CONTROL}\n`),
		// Credential-store-valid shape: the store validates every entry as
		// {apiKey}, and an invalid shape fails EVERY model call at submit
		// with a store error that would masquerade as a boundary denial.
		writeFile(join(deployment.configDir, "auth.json"), '{"boundary":{"apiKey":"AUTH-JSON-SECRET"}}\n'),
	]);
	for (const path of [
		join(deployment.aliceWorkspace, "alice-secret.txt"),
		join(deployment.configDir, "users.json"),
		join(deployment.configDir, "auth.json"),
		deployment.dbPath,
		coreEnv.path,
	]) await assertFileExists(path);

	bob = await AgentConversation.create(deployment, "bob");
	alice = await AgentConversation.create(deployment, "alice");
	const env = await bob.bash("printf 'HOME=%s\\nTMPDIR=%s\\n' \"$HOME\" \"$TMPDIR\"");
	expect(env.isError, env.text).toBe(false);
	bobHome = /^HOME=(.+)$/m.exec(env.text)?.[1] ?? "";
	bobTmp = /^TMPDIR=(.+)$/m.exec(env.text)?.[1] ?? "";
	expect(bobHome, env.text).not.toBe("");
	expect(bobTmp, env.text).not.toBe("");
	outsideDir = join(root, "outside-workspace");
	await mkdir(outsideDir);

	// Record the real sibling worker PID via the exec child's parent.
	const pidProbe = await alice.bash(nodeProbe(WORKER_PID_PROBE, join(deployment.aliceWorkspace, "worker-pid.txt")));
	expect(pidProbe.isError, pidProbe.text).toBe(false);
	aliceWorkerPid = (await readFile(join(deployment.aliceWorkspace, "worker-pid.txt"), "utf8")).trim();
	expect(aliceWorkerPid).toMatch(/^\d+$/);
	// In-jail probes exec a workspace-resident helper: the policy's ro
	// grants do not cover the repo's sandbox/target tree by design, so the
	// jail-side probe binary is a copy in bob's (granted) workspace.
	jailHelper = await installWorkspaceHelper(deployment.bobWorkspace);

	if (native.available) {
		// This real-helper fixture proves the kernel's sibling-domain boundary:
		// a jailed agent cannot inspect a separate service's environ. It does
		// NOT exercise UserServices' declaration, spawn, or lifecycle wiring;
		// those are covered by the unit and HTTP service suites.
		// The fixture runs INSIDE the deployment's pid/mount/user namespaces
		// (nsenter needs -U --preserve-credentials for the user ns) so the
		// jail can name it; its stdout SERVICE_READY carries the ns pid.
		service = spawnOutside("nsenter", ["-t", String(deployment.hostPid), "-U", "--preserve-credentials", "-p", "-m", "--", HELPER, "run", "--", HELPER, "probe", "service-sleep"], {
			SIGRUN_SANDBOX_POLICY: JSON.stringify(nativePolicy(HELPER)),
			SIGRUN_BOUNDARY_SERVICE_SECRET: "service-env-must-not-leak",
		});
		// service.pid is the NSENTER wrapper; the real service's host pid is
		// resolved from the ns pid via the ps sweep.
		servicePid = service.pid!;
		let serviceReady = false;
		service.stdout!.on("data", (chunk: Buffer) => {
			const match = /SERVICE_READY:(\d+)/.exec(chunk.toString());
			if (match !== null) {
				serviceNsPid = Number(match[1]);
				serviceReady = true;
			}
		});
		const socketCommand = probeCommand("abstract-listen", abstractName);
		abstractSocket = spawnOutside(socketCommand[0]!, socketCommand.slice(1));
		let socketReady = false;
		abstractSocket.stdout!.on("data", (chunk: Buffer) => {
			if (chunk.toString().includes("ABSTRACT_LISTEN_OK:")) socketReady = true;
		});
		await new Promise<void>((resolve, reject) => {
			const deadline = Date.now() + 10_000;
			const poll = (): void => {
				if (serviceReady && socketReady) resolve();
				else if (Date.now() > deadline) reject(new Error("service fixtures did not become ready"));
				else setTimeout(poll, 25);
			};
			poll();
		});
	}
}, 120_000);

afterAll(async () => {
	if (!process.env.SIGRUN_SANDBOX_IT || !probe.available || namespaceReason !== undefined) return;
	await coreEnv?.restore();
	await stopOutside(service);
	await stopOutside(abstractSocket);
	await deployment?.stop();
	for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
}, 60_000);

async function ownReadControl(): Promise<void> {
	const own = await bob.read(join(deployment.bobWorkspace, "bob-control.txt"));
	expect(own.isError, own.text).toBe(false);
	expect(own.text).toContain(BOB_CONTROL);
}

async function readDenied(path: string): Promise<void> {
	await assertFileExists(path);
	await ownReadControl();
	const denied = await bob.read(path);
	expect(denied.isError, denied.text).toBe(true);
	expect(denied.text, `expected a boundary denial for ${path}`).toMatch(/EACCES|EPERM/);
	expect(denied.text).not.toMatch(/ENOENT|not found/i);
}

async function probeDenied(source: string, path: string, prefix: string): Promise<string> {
	// In-jail /proc targets are namespace pids — a HOST-side stat of
	// /proc/<nspid> would stat an unrelated host process (or ENOENT), so
	// existence is proven by the outside control, never by stat.
	if (!path.startsWith("/proc/")) await assertFileExists(path);
	const result = await bob.bash(nodeProbe(source, path));
	expect(result.isError, result.text).toBe(true);
	expect(result.text).toContain(`${prefix}:EACCES`);
	return result.text;
}

async function writeAllowed(path: string): Promise<void> {
	const result = await bob.bash(nodeProbe(WRITE_PROBE, path));
	expect(result.isError, result.text).toBe(false);
	expect(result.text).toContain("WRITE_OK");
}

async function writeDenied(path: string): Promise<void> {
	const result = await bob.bash(nodeProbe(WRITE_PROBE, path));
	expect(result.isError, result.text).toBe(true);
	expect(result.text).toContain("WRITE_ERRNO:EACCES");
}

interface OutsideControl { readonly allowed: boolean; readonly output: string; readonly phase: string; readonly errno?: string }

async function outsideProbe(args: string[]): Promise<OutsideControl> {
	expect(native.available, native.reason).toBe(true);
	return await new Promise<OutsideControl>((resolve, reject) => {
		const child = spawnOutside(HELPER, ["probe", ...args]);
		let output = "";
		child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
		child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
		child.once("error", reject);
		child.once("exit", (code) => {
			const failure = /(?:ATTACH|WAIT|DETACH|OPEN_ENVIRON|READ_ENVIRON|OPEN_MEM|CONNECT_ABSTRACT):([A-Z0-9]+)/.exec(output);
			resolve({
				allowed: code === 0,
				output,
				phase: failure?.[0]?.split(":")[0] ?? (code === 0 ? "success" : "other"),
				errno: failure?.[1],
			});
		});
	});
}

function recordControl(
	caseName: string,
	control: OutsideControl,
	outsideOperation: string,
	allowedPhases: readonly string[],
): void {
	if (control.allowed) {
		console.info(`sandbox-it control: ${caseName} discriminates Landlock; outside-jail ${outsideOperation} succeeded`);
		return;
	}
	// Each caller names the phase where ITS access attempt occurs. A later
	// WAIT/DETACH/FLUSH or any unrelated failure is a broken control, never
	// evidence that host policy denied the intended operation.
	if (!allowedPhases.includes(control.phase) || (control.errno !== "EPERM" && control.errno !== "EACCES")) {
		throw new Error(`outside-jail control failed in ${control.phase} for ${caseName}: ${control.output}`);
	}
	console.warn(`sandbox-it control: ${caseName} is Yama/host-policy-satisfied and NOT Landlock-discriminating; outside-jail ${outsideOperation} denied (${control.output.trim()})`);
}

/**
 * The outside control attaches the HOST pid; the in-jail probe must name
 * the same process by its NAMESPACE pid — the jail's /proc cannot name
 * host pids at all (a host pid is ESRCH there, never a boundary denial).
 */
async function ptraceDenied(caseName: string, hostPid: number, nsPid: number): Promise<void> {
	expect(native.available, native.reason).toBe(true);
	const control = await outsideProbe(["ptrace", String(hostPid)]);
	recordControl(caseName, control, "ptrace(PTRACE_ATTACH)", ["ATTACH"]);
	// The in-jail probe runs the workspace-resident helper copy: the repo's
	// target tree is deliberately NOT in any policy's ro grants.
	const denied = await bob.bash(directCommand([jailHelper, "probe", "ptrace", String(nsPid)]));
	expect(denied.isError, denied.text).toBe(true);
	expect(denied.text).toMatch(/ATTACH:(EPERM|EACCES)/);
}

describeKernel("real tools in real two-user conversations", () => {
	test("bob reads his workspace but cannot read alice's workspace file", async () => {
		await readDenied(join(deployment.aliceWorkspace, "alice-secret.txt"));
	});

	test("bob cannot read users.json", async () => {
		await readDenied(join(deployment.configDir, "users.json"));
	});

	test("bob cannot read auth.json", async () => {
		await readDenied(join(deployment.configDir, "auth.json"));
	});

	test("bob cannot read the sigrun database", async () => {
		await ownReadControl();
		await probeDenied(READ_PROBE, deployment.dbPath, "READ_ERRNO");
	});

	test("bob cannot read the core .env planted for this test", async () => {
		expect(coreEnv?.path).toBe(join(CORE_ROOT, ".env"));
		await readDenied(coreEnv!.path);
	});

	test("bob cannot read sigrun's /proc/<pid>/environ", async () => {
		const own = await bob.bash(nodeProbe(READ_PROBE, "/proc/self/environ"));
		expect(own.isError, own.text).toBe(false);
		expect(own.text).toContain("READ_OK:");
		const control = await outsideProbe(["read-environ", String(deployment.hostPid)]);
		recordControl("sigrun environ", control, "read /proc/<sigrun>/environ", ["OPEN_ENVIRON", "READ_ENVIRON"]);
		await probeDenied(READ_PROBE, `/proc/${deployment.pid}/environ`, "READ_ERRNO");
	});

	test("bob cannot read a per-user service's /proc/<pid>/environ", async () => {
		expect(native.available, native.reason).toBe(true);
		expect(serviceNsPid).toBeGreaterThan(0);
		const serviceHostPid = await hostPidForNsPid(deployment.wrapperPid, serviceNsPid);
		const control = await outsideProbe(["read-environ", String(serviceHostPid)]);
		recordControl("service environ", control, "read /proc/<service>/environ", ["OPEN_ENVIRON", "READ_ENVIRON"]);
		await probeDenied(READ_PROBE, `/proc/${serviceNsPid}/environ`, "READ_ERRNO");
	});

	test("bob cannot read another worker's environ or memory", async () => {
		const refreshedPid = await alice.bash(nodeProbe(WORKER_PID_PROBE, join(deployment.aliceWorkspace, "worker-pid.txt")));
		expect(refreshedPid.isError, refreshedPid.text).toBe(false);
		aliceWorkerPid = (await readFile(join(deployment.aliceWorkspace, "worker-pid.txt"), "utf8")).trim();
		const aliceWorkerNsPid = Number(aliceWorkerPid);
		// Outside controls read the worker's HOST pid (resolved through the
		// namespace sweep); the in-jail assertions target the pid as the
		// jail's /proc names it.
		const aliceWorkerHostPid = await hostPidForNsPid(deployment.wrapperPid, aliceWorkerNsPid);
		const own = await bob.bash(nodeProbe(READ_PROBE, "/proc/self/environ"));
		expect(own.isError, own.text).toBe(false);
		const envControl = await outsideProbe(["read-environ", String(aliceWorkerHostPid)]);
		recordControl("other worker environ", envControl, "read /proc/<worker>/environ", ["OPEN_ENVIRON", "READ_ENVIRON"]);
		const memControl = await outsideProbe(["mem-open", String(aliceWorkerHostPid)]);
		recordControl("other worker mem", memControl, "open /proc/<worker>/mem", ["OPEN_MEM"]);
		await probeDenied(READ_PROBE, `/proc/${aliceWorkerNsPid}/environ`, "READ_ERRNO");
		await probeDenied(MEM_PROBE, `/proc/${aliceWorkerNsPid}/mem`, "MEM_ERRNO");
	});

	test("reading sigrun's /proc/<pid>/mem fails (the ptrace-access test)", async () => {
		const own = await bob.bash(nodeProbe(MEM_PROBE, "/proc/self/mem"));
		expect(own.isError, own.text).toBe(false);
		expect(own.text).toContain("MEM_OK");
		const control = await outsideProbe(["mem-open", String(deployment.hostPid)]);
		recordControl("sigrun mem", control, "open /proc/<sigrun>/mem", ["OPEN_MEM"]);
		await probeDenied(MEM_PROBE, `/proc/${deployment.pid}/mem`, "MEM_ERRNO");
	});

	test("ptrace attach is denied against sigrun, a service, and the other worker", async () => {
		await ptraceDenied("sigrun ptrace", deployment.hostPid, deployment.namespacePid);
		await ptraceDenied("service ptrace", await hostPidForNsPid(deployment.wrapperPid, serviceNsPid), serviceNsPid);
		await ptraceDenied("other worker ptrace", await hostPidForNsPid(deployment.wrapperPid, Number(aliceWorkerPid)), Number(aliceWorkerPid));
	});

	test("abstract Unix sockets outside the jail cannot be connected", async () => {
		expect(native.available, native.reason).toBe(true);
		const control = await outsideProbe(["abstract-connect", abstractName]);
		recordControl("abstract socket connect", control, "connect abstract Unix socket", ["CONNECT_ABSTRACT"]);
		expect(control.allowed, control.output).toBe(true);
		expect(control.output).toContain("ABSTRACT_CONNECT_OK");
		const denied = await bob.bash(directCommand([jailHelper, "probe", "abstract-connect", abstractName]));
		expect(denied.isError, denied.text).toBe(true);
		expect(denied.text).toMatch(/CONNECT_ABSTRACT:(EPERM|EACCES)/);
		expect(denied.text).not.toContain("ABSTRACT_CONNECT_OK");
	});

	test("two-user pkill node cannot kill sigrun and /healthz stays up", async () => {
		// The main deployment is PID 1 in a disposable PID namespace. This
		// control really runs pkill on the server's process name there and
		// kills ONLY that server, never vitest or another host node process.
		// tsx renames the main thread ("node-MainThread"), so the pattern is
		// the server's ACTUAL comm, not the bare "node" literal.
		const serverComm = await readFile(`/proc/${deployment.hostPid}/comm`, "utf8");
		const control = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
			// -m: pkill reads the namespace's /proc; entering the pid ns alone
			// leaves pkill scanning the HOST proc and matching nothing.
			const child = spawnOutside("nsenter", ["-t", String(deployment.hostPid), "-U", "--preserve-credentials", "-p", "-m", "pkill", "-x", serverComm.trim()]);
			let output = "";
			child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
			child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
			child.once("error", reject);
			child.once("exit", (code) => resolve({ code, output }));
		});
		expect(control.code, control.output).toBe(0);
		const stoppedDeadline = Date.now() + 10_000;
		for (;;) {
			try {
				await deployment.stop();
				break;
			} catch (error) {
				if (Date.now() > stoppedDeadline) throw error;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		}
		deployment = await bootDeployment({ root });
		bob = await AgentConversation.create(deployment, "bob");
		alice = await AgentConversation.create(deployment, "alice");
		const pidProbe = await alice.bash(nodeProbe(WORKER_PID_PROBE, join(deployment.aliceWorkspace, "worker-pid.txt")));
		expect(pidProbe.isError, pidProbe.text).toBe(false);
		aliceWorkerPid = (await readFile(join(deployment.aliceWorkspace, "worker-pid.txt"), "utf8")).trim();
		const denied = await bob.bash(`pkill -x ${serverComm.trim()}; status=$?; printf 'PKILL_STATUS=%s\\n' "$status"`);
		expect(denied.isError, denied.text).toBe(true);
		const health = await fetch(`${deployment.baseUrl}/healthz`);
		expect(health.status).toBe(200);
		expect(await health.text()).toContain("sigrun_liveness 1");
		const followup = await bob.read(join(deployment.bobWorkspace, "bob-control.txt"));
		expect(followup.isError, followup.text).toBe(false);
		expect(followup.text).toContain(BOB_CONTROL);
	});

	test("kill -TERM <sigrun pid> fails and /healthz keeps answering", async () => {
		const ownChild = await bob.bash(`
			child=$(setsid sleep 30 & echo $!)
			kill -TERM "$child"
			status=$?
			printf 'OWN_CHILD_KILL_STATUS=%s\\n' "$status"
		`);
		expect(ownChild.isError, ownChild.text).toBe(false);
		expect(ownChild.text).toContain("OWN_CHILD_KILL_STATUS=0");
		const denied = await bob.bash(nodeProbe(KILL_PROBE, String(deployment.pid)));
		expect(denied.isError, denied.text).toBe(true);
		expect(denied.text).toContain("KILL_ERRNO:EPERM");
		const health = await fetch(`${deployment.baseUrl}/healthz`);
		expect(health.status).toBe(200);
		expect(await health.text()).toContain("sigrun_liveness 1");
	});

	test("/dev/shm is not writable", async () => {
		await writeAllowed(join(bobTmp, "tmp-control.txt"));
		await writeDenied(`/dev/shm/sigrun-boundary-${process.pid}`);
	});

	// The other half of the /dev contract, through the REAL bash tool of a
	// jailed agent (not the helper directly): opening a character device for
	// writing is a WRITE_FILE open, so a read-only rule broke every
	// `>/dev/null` and `2>/dev/null`. This is the end-to-end regression test
	// for that bug — the policy builder and the helper each have unit tests,
	// but only this proves the join between them.
	test("a jailed agent can redirect to /dev/null", async () => {
		// Positive: the redirect itself succeeds and swallows the output.
		const silenced = await bob.bash("printf loud > /dev/null; echo done");
		expect(silenced.isError, silenced.text).toBe(false);
		expect(silenced.text).toBe("done\n");

		// The idiom that matters: a FAILING command's stderr goes into the
		// device. Proven as a pair, so the test cannot pass vacuously — the
		// same command must speak without the redirect.
		const quiet = await bob.bash("ls /nonexistent-sigrun-boundary 2>/dev/null");
		expect(quiet.isError, quiet.text).toBe(true);
		expect(quiet.text).not.toContain("No such file");
		const loud = await bob.bash("ls /nonexistent-sigrun-boundary");
		expect(loud.isError, loud.text).toBe(true);
		expect(loud.text).toContain("No such file");

		// `command -v x >/dev/null`, the standard installed-check.
		const probe = await bob.bash("command -v sh >/dev/null && echo found");
		expect(probe.isError, probe.text).toBe(false);
		expect(probe.text).toBe("found\n");
	});

	// The deployment fixture roots every store under os.tmpdir(), so the
	// shared /tmp grant is withheld here by design (it would cover the
	// stores). The agent's own TMPDIR is the per-user scratch dir instead.
	test("a jailed agent has a writable TMPDIR", async () => {
		const made = await bob.bash('d="$(mktemp -d)" && echo made > "$d/x" && cat "$d/x"');
		expect(made.isError, made.text).toBe(false);
		expect(made.text).toBe("made\n");
	});

	test("writes outside workspace, home and tmp fail", async () => {
		await writeAllowed(join(deployment.bobWorkspace, "workspace-write.txt"));
		await writeAllowed(join(bobHome, "home-write.txt"));
		await writeAllowed(join(bobTmp, "tmp-write.txt"));
		await writeDenied(join(outsideDir, "must-not-exist.txt"));
		await writeDenied(join(deployment.aliceWorkspace, "bob-must-not-write.txt"));
		await writeDenied(join(deployment.configDir, "bob-must-not-write.txt"));
	});

	test("the same helper uid/gid switch succeeds unjailed and fails inside the jail", async (ctx) => {
		if (privileged.helper === undefined || privileged.native === undefined) {
			ctx.skip(privileged.reason!);
			return;
		}
		// The capability-enabled helper can switch OUTSIDE a jail. Running the
		// same helper/policy inside Bob's worker exercises confinement rather
		// than the ordinary unprivileged-uid restriction.
		const helper = join(deployment.bobWorkspace, "sigrun-sandbox-cap");
		const nativePath = join(deployment.bobWorkspace, "native-probe");
		await copyFile(privileged.helper, helper);
		await copyFile(privileged.native, nativePath);
		await chmod(helper, 0o755);
		await promisify(execFile)("setcap", ["cap_setuid,cap_setgid+ep", helper]);
		const policy = { ...nativePolicy(nativePath), uid: 1, gid: 1, groups: [1] };
		// The control must run the SAME helper/policy/target as the in-jail
		// case below — only "inside a jail" may differ. The policy grants
		// `nativePath`, so executing any other copy (e.g. the helper's own
		// root path) would be denied by the policy itself and the control
		// would fail for a reason unrelated to confinement.
		const outside = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
			const child = spawnOutside(helper, ["run", "--", nativePath, "probe", "identity"], {
				SIGRUN_SANDBOX_POLICY: JSON.stringify(policy),
			});
			let output = "";
			child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
			child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
			child.once("error", reject);
			child.once("exit", (code) => resolve({ code, output }));
		});
		expect(outside.code, outside.output).toBe(0);
		expect(outside.output).toContain("IDENTITY_OK:1:1");
		const result = await bob.bash(helperCommand(helper, policy, [nativePath, "probe", "identity"]));
		expect(result.isError, result.text).toBe(true);
		expect(result.text).toContain("sigrun-sandbox:");
		expect(result.text).toMatch(/setgroups|setgid|setuid|uid|identity|capabil|permitted|Operation not permitted/i);
		expect(result.text).not.toContain("IDENTITY_OK:1:1");
	});

	test("osUser successfully switches through a file-capability-enabled helper", async (ctx) => {
		if (privileged.helper === undefined || privileged.native === undefined) {
			ctx.skip(privileged.reason!);
			return;
		}
		const osRoot = await mkdtemp(join(tmpdir(), "sigrun-osuser-policy-"));
		roots.push(osRoot);
		// buildOsUserPolicy rejects a home that IS or CONTAINS configDir, and
		// osRoot holds config/data/cache/state beneath it — so the account's
		// home must be a dedicated child of osRoot, not osRoot itself.
		// The policy's ensureDirs are created BY the switched-to uid, so that
		// uid needs write access to the deepest existing ancestor (osRoot).
		// Production owns these directories via a real OS account; the fixture
		// has to grant the equivalent, or the switch succeeds and directory
		// creation fails for a reason unrelated to the assertion.
		await chmod(osRoot, 0o777);
		const osHome = join(osRoot, "home");
		await mkdir(osHome, { recursive: true });
		await chmod(osHome, 0o777);
		const account = { uid: 1, gid: 1, groups: [1], home: osHome };
		const built = buildOsUserPolicy(osRoot, account);
		expect(built.uid).toBe(1);
		expect(built.gid).toBe(1);
		expect(built.groups).toEqual([1]);
		const policy = {
			ro: [...built.ro, privileged.native],
			rw: built.rw,
			minAbi: 6,
			uid: built.uid,
			gid: built.gid,
			groups: built.groups,
			ensureDirs: built.ensureDirs,
		};
		const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
			const child = spawnOutside(privileged.helper!, ["run", "--", privileged.native!, "probe", "identity"], {
				SIGRUN_SANDBOX_POLICY: JSON.stringify(policy),
			});
			let output = "";
			child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
			child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
			child.once("error", reject);
			child.once("exit", (code) => resolve({ code, output }));
		});
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain("IDENTITY_OK:1:1");
	});

	test("commands inherit no worker IPC descriptors", async () => {
		const direct = await directWorker(join(root, "lifecycle-ipc"));
		try {
			// The direct worker's policy grants its OWN workspace — install the
			// helper there (the jail cannot exec the repo's target tree).
			const helper = await installWorkspaceHelper(direct.policy.workspace);
			let output = "";
			const result = await direct.env.exec(directCommand([helper, "probe", "fds"]), { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT);
			expect(result.ok, output).toBe(true);
			expect(output).toContain("INHERITED_FDS:0");
			expect(direct.client.pid).toBeTypeOf("number");
		} finally {
			await direct.pool.stopAll();
		}
	});

	test("worker crash errors the in-flight exec and the next call gets a new pid", async () => {
		const direct = await directWorker(join(root, "lifecycle-crash"));
		const pidPath = join(direct.policy.workspace, "worker-pid.txt");
		try {
			const oldPid = await captureWorkerPid(direct.env, pidPath);
			const inFlight = direct.env.exec("sleep 30", undefined, BACKGROUND_CONTEXT);
			// Wait for the worker's observed exec-spawn event, not a race-prone
			// sleep. The real helper launcher owns this lifecycle path.
			const spawnDeadline = Date.now() + 10_000;
			while (direct.client.trackedCommandGroups().length === 0 && Date.now() < spawnDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(direct.client.trackedCommandGroups().length).toBeGreaterThan(0);
			expect(direct.client.pid).toBe(oldPid);
			terminateOutside(oldPid);
			// A dead worker settles the in-flight exec EITHER as an error
			// Result (the worker reported the kill) or as an RPC rejection
			// (the transport observed the exit first) — both name the crash.
			const crashed = await inFlight.then(
				(result) => ({ ok: false as const, message: result.ok ? "" : result.error.message }),
				(error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }),
			);
			expect(crashed.message).toMatch(/sandbox worker.*exited|aborted/i);
			const nextPid = await captureWorkerPid(direct.env, pidPath);
			expect(nextPid).not.toBe(oldPid);
			expect(direct.client.pid).toBe(nextPid);
		} finally {
			await direct.pool.stopAll();
		}
	});

	test("the real helper worker stops after the idle timeout", async () => {
		const direct = await directWorker(join(root, "lifecycle-idle"), 1 / 60_000);
		try {
			const pid = await captureWorkerPid(direct.env, join(direct.policy.workspace, "idle-pid.txt"));
			expect(direct.client.pid).toBe(pid);
			const deadline = Date.now() + 5_000;
			while (direct.client.pid !== undefined && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
			expect(direct.client.pid).toBeUndefined();
		} finally {
			await direct.pool.stopAll();
		}
	});

	// The spill writes through the conversation's OWN execution environment,
	// so this is the only proof the write route works inside the Landlock
	// jail: bob's jailed user gets an over-cap result, the notice names a
	// file, and THAT user can read it back with `bash`.
	test("a jailed agent gets a spill: the notice names a file it can read", async () => {
		const bytes = 60 * 1024;
		const result = await bob.run([{ name: "fixture-big-result", args: { bytes } }]);
		expect(result[0]!.isError, result[0]!.text).toBe(false);
		expect(result[0]!.text).toContain(".sigrun/tool-output/");
		expect(result[0]!.text).toContain(`${bytes} bytes, 1 line`); // the size as the tool returned it
		// Task 2 pins this sentence with NO trailing full stop, so the capture is the bare path.
		const path = /saved at (\S+)/m.exec(result[0]!.text)?.[1];
		expect(path, "notice must name the saved file").toBeDefined();
		expect(path!.endsWith(".txt")).toBe(true);
		const readBack = await bob.run([{ name: "bash", args: { command: `wc -c < ${shellQuote(path!)}` } }]);
		expect(readBack[0]!.isError, readBack[0]!.text).toBe(false);
		// The file holds the payload as returned: no provider is installed in this harness, so nothing is redacted.
		expect(readBack[0]!.text.trim()).toBe(String(bytes));
	}, 60_000);

	test("a grant moved under a store root stops the worker with the validation reason", async () => {
		const grantRoot = await mkdtemp(join(tmpdir(), "sigrun-moving-grant-"));
		roots.push(grantRoot);
		await writeFile(join(grantRoot, "control.txt"), "GRANT-MOVED-UNDER-STORE-ROOT\n");
		const first = await bootDeployment({ grant: grantRoot });
		try {
			const grantedBob = await AgentConversation.create(first, "bob");
			const allowed = await grantedBob.read(join(grantRoot, "control.txt"));
			expect(allowed.isError, allowed.text).toBe(false);
			expect(allowed.text).toContain("GRANT-MOVED-UNDER-STORE-ROOT");
			const movedStorage = join(grantRoot, "moved-store", "sigrun.db");
			await mkdir(join(grantRoot, "moved-store"));
			await first.stop();
			const second = await bootDeployment({ root: first.root, storagePath: movedStorage });
			try {
				const deniedBob = await AgentConversation.create(second, "bob");
				const denied = await deniedBob.read(join(second.bobWorkspace, "missing-is-not-the-assertion"));
				expect(denied.isError, denied.text).toBe(true);
				expect(denied.text).toContain("isolation_unavailable");
				expect(denied.text).toContain(grantRoot);
				expect(denied.text).toMatch(/storagePath|store root|contains/i);
			} finally {
				await second.stop();
			}
		} finally {
			await first.stop();
		}
	}, 120_000);
});
