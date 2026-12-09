import { test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { OWN_GROUP, endTree, piInTerminal, runShellScript, shellSpawn, shellSpawnFor, spawnShell } from "../src/platform.ts";
import { lookCommand } from "../src/gate.ts";
import { HookRunner } from "../src/hooks.ts";
import { tmp } from "./tmp.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (how: { file: string; args: string[]; env: NodeJS.ProcessEnv; stdin?: string }) => execFileSync(how.file, how.args, { env: how.env, input: how.stdin ?? "", encoding: "utf8" });

test("a command reaches the shell the way pi's getShellConfig says: after the args, on stdin, or in the environment", () => {
	const env = { KEEP: "1" };
	assert.deepEqual(shellSpawnFor({ shell: "/bin/bash", args: ["-c"] }, "echo hi", env, "PI_BASH_COMMAND"), { file: "/bin/bash", args: ["-c", "echo hi"], env });
	assert.deepEqual(shellSpawnFor({ shell: "C:\\Windows\\System32\\bash.exe", args: ["-s"], commandTransport: "stdin" }, "echo hi", env, "PI_BASH_COMMAND"), { file: "C:\\Windows\\System32\\bash.exe", args: ["-s"], env, stdin: "echo hi" });
	const git = shellSpawnFor({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c", "runner"], commandTransport: "env" }, "echo hi", env, "PI_BASH_COMMAND");
	assert.deepEqual(git, { file: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c", "runner"], env: { KEEP: "1", PI_BASH_COMMAND: "echo hi" } });
	assert.equal((env as Record<string, string>).PI_BASH_COMMAND, undefined, "the caller's environment is not changed");
});

test("spawnShell runs the whole command in bash by each transport, as hooks and gates start it", { skip: process.platform === "win32" }, async () => {
	// What pi's runner for Git Bash (and WSL's `bash -s`) does with the command, here with the bash on this machine.
	const runner = `: "\${PI_BASH_COMMAND?missing}"; eval -- "unset PI_BASH_COMMAND; $PI_BASH_COMMAND"`;
	const command = "x=$'two\\nlines'; [[ $x == two* ]] && printf '%s|' \"$x\" \"${PI_BASH_COMMAND-unset}\" \"$KEEP\"";
	const dir = tmp("platform-spawn-");
	for (const config of [{ shell: "bash", args: ["-c"] }, { shell: "bash", args: ["-s"], commandTransport: "stdin" as const }, { shell: "bash", args: ["-c", runner], commandTransport: "env" as const }]) {
		const child = spawnShell(shellSpawnFor(config, command, { PATH: process.env.PATH, KEEP: "kept" }, "PI_BASH_COMMAND"), dir, { stdout: "pipe", stderr: "ignore" });
		let out = "";
		child.stdout?.setEncoding("utf8").on("data", (t: string) => (out += t));
		await new Promise((r) => child.once("close", r));
		assert.equal(out, "two\nlines|unset|kept|", JSON.stringify(config));
	}
});

test("on Linux and macOS a command runs in bash, the shell pi's bash tool uses, not sh", { skip: process.platform === "win32" }, async () => {
	const how = await shellSpawn("[[ a == a ]] && echo bash:$BASH_VERSION", { PATH: process.env.PATH });
	assert.match(run(how), /^bash:\d/);
});

/** Run `fn` with HOME and pi's agent directory set to `home` and `home/agent`, then put them back. */
async function inHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
	const was = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
	process.env.HOME = home;
	process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
	try {
		return await fn();
	} finally {
		for (const [k, v] of Object.entries(was)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	}
}

/** A home directory with a fake shell that says what it was given, and pi's agent directory in it. */
function homeWithFakeShell(): { home: string; fake: string } {
	const home = tmp("platform-home-");
	const fake = path.join(home, "fake-shell");
	fs.writeFileSync(fake, '#!/bin/sh\necho "fake shell got: $2"\n', { mode: 0o755 });
	fs.mkdirSync(path.join(home, "agent"));
	return { home, fake };
}

test("the shellPath in pi's global settings chooses the shell, read again for each command", { skip: process.platform === "win32" }, async () => {
	const { home, fake } = homeWithFakeShell();
	await inHome(home, async () => {
		assert.match(run(await shellSpawn("echo real:$BASH_VERSION")), /^real:\d/, "no shellPath: pi's own search");
		fs.writeFileSync(path.join(home, "agent", "settings.json"), JSON.stringify({ shellPath: fake }));
		assert.equal(run(await shellSpawn("echo real")), "fake shell got: echo real\n", "a shellPath set later applies to the next command");
	});
});

test("with no shell to run it in, a gate is a failed look with pi's reason, and a warning hook says why", { skip: process.platform === "win32" }, async () => {
	const { home } = homeWithFakeShell();
	fs.writeFileSync(path.join(home, "agent", "settings.json"), JSON.stringify({ shellPath: path.join(home, "no-such-bash") }));
	await inHome(home, async () => {
		const look = await lookCommand("true", { cwd: home });
		assert.equal(look.look.kind, "failed");
		assert.match(look.look.kind === "failed" ? look.look.why : "", /^could not start: .*no-such-bash/);
		fs.writeFileSync(path.join(home, "hooks.toml"), `[[hook]]\nevent = "agent_end"\ncommand = "true"\non_failure = "warn"\n`);
		const warnings: string[] = [];
		const runner = new HookRunner({ allowProjectHooks: false, loopsDir: home, projectCwd: home, projectTrust: true, warn: (m) => warnings.push(m), getSession: () => ({ cwd: home }) });
		runner.load();
		await runner.fire({ event: "agent_end" });
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /no-such-bash/);
	});
});

test("children started for pi-loops open no console window on Windows", () => {
	assert.equal(OWN_GROUP.windowsHide, true);
});

test("a project's settings cannot choose the shell: not the project's .pi, not the home directory's", { skip: process.platform === "win32" }, async () => {
	const { home, fake } = homeWithFakeShell();
	const project = path.join(home, "project");
	for (const dir of [path.join(project, ".pi"), path.join(home, ".pi")]) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ shellPath: fake }));
	}
	const cwd = process.cwd();
	process.chdir(project);
	try {
		await inHome(home, async () => assert.match(run(await shellSpawn("echo real:$BASH_VERSION")), /^real:\d/));
	} finally {
		process.chdir(cwd);
	}
});

test("a setup script runs in bash, as a file: $0 is the script, a path with quotes and $ reaches it whole", { skip: process.platform === "win32" }, async () => {
	const dir = tmp("platform-word-");
	const odd = path.join(dir, "it's a $HOME `x` \"dir\"");
	fs.mkdirSync(odd);
	const script = path.join(odd, "setup.sh");
	fs.writeFileSync(script, '[[ a == a ]] && echo "bash ran $0 in $(pwd)"; echo oops >&2; exit 3\n');
	// `pwd` prints the real path: on macOS the temporary directory /var is /private/var.
	assert.deepEqual(await runShellScript(script, odd), { code: 3, output: `bash ran ${script} in ${fs.realpathSync(odd)}\noops` });
	assert.deepEqual(fs.readdirSync(dir), [path.basename(odd)], "nothing in the path ran");
});

test("a setup script that runs past its time ends, with what it started in the background", { skip: process.platform === "win32" }, async () => {
	const dir = tmp("platform-script-");
	const script = path.join(dir, "setup.sh");
	const pidFile = path.join(dir, "pid");
	fs.writeFileSync(script, `sleep 30 & echo $! > pid; echo started; wait\n`);
	const t0 = Date.now();
	const r = await runShellScript(script, dir, 500);
	assert.ok(Date.now() - t0 < 5000, "the timeout ends the script");
	assert.deepEqual(r, { code: 1, output: "started\ntimed out after 0.5s" });
	const sleeper = Number(fs.readFileSync(pidFile, "utf8"));
	assert.equal(await gone(sleeper), true, "the background sleep outlived the timeout");
});

/** Whether `pid` ends within two seconds. */
async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 100; i++) {
		try {
			process.kill(pid, 0);
			await new Promise((r) => setTimeout(r, 20));
		} catch {
			return true;
		}
	}
	return false;
}

test("on Windows endTree runs taskkill /T for a running child only: Windows reuses an ended child's pid", () => {
	const killed: number[] = [];
	const child = (exitCode: number | null, signalCode: string | null) => ({ pid: 4242, exitCode, signalCode, kill: () => assert.fail("not this way on Windows") }) as unknown as ChildProcess;
	endTree(child(null, null), "win32", (pid) => killed.push(pid));
	endTree(child(0, null), "win32", (pid) => killed.push(pid));
	endTree(child(null, "SIGTERM"), "win32", (pid) => killed.push(pid));
	assert.deepEqual(killed, [4242]);
});

test("endTree ends what the shell started in the background, not only the shell", { skip: process.platform === "win32" }, async () => {
	const dir = tmp("platform-tree-");
	const pidFile = path.join(dir, "pid");
	const child = spawn("bash", ["-c", `sleep 30 & echo $! > "$0"; wait`, pidFile], { stdio: "ignore", ...OWN_GROUP });
	for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 20));
	const sleeper = Number(fs.readFileSync(pidFile, "utf8"));
	const closed = new Promise((r) => child.once("close", r));
	endTree(child);
	await closed;
	assert.equal(await gone(sleeper), true, "the background sleep outlived endTree");
});

test("a setup script that ends by itself leaves a service it started running", { skip: process.platform === "win32" }, async (t) => {
	const dir = tmp("platform-service-");
	const script = path.join(dir, "setup.sh");
	fs.writeFileSync(script, "nohup sleep 30 >/dev/null 2>&1 & echo $! > pid; echo ok\n");
	assert.deepEqual(await runShellScript(script, dir), { code: 0, output: "ok" });
	const service = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
	t.after(() => {
		try {
			process.kill(service, "SIGKILL");
		} catch {
			/* ended already */
		}
	});
	await new Promise((r) => setTimeout(r, 200));
	assert.doesNotThrow(() => process.kill(service, 0), "the service the setup started was ended");
});

test("a setup script's output keeps a character that two reads split", { skip: process.platform === "win32" }, async () => {
	const dir = tmp("platform-utf8-");
	const script = path.join(dir, "setup.sh");
	fs.writeFileSync(script, "yes 中 | tr -d '\\n' | head -c 300000\n");
	const { code, output } = await runShellScript(script, dir);
	assert.equal(code, 0);
	assert.equal(output, "中".repeat(100000));
});

test("pi in the terminal: PI_BIN when set, pi on PATH on Linux and macOS, this Node with pi's bin.pi on Windows", () => {
	const dir = tmp("platform-pi-");
	fs.mkdirSync(path.join(dir, "dist"));
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ bin: { pi: "dist/cli.js" } }));
	const pkg = () => dir;
	assert.deepEqual(piInTerminal({ PI_BIN: "/opt/pi" }, pkg, "linux"), { command: "/opt/pi", args: [] });
	assert.deepEqual(piInTerminal({}, pkg, "linux"), { command: "pi", args: [] });
	assert.deepEqual(piInTerminal({}, pkg, "darwin"), { command: "pi", args: [] });
	assert.deepEqual(piInTerminal({}, pkg, "win32"), { command: process.execPath, args: [path.join(dir, "dist/cli.js")] });
	assert.deepEqual(piInTerminal({ PI_BIN: "C:\\pi.exe" }, pkg, "win32"), { command: "C:\\pi.exe", args: [] });
});
