import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ShellConfig } from "@earendil-works/pi-coding-agent";
import { piAgentDir } from "./config.ts";
import { errorText } from "./error-text.ts";

export interface ShellSpawn {
	readonly file: string;
	readonly args: string[];
	readonly env: NodeJS.ProcessEnv;
	readonly stdin?: string;
}

export function shellSpawnFor(config: ShellConfig, command: string, env: NodeJS.ProcessEnv, envVar: string): ShellSpawn {
	const transport = config.commandTransport ?? "argv";
	if (transport === "env") return { file: config.shell, args: [...config.args], env: { ...env, [envVar]: command } };
	if (transport === "stdin") return { file: config.shell, args: [...config.args], env, stdin: command };
	return { file: config.shell, args: [...config.args, command], env };
}

export function globalShellPath(agentDir: string = piAgentDir()): string | undefined {
	try {
		const value = (JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")) as { shellPath?: unknown }).shellPath;
		return typeof value === "string" && value ? value : undefined;
	} catch {
		return undefined;
	}
}

async function piShell(): Promise<{ config: ShellConfig; envVar: string }> {
	const sdk = await import("@earendil-works/pi-coding-agent");
	return { config: sdk.getShellConfig(globalShellPath()), envVar: sdk.SHELL_COMMAND_ENV_VAR };
}

export async function shellSpawn(command: string, env: NodeJS.ProcessEnv = process.env): Promise<ShellSpawn> {
	const { config, envVar } = await piShell();
	return shellSpawnFor(config, command, env, envVar);
}

export const OWN_GROUP = { detached: process.platform !== "win32", windowsHide: true } as const;

export function spawnShell(how: ShellSpawn, cwd: string, output: { stdout: "pipe" | "ignore"; stderr: "pipe" | "ignore" }): ChildProcess {
	const child = spawn(how.file, how.args, { cwd, env: how.env, stdio: [how.stdin === undefined ? "ignore" : "pipe", output.stdout, output.stderr], ...OWN_GROUP });
	if (how.stdin !== undefined) {
		child.stdin?.on("error", () => {});
		child.stdin?.end(how.stdin);
	}
	return child;
}

export function endTree(child: ChildProcess, platform: NodeJS.Platform = process.platform, taskkill: (pid: number) => void = taskkillTree): void {
	try {
		if (!child.pid) child.kill("SIGKILL");
		else if (platform !== "win32") process.kill(-child.pid, "SIGKILL");
		else if (child.exitCode === null && child.signalCode === null) taskkill(child.pid);
	} catch {
		/* the tree is gone already: nothing is left to end */
	}
}

function taskkillTree(pid: number): void {
	const child = spawn(path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", detached: true, windowsHide: true });
	child.once("error", () => {});
	child.unref();
}

const SCRIPT_OUTPUT_CHARS = 1 << 20;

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

export function piCommand(env: NodeJS.ProcessEnv, piPackage: () => string): { command: string; args: string[] } {
	if (env.PI_BIN) return { command: env.PI_BIN, args: [] };
	const dir = piPackage();
	const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
	const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
	if (typeof bin !== "string") throw new Error(`${dir}/package.json names no bin.pi`);
	return { command: process.execPath, args: [path.join(dir, bin)] };
}

export function piInTerminal(env: NodeJS.ProcessEnv, piPackage: () => string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
	if (env.PI_BIN || platform === "win32") return piCommand(env, piPackage);
	return { command: "pi", args: [] };
}
