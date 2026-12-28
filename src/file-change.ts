/** A scheduled comparison of a public, single-line counter. No shell, command expansion or model. */
import * as fs from "node:fs";
import * as path from "node:path";
import { guardTurn, judgeCall } from "./guard.ts";
import type { EventLog } from "./events.ts";
import type { LoopJob } from "./store.ts";
import { failedRun, type RunnerResult } from "./runner.ts";
import { errorText } from "./error-text.ts";

type Readings = Pick<EventLog, "append" | "newest">;
const LIMIT = 200;

/** One plain project file. Never follow a replacement link or wait on a pipe. */
function sample(file: string): string | undefined {
	let fd: number | undefined;
	try {
		if (!fs.lstatSync(file).isFile()) return undefined;
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > LIMIT) return undefined;
		const buf = Buffer.alloc(LIMIT + 1);
		const n = fs.readSync(fd, buf);
		if (n !== stat.size || n > LIMIT) return undefined;
		const raw = buf.toString("utf8", 0, n);
		return Buffer.from(raw).equals(buf.subarray(0, n)) ? raw : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function reading(events: Readings, job: LoopJob, row: string, name: string): string | undefined {
	const source = `file:${job.id}:${row}:${name}` as const;
	const saved = events.newest().find((e) => e.source === source && e.project === job.cwd);
	if (saved) return saved.raw;
	const raw = sample(path.join(job.cwd, name));
	return raw === undefined ? undefined : events.append(source, raw, { project: job.cwd }).raw;
}

function permitted(job: LoopJob, name: string, dir: string): boolean {
	const call = { toolName: "read", toolCallId: job.id, input: { path: name }, cwd: job.cwd };
	const turn = guardTurn(undefined, [], Date.now(), job);
	if (job.builtinTools && !job.builtinTools.includes("read")) return false;
	return job.tools?.includes("read") === true &&
		judgeCall(call, turn, { loopsDir: dir, allowCommands: [] }).kind === "allow";
}

function matching(raw: string | undefined, mask: string): string | undefined {
	const value = raw?.replace(/\r?\n$/, "");
	return value && value.replace(/[0-9]+/g, "#") === mask && !value.includes("#") ? value : undefined;
}

export function fileChange(job: LoopJob, previous: string | undefined, row: string,
	dir: string, events: Readings | undefined): RunnerResult | undefined {
	if (!job.recipe || !/^@file-change(?:\s|$)/.test(job.prompt)) return undefined;
	const spec = /^@file-change ([A-Za-z0-9][A-Za-z0-9_.-]{0,63}) (#(?:[._-]#)*)$/.exec(job.prompt);
	if (!spec || job.verify || job.gate) {
		return failedRun("Invalid file comparison. Use @file-change NAME #.#.# alone.");
	}
	const [, name, mask] = spec;
	if (!permitted(job, name, dir)) return failedRun("File comparison refused. The job needs read permission.");
	if (!events) return failedRun("File comparison needs the event log.");
	try {
		const before = matching(previous, mask);
		const value = matching(reading(events, job, row, name), mask);
		const news = before && value && before !== value ? `<inbox>${name}: ${before} → ${value}</inbox>` : "";
		const state = value ?? before;
		return {
			ok: true, timedOut: false, exitCode: 0, usage: { input: 0, output: 0, cost: 0, turns: 0 },
			text: state ? `<loop-state>${state}</loop-state>${news}` : "",
			...(!value ? { warning: `No matching value in ${name}. The notes are unchanged.` } : {}),
		};
	} catch (err) {
		return failedRun(`Could not record the file comparison: ${errorText(err)}`);
	}
}
