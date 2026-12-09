import * as fs from "node:fs";
import * as path from "node:path";
import { pidAlive } from "./lock.ts";
import { capRedacted } from "./redact.ts";
import { stamp } from "./schedule.ts";

export const MAX_LOG_BYTES = 2_000_000;

export const MAX_LOG_LINE_CHARS = 4000;

export function logText(message: string): string {
	return capRedacted(message, MAX_LOG_LINE_CHARS);
}

export function rotateInPlace(file: string, maxBytes: number = MAX_LOG_BYTES): void {
	try {
		if (fs.statSync(file).size < maxBytes) return;
		const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
		const keep = Math.floor(lines.length / 2);
		fs.writeFileSync(file, keep === 0 ? "" : `${lines.slice(-keep).join("\n")}\n`);
	} catch {
		/* best effort */
	}
}

export type LogLevel = "info" | "warn" | "error";

export class LoopsLog {
	readonly file: string;
	private failed = false;

	constructor(dir: string, name: string) {
		this.file = path.join(dir, "logs", name);
	}

	write(level: LogLevel, message: string): void {
		if (this.failed) return;
		const line = `${stamp()} ${level.padEnd(5)} ${logText(message)}\n`;
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			fs.appendFileSync(this.file, line);
			rotateInPlace(this.file);
		} catch {
			this.failed = true;
		}
	}

	info(message: string): void {
		this.write("info", message);
	}
	warn(message: string): void {
		this.write("warn", message);
	}
	error(message: string): void {
		this.write("error", message);
	}

	tail(n = 40): string[] {
		try {
			return fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean).slice(-n);
		} catch {
			return [];
		}
	}

}

export function pruneLogs(dir: string, keep = 5): void {
	const logsDir = path.join(dir, "logs");
	try {
		const files = fs
			.readdirSync(logsDir)
			.filter((f) => f.startsWith("pi-") && f.endsWith(".log"))
			.map((f) => ({ f, mtime: fs.statSync(path.join(logsDir, f)).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);
		for (const { f } of files.slice(keep)) {
			const pid = Number(f.slice(3, -4));
			if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) continue;
			fs.rmSync(path.join(logsDir, f), { force: true });
		}
	} catch {
		/* nothing to prune */
	}
}
