/**
 * What differs between Linux, macOS and Windows for running a command, in one place. pi-loops
 * follows pi's own choices on each system rather than making its own: a shell command runs in the
 * shell pi's bash tool uses (Git Bash on Windows), found by pi's exported `getShellConfig`, with the
 * `shellPath` the person set in pi's settings. Other modules do not test `process.platform` to run a
 * shell command or to end one.
 *
 * pi's SDK is loaded only when a command runs, so the `pi-loops` CLI, which imports this module
 * through its callers, does not pay about a second to load it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ShellConfig } from "@earendil-works/pi-coding-agent";
import { piAgentDir } from "./config.ts";
import { errorText } from "./error-text.ts";

/** How to spawn a shell command: the file, its argv, the environment, and what to write to its stdin. */
export interface ShellSpawn {
	readonly file: string;
	readonly args: string[];
	readonly env: NodeJS.ProcessEnv;
	/** Set when the shell reads the command from stdin: spawn with stdin piped and write this. */
	readonly stdin?: string;
}

/**
 * `command` for the shell in `config`, the way pi's bash tool passes it: after the args, on stdin,
 * or in the environment variable `envVar` (pi's `SHELL_COMMAND_ENV_VAR`), as pi does for Git Bash,
 * whose argv parser cuts a long command (pi's #12340).
 */
export function shellSpawnFor(config: ShellConfig, command: string, env: NodeJS.ProcessEnv, envVar: string): ShellSpawn {
	const transport = config.commandTransport ?? "argv";
	if (transport === "env") return { file: config.shell, args: [...config.args], env: { ...env, [envVar]: command } };
	if (transport === "stdin") return { file: config.shell, args: [...config.args], env, stdin: command };
	return { file: config.shell, args: [...config.args, command], env };
}

/**
 * The `shellPath` in pi's global `settings.json`, read on every call, so a change applies to the next
 * command. Only the global file: the settings of a project, which a cloned repository can carry, must
 * not choose what runs a loop's commands. A file that is missing or does not parse names no shell,
 * as pi reads it too. Read here, not through pi's SettingsManager, which locks the file to read it.
 */
export function globalShellPath(agentDir: string = piAgentDir()): string | undefined {
	try {
		const value = (JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")) as { shellPath?: unknown }).shellPath;
		return typeof value === "string" && value ? value : undefined;
	} catch {
		return undefined; // no settings, or settings being written: pi's own search
	}
}

/**
 * The shell pi uses on this system (`globalShellPath`, else pi's search), and pi's name for the
 * variable that carries a command to Git Bash. Throws pi's own error when no shell is found (on
 * Windows: no Git Bash and no bash on PATH).
 */
async function piShell(): Promise<{ config: ShellConfig; envVar: string }> {
	const sdk = await import("@earendil-works/pi-coding-agent");
	return { config: sdk.getShellConfig(globalShellPath()), envVar: sdk.SHELL_COMMAND_ENV_VAR };
}

/** How to run `command` in the shell pi uses on this system (`piShell`). */
export async function shellSpawn(command: string, env: NodeJS.ProcessEnv = process.env): Promise<ShellSpawn> {
	const { config, envVar } = await piShell();
	return shellSpawnFor(config, command, env, envVar);
}

/**
 * Spawn options that make a child its own process group on Linux and macOS, so `endTree` reaches
 * what it started, and keep a console window from opening for it on Windows.
 */
export const OWN_GROUP = { detached: process.platform !== "win32", windowsHide: true } as const;

/**
 * Start `how` in `cwd` with `OWN_GROUP`: its environment and, when the shell reads the command from
 * stdin, the command written there. Stdin is otherwise closed. stdout and stderr are as asked.
 */
export function spawnShell(how: ShellSpawn, cwd: string, output: { stdout: "pipe" | "ignore"; stderr: "pipe" | "ignore" }): ChildProcess {
	const child = spawn(how.file, how.args, { cwd, env: how.env, stdio: [how.stdin === undefined ? "ignore" : "pipe", output.stdout, output.stderr], ...OWN_GROUP });
	if (how.stdin !== undefined) {
		child.stdin?.on("error", () => {}); // a shell that exits before reading its command
		child.stdin?.end(how.stdin);
	}
	return child;
}

/**
 * End `child` and everything it started: its process group on Linux and macOS (spawned with
 * `OWN_GROUP`), so a command the shell left in the background ends too. On Windows, where a group
 * does not exist, its process tree through `taskkill`, and only while the child runs: Windows
 * gives an ended child's pid to the next process soon, and `taskkill /T` would end that one's tree.
 */
export function endTree(child: ChildProcess, platform: NodeJS.Platform = process.platform, taskkill: (pid: number) => void = taskkillTree): void {
	try {
		if (!child.pid) child.kill("SIGKILL");
		else if (platform !== "win32") process.kill(-child.pid, "SIGKILL");
		else if (child.exitCode === null && child.signalCode === null) taskkill(child.pid);
	} catch {
		/* the tree is gone already: nothing is left to end */
	}
}

/**
 * `taskkill /T` for `pid`, as pi ends a tree: System32's own `taskkill.exe`, so a `taskkill.exe` in
 * the project directory or on PATH is not the one that runs, and not waited for.
 */
function taskkillTree(pid: number): void {
	const child = spawn(path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", detached: true, windowsHide: true });
	child.once("error", () => {});
	child.unref();
}

/** The most characters `runShellScript` keeps from each of stdout and stderr. */
const SCRIPT_OUTPUT_CHARS = 1 << 20;

/**
 * Run the script file `script` with the shell pi uses (bash, or Git Bash on Windows), and collect its
 * exit code and its output. The shell reads the file itself, so `$0` is the script. A shell that
 * cannot be found, a timeout and a signal are code 1 with the reason as output. A timeout ends
 * everything the script started (`endTree`). The script ends when its output closes, so a service it
 * starts must send its output elsewhere; then a script that ends by itself may leave a process
 * running, as a setup that starts a service means to.
 */
export async function runShellScript(script: string, cwd: string, timeoutMs: number = 120_000): Promise<{ code: number; output: string }> {
	let shell: string;
	try {
		shell = (await piShell()).config.shell;
	} catch (err) {
		return { code: 1, output: errorText(err) };
	}
	return new Promise((resolve) => {
		const out = { stdout: "", stderr: "" };
		let done = false;
		const finish = (code: number, why?: string) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({ code, output: [out.stdout, out.stderr, why ?? ""].map((t) => t.trim()).filter(Boolean).join("\n") });
		};
		const child = spawn(shell, [script], { cwd, stdio: ["ignore", "pipe", "pipe"], ...OWN_GROUP });
		for (const name of ["stdout", "stderr"] as const) {
			// Decoded as a stream, so a character split between two chunks stays whole.
			child[name].setEncoding("utf8");
			child[name].on("data", (text: string) => {
				if (out[name].length < SCRIPT_OUTPUT_CHARS) out[name] = (out[name] + text).slice(0, SCRIPT_OUTPUT_CHARS);
			});
		}
		const timer = setTimeout(() => {
			endTree(child);
			finish(1, `timed out after ${timeoutMs / 1000}s`);
		}, timeoutMs);
		child.on("error", (err) => finish(1, `could not start ${shell}: ${err.message}`));
		child.on("close", (code) => finish(code ?? 1, code === null ? "ended by a signal" : undefined));
	});
}

/**
 * How to run pi as a child: `PI_BIN` when it is set, else this Node with pi's own `bin.pi`. Never a
 * `pi` found on PATH: a LaunchAgent's PATH is `/usr/bin:/bin`. `piPackage` is src/pi-resolver.mjs's.
 */
export function piCommand(env: NodeJS.ProcessEnv, piPackage: () => string): { command: string; args: string[] } {
	if (env.PI_BIN) return { command: env.PI_BIN, args: [] };
	const dir = piPackage();
	const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
	const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
	if (typeof bin !== "string") throw new Error(`${dir}/package.json names no bin.pi`);
	return { command: process.execPath, args: [path.join(dir, bin)] };
}

/**
 * How to run pi in this terminal for the person: `PI_BIN` when it is set, else `pi` from PATH on
 * Linux and macOS, as they would type it. On Windows `pi` on PATH is npm's `pi.cmd`, which Node
 * spawns only through a shell, so this Node runs pi's own `bin.pi` (`piCommand`) there.
 */
export function piInTerminal(env: NodeJS.ProcessEnv, piPackage: () => string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
	if (env.PI_BIN || platform === "win32") return piCommand(env, piPackage);
	return { command: "pi", args: [] };
}
