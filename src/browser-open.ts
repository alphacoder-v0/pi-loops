
import { spawn } from "node:child_process";
import * as os from "node:os";
import { pathToFileURL } from "node:url";

export type Opener = { cmd: string; args: string[]; cwd?: string; okExit: number[]; waitMs: number };

const QUICK_MS = 1_500;
const XDG_OPEN_MS = 10_000;

export type OpenEnv = { platform: NodeJS.Platform; release: string; env: NodeJS.ProcessEnv };

export function isRemoteTty(env: NodeJS.ProcessEnv = process.env): boolean {
	return ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "MOSH_CONNECTION"].some((k) => !!env[k]);
}

function isWsl(e: Pick<OpenEnv, "platform" | "release" | "env">): boolean {
	return e.platform === "linux" && (!!e.env.WSL_DISTRO_NAME || /microsoft/i.test(e.release));
}

export function openerFor(e: OpenEnv & { target: string }): Opener[] | "no-display" | "remote" {
	if (isRemoteTty(e.env)) return "remote";
	const t = e.target;
	if (e.platform === "darwin") return [{ cmd: "open", args: [t], okExit: [0], waitMs: QUICK_MS }];
	if (e.platform === "win32") return [{ cmd: "rundll32", args: ["url.dll,FileProtocolHandler", t], okExit: [0], waitMs: QUICK_MS }];
	if (isWsl(e))
		return [
			{ cmd: "rundll32.exe", args: ["url.dll,FileProtocolHandler", t], cwd: "/mnt/c", okExit: [0], waitMs: QUICK_MS },
			{ cmd: "cmd.exe", args: ["/c", "start", "", t.replace(/[\^&|]/g, "^$&")], cwd: "/mnt/c", okExit: [0], waitMs: QUICK_MS },
		];
	if (!e.env.DISPLAY && !e.env.WAYLAND_DISPLAY) return "no-display";
	return [{ cmd: "xdg-open", args: [t], okExit: [0], waitMs: XDG_OPEN_MS }];
}

export function openFileTarget(file: string, e: Pick<OpenEnv, "platform" | "release" | "env">): string | undefined {
	const href = pathToFileURL(file).href;
	if (!isWsl(e)) return href;
	const distro = e.env.WSL_DISTRO_NAME;
	return distro && !/[\\:*?"<>|]/.test(file) ? `file://wsl.localhost/${encodeURIComponent(distro)}${href.slice("file://".length)}` : undefined;
}

export function thisMachine(): OpenEnv {
	return { platform: process.platform, release: os.release(), env: process.env };
}

export async function openUrl(target: string, e: OpenEnv = thisMachine(), waitMs?: number): Promise<boolean> {
	const openers = openerFor({ ...e, target });
	if (typeof openers === "string") return false;
	for (const opener of openers) if (await tryOpener(opener, e.env, waitMs ?? opener.waitMs)) return true;
	return false;
}

function tryOpener(o: Opener, env: NodeJS.ProcessEnv, waitMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(o.cmd, o.args, { stdio: "ignore", detached: true, cwd: o.cwd, env, windowsHide: true });
		} catch {
			resolve(false);
			return;
		}
		const timer = setTimeout(() => {
			child.unref();
			resolve(true);
		}, waitMs);
		child.once("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolve(code !== null && o.okExit.includes(code));
		});
	});
}

export type CopyCommand = { cmd: string; args: string[]; cwd?: string };

export function copyCommandsFor(e: OpenEnv): CopyCommand[] {
	if (isRemoteTty(e.env)) return [];
	if (e.platform === "darwin") return [{ cmd: "pbcopy", args: [] }];
	if (e.platform === "win32") return [{ cmd: "clip", args: [] }];
	if (e.platform !== "linux") return [];
	const windows = isWsl(e) ? [{ cmd: "clip.exe", args: [], cwd: "/mnt/c" }] : [];
	return [
		...windows,
		...(e.env.WAYLAND_DISPLAY ? [{ cmd: "wl-copy", args: [] }] : []),
		...(e.env.DISPLAY ? [{ cmd: "xclip", args: ["-selection", "clipboard"] }, { cmd: "xsel", args: ["--clipboard", "--input"] }] : []),
	];
}

export async function copyText(text: string, e: OpenEnv = thisMachine()): Promise<boolean> {
	for (const c of copyCommandsFor(e)) if (await runCopy(c, text, e.env)) return true;
	return false;
}

const COPY_WAIT_MS = 5_000;

function runCopy(c: CopyCommand, text: string, env: NodeJS.ProcessEnv): Promise<boolean> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(c.cmd, c.args, { stdio: ["pipe", "ignore", "ignore"], cwd: c.cwd, env, windowsHide: true });
		} catch {
			resolve(false);
			return;
		}
		const timer = setTimeout(() => {
			child.kill();
			resolve(false);
		}, COPY_WAIT_MS);
		child.once("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolve(code === 0);
		});
		child.stdin?.once("error", () => {});
		child.stdin?.end(text);
	});
}
