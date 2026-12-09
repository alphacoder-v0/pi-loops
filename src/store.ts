import * as fs from "node:fs";
import * as path from "node:path";
import type { JobClock } from "./clock.ts";
import { withFileLock, withFileLockSync, writeFileAtomic, appendLines } from "./lock.ts";
import { parseLane } from "./lane.ts";
import { headerId } from "./session-head.ts";
import { OVERFLOW_FILE, notesDirOf, walkNoLinks } from "./notes.ts";
import { type Schedule, stamp, validStamp } from "./schedule.ts";
import { errorText } from "./error-text.ts";

export const MAX_PROMPT_BYTES = 8192;

export interface RunningMarker {
	host?: string;
	runId: string;
	pid: number;
	startedAt: string;
}

export interface LoopJob {
	id: string;
	name?: string;
	schedule: Schedule;
	stateful: boolean;
	prompt: string;
	cwd: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	builtinTools?: string[];
	enabled: boolean;
	verify?: boolean;
	checkerModel?: string;
	catchUp: boolean;
	timeoutMs?: number;
	recipe?: string;
	createdAt: string;
	createdBy?: { sessionId?: string; cwd: string };
	owner?: "project";
	sessionId?: string;
	tuneKept?: string;
	disabled?: Disabled;
	proposed?: { at: string; session: string };
	gate?: { kind: "command"; command: string };
}

/** The reason of a job a person turned off: main's `/cron disable` wrote no error, so a list shows the last failure instead. */
export const DISABLED_BY_PERSON = "disabled by a person";

export interface Disabled {
	code: "person" | "session-gone" | "cwd-missing" | "schedule" | "interrupted";
	why: string;
	at: string;
}


export interface RunRequester {
	sessionId: string;
}

export interface ProcessStop {
	readonly pid: number;
	readonly procStart?: string;
	readonly runs: readonly string[];
}

export interface RunRecord {
	runId: string;
	jobId: string;
	jobName?: string;
	stateful: boolean;
	cwd: string;
	pid: number;
	startedAt: string;
	finishedAt: string;
	ok: boolean;
	exitCode?: number;
	error?: string;
	findings: number;
	droppedFindings: number;
	stateUpdated: boolean;
	notesCut?: { from: number; to: number };
	model?: string;
	usage?: { input: number; output: number; cost: number; turns: number; cacheRead?: number; cacheWrite?: number };
	warning?: string;
	retries?: number;
	compactions?: number;
	summary?: string;
	sessionId?: string;
	sessionFile?: string;
	checker?: CheckerRecord;
	forSession?: string;
	ordinal?: number;
	requestedBy?: RunRequester;
	aborted?: true;
	stoppedBy?: "person";
	stoppedFrom?: "page" | "cli";
	interrupted?: true;
	row?: string;
	stop?: ProcessStop;
	repeats?: number;
	woken?: string[];
	woken_ids?: string[];
	cause?: "slot" | "run" | "wake" | "answer" | "check" | "push";
	resumed?: string;
	grant_used?: boolean;
}

export interface CheckerRecord {
	ok: boolean;
	error?: string;
	kept: number;
	dropped: Array<{ text: string; reason: string }>;
	unreviewed: number;
	durationMs: number;
	cost: number;
	model?: string;
	sessionFile?: string;
}

export const SESSIONS_KEPT_PER_JOB = 20;
export const PINNED_TRANSCRIPTS_MAX = 100;

export const RUNS_ROTATE_BYTES = 1_000_000;

export function owningSessionId(stateful: boolean, sessionId: string | undefined, parentSessionId?: string): string | undefined {
	if (stateful) return undefined;
	return parentSessionId || sessionId;
}

export function sessionExists(sessionsRoot: string, sessionId: string): boolean {
	let projects: string[];
	try {
		projects = fs.readdirSync(sessionsRoot);
	} catch {
		return false;
	}
	const suffix = `_${sessionId}.jsonl`;
	const rest: Array<[string, string[]]> = [];
	for (const p of projects) {
		const dir = path.join(sessionsRoot, p);
		let files: string[];
		try {
			files = fs.readdirSync(dir);
		} catch {
			continue;
		}
		if (files.some((f) => f.endsWith(suffix) || f === `${sessionId}.jsonl`)) return true;
		rest.push([dir, files]);
	}
	for (const [dir, files] of rest) {
		for (const f of files) {
			if (!f.endsWith(".jsonl")) continue;
			if (headerId(path.join(dir, f)) === sessionId) return true;
		}
	}
	return false;
}

export const JOBS_FILE = "jobs.json";
export const JOBS_LOCK = "jobs.lock";

export const JOBS_FILE_VERSION = 3;

export class JobsNotConverted extends Error {
	constructor(file: string) {
		super(`${file}: version 2 was put back while pi-loops ran; restart pi-loops to convert it`);
		this.name = "JobsNotConverted";
	}
}

function localDay(ms: number): string {
	return new Date(ms).toLocaleDateString("en-CA");
}

interface JobsFile {
	version: number;
	jobs: LoopJob[];
}

interface Parsed {
	readonly jobs: LoopJob[];
	readonly v2: boolean;
}

export function runRecordsOf(text: string): RunRecord[] {
	return text.split("\n").flatMap((line) => {
		if (!line.trim()) return [];
		try {
			const value: unknown = JSON.parse(line);
			return value !== null && typeof value === "object" && !Array.isArray(value) ? [value as RunRecord] : [];
		} catch {
			return [];
		}
	});
}

export class JobStore {
	readonly dir: string;
	readonly jobsFile: string;
	readonly stateDir: string;
	readonly runsFile: string;
	readonly sessionsDir: string;
	private readonly lockPath: string;
	private readonly runsLockPath: string;

	constructor(dir: string) {
		this.dir = dir;
		this.jobsFile = path.join(dir, JOBS_FILE);
		this.stateDir = path.join(dir, "state");
		this.runsFile = path.join(dir, "runs.jsonl");
		this.sessionsDir = path.join(dir, "sessions");
		this.lockPath = path.join(dir, JOBS_LOCK);
		this.runsLockPath = path.join(dir, "runs.lock");
	}

	sessionDirFor(jobId: string): string {
		const dir = path.join(this.sessionsDir, jobId);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	}

	pruneSessions(jobId: string, keep = SESSIONS_KEPT_PER_JOB, pinned?: ReadonlySet<string>): void {
		const dir = path.join(this.sessionsDir, jobId);
		try {
			const files = fs
				.readdirSync(dir)
				.filter((f) => f.endsWith(".jsonl"))
				.map((f) => ({ file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
				.sort((a, b) => b.mtime - a.mtime);
			const protectedFiles = new Set(files.filter(({ file }) => pinned?.has(path.resolve(file))).slice(0, PINNED_TRANSCRIPTS_MAX).map(({ file }) => file));
			const newest = new Set(files.slice(0, keep).map(({ file }) => file));
			for (const { file } of files) if (!protectedFiles.has(file) && !newest.has(file)) fs.rmSync(file, { force: true });
		} catch {
			/* nothing to prune */
		}
	}

	load(): LoopJob[] {
		return this.parse(this.read()).jobs;
	}

	private read(): string | undefined {
		try {
			return fs.readFileSync(this.jobsFile, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return undefined;
			throw err;
		}
	}

	private parse(text: string | undefined): Parsed {
		if (text === undefined) return { jobs: [], v2: false };
		if (!text.trim()) throw new Error(`${this.jobsFile} is empty; restore it from ${this.jobsFile}.bak or delete it to start over`);
		let parsed: JobsFile;
		try {
			parsed = JSON.parse(text) as JobsFile;
		} catch (err: any) {
			throw new Error(`${this.jobsFile}: ${errorText(err)}`);
		}
		if (typeof parsed?.version === "number" && parsed.version > JOBS_FILE_VERSION) {
			throw new Error(`${this.jobsFile}: version ${parsed.version} was written by a newer pi-loops (this build understands ${JOBS_FILE_VERSION}); upgrade pi-loops`);
		}
		if (!Array.isArray(parsed?.jobs)) throw new Error(`${this.jobsFile}: missing "jobs" array`);
		for (const j of parsed.jobs) delete (j as { host?: unknown }).host;
		if (typeof parsed.version === "number" && parsed.version < JOBS_FILE_VERSION) return { jobs: (parsed.jobs as unknown as V2Job[]).map((job) => fromV2(job).job), v2: true };
		return { jobs: parsed.jobs, v2: false };
	}

	private backup(text: string): void {
		try {
			writeFileAtomic(`${this.jobsFile}.bak`, text);
		} catch {
			/* a backup is a courtesy, never a reason to fail a write */
		}
	}

	private serialize(jobs: LoopJob[]): string {
		const file: JobsFile = { version: JOBS_FILE_VERSION, jobs };
		return `${JSON.stringify(file, null, 2)}\n`;
	}

	async mutate<T>(fn: (jobs: LoopJob[]) => { jobs: LoopJob[]; result: T }): Promise<T> {
		return withFileLock(this.lockPath, () => {
			const before = this.read();
			const parsed = this.parse(before);
			if (parsed.v2) throw new JobsNotConverted(this.jobsFile);
			const { jobs, result } = fn(parsed.jobs);
			if (before === undefined && !jobs.length) return result;
			const next = this.serialize(jobs);
			if (next !== before) {
				if (before !== undefined) this.backup(before);
				writeFileAtomic(this.jobsFile, next);
			}
			return result;
		});
	}

	async update(id: string, patch: (job: LoopJob) => void): Promise<LoopJob | undefined> {
		return this.mutate((jobs) => {
			const job = jobs.find((j) => j.id === id);
			if (job) patch(job);
			return { jobs, result: job };
		});
	}

	async add(job: LoopJob): Promise<LoopJob> {
		return this.mutate((jobs) => ({ jobs: [...jobs, job], result: job }));
	}

	async disable(id: string, disabled: Disabled): Promise<LoopJob | undefined> {
		return this.update(id, (job) => {
			if (!job.enabled) return;
			job.enabled = false;
			job.disabled = disabled;
		});
	}

	async enable(id: string): Promise<LoopJob | undefined> {
		return this.update(id, (job) => {
			if (job.proposed) return;
			job.enabled = true;
			delete job.disabled;
		});
	}

	async removeWhere(pred: (job: LoopJob) => boolean, opts: { purge?: boolean } = {}): Promise<LoopJob[]> {
		const removed = await this.mutate((jobs) => ({ jobs: jobs.filter((j) => !pred(j)), result: jobs.filter(pred) }));
		if (!opts.purge) return removed;
		for (const job of removed) this.purgeState(job.id);
		return removed;
	}

	async remove(id: string, opts: { purge?: boolean } = {}): Promise<LoopJob | undefined> {
		const removed = await this.mutate((jobs) => {
			const job = jobs.find((j) => j.id === id);
			return { jobs: jobs.filter((j) => j.id !== id), result: job };
		});
		if (removed && opts.purge) this.purgeState(id);
		return removed;
	}

	purgeState(id: string): void {
		try {
			fs.rmSync(this.statePath(id), { force: true });
			fs.rmSync(this.notesDir(id), { recursive: true, force: true });
			fs.rmSync(path.join(this.sessionsDir, id), { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	}

	orphanStates(): Array<{ id: string; bytes: number }> {
		const live = new Set(this.load().map((j) => j.id));
		const bytes = new Map<string, number>();
		const add = (id: string, n: number) => {
			if (!live.has(id)) bytes.set(id, (bytes.get(id) ?? 0) + n);
		};
		const treeBytes = (dir: string): number => {
			let size = 0;
			try {
				for (const f of walkNoLinks(dir)) {
					if (!f.isFile()) continue;
					try {
						size += fs.statSync(path.join(f.parentPath, f.name)).size;
					} catch {
						/* a file that vanished between the read and the stat counts 0 */
					}
				}
			} catch {
				return 0;
			}
			return size;
		};
		let states: fs.Dirent[] = [];
		try {
			states = fs.readdirSync(this.stateDir, { withFileTypes: true });
		} catch {
			/* no state directory yet */
		}
		for (const e of states) {
			if (e.isDirectory()) {
				add(e.name, treeBytes(path.join(this.stateDir, e.name)));
				continue;
			}
			if (!e.name.endsWith(".md")) continue;
			let size = 0;
			try {
				size = fs.statSync(path.join(this.stateDir, e.name)).size;
			} catch {
				/* a file that vanished between the read and the stat counts 0 */
			}
			add(e.name.slice(0, -3), size);
		}
		let transcripts: fs.Dirent[] = [];
		try {
			transcripts = fs.readdirSync(this.sessionsDir, { withFileTypes: true });
		} catch {
			/* no transcript directory yet */
		}
		for (const e of transcripts) if (e.isDirectory()) add(e.name, treeBytes(path.join(this.sessionsDir, e.name)));
		return [...bytes.entries()].map(([id, n]) => ({ id, bytes: n }));
	}


	statePath(jobId: string): string {
		return path.join(this.stateDir, `${jobId}.md`);
	}

	notesDir(jobId: string): string {
		return notesDirOf(this.dir, jobId);
	}

	readState(jobId: string): string | undefined {
		try {
			const text = fs.readFileSync(this.statePath(jobId), "utf8");
			return text.trim() ? text.trim() : undefined;
		} catch (err: any) {
			if (err?.code === "ENOENT") return undefined;
			throw err;
		}
	}

	writeState(jobId: string, state: string): void {
		writeFileAtomic(this.statePath(jobId), `${state}\n`);
	}

	writeOverflow(jobId: string, text: string): void {
		fs.mkdirSync(this.notesDir(jobId), { recursive: true });
		writeFileAtomic(path.join(this.notesDir(jobId), OVERFLOW_FILE), `${text}\n`);
	}


	appendRun(record: RunRecord): void {
		fs.mkdirSync(this.dir, { recursive: true });
		withFileLockSync(this.runsLockPath, () => {
			appendLines(this.runsFile, `${JSON.stringify(record)}\n`);
			this.rotateRuns();
		});
	}

	appendRunOnce(make: (records: readonly RunRecord[]) => RunRecord | undefined): RunRecord | undefined {
		fs.mkdirSync(this.dir, { recursive: true });
		return withFileLockSync(this.runsLockPath, () => {
			const record = make(runRecordsOf(this.runsText()));
			if (!record) return undefined;
			appendLines(this.runsFile, `${JSON.stringify(record)}\n`);
			this.rotateRuns();
			return record;
		});
	}

	listRuns(jobId?: string, limit = 20): RunRecord[] {
		const records = runRecordsOf(this.runsText());
		return (jobId ? records.filter((rec) => rec.jobId === jobId) : records).slice(-limit);
	}

	private runsText(): string {
		try {
			return fs.readFileSync(this.runsFile, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return "";
			throw err;
		}
	}

	spend(sinceMs: number): { total: number; runs: number; rotated: number; byJob: Map<string, { cost: number; runs: number; name?: string }> } {
		const byJob = new Map<string, { cost: number; runs: number; name?: string }>();
		let total = 0;
		let runs = 0;
		for (const rec of this.allRuns()) {
			const at = Date.parse(rec.finishedAt || rec.startedAt);
			if (!Number.isFinite(at) || at < sinceMs) continue;
			const cost = (rec.usage?.cost ?? 0) + (rec.checker?.cost ?? 0);
			total += cost;
			runs++;
			const name = rec.jobName ?? (parseLane(rec.jobId)?.kind === "check" ? `checks of ${path.basename(rec.cwd) || rec.cwd}` : undefined);
			const entry = byJob.get(rec.jobId) ?? { cost: 0, runs: 0, name };
			entry.cost += cost;
			entry.runs++;
			if (name) entry.name = name;
			byJob.set(rec.jobId, entry);
		}
		const rotated = this.rotatedSpend(sinceMs);
		return { total: total + rotated, runs, rotated, byJob };
	}

	allRuns(): RunRecord[] {
		return this.listRuns(undefined, Number.MAX_SAFE_INTEGER);
	}

	private rotateRuns(): void {
		try {
			const size = fs.statSync(this.runsFile).size;
			if (size < RUNS_ROTATE_BYTES) return;
			const lines = fs.readFileSync(this.runsFile, "utf8").split("\n").filter(Boolean);
			const keep = Math.floor(lines.length / 2);
			this.foldSpend(keep === 0 ? lines : lines.slice(0, lines.length - keep));
			writeFileAtomic(this.runsFile, keep === 0 ? "" : `${lines.slice(-keep).join("\n")}\n`);
		} catch {
			/* best effort */
		}
	}

	private foldSpend(dropped: string[]): void {
		const totals = this.rotatedSpendByDay();
		for (const rec of runRecordsOf(dropped.join("\n"))) {
			const at = Date.parse(rec.finishedAt || rec.startedAt);
			if (!Number.isFinite(at)) continue;
			const day = localDay(at);
			totals[day] = (totals[day] ?? 0) + (rec.usage?.cost ?? 0) + (rec.checker?.cost ?? 0);
		}
		const cutoff = localDay(Date.now() - 7 * 86_400_000);
		for (const day of Object.keys(totals)) if (day < cutoff) delete totals[day];
		try {
			writeFileAtomic(path.join(this.dir, "spend.json"), JSON.stringify(totals));
		} catch {
			/* best effort */
		}
	}

	private rotatedSpendByDay(): Record<string, number> {
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, "spend.json"), "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object") return {};
			const out: Record<string, number> = {};
			for (const [day, cost] of Object.entries(parsed as Record<string, unknown>)) {
				if (typeof cost === "number" && Number.isFinite(cost)) out[day] = cost;
			}
			return out;
		} catch {
			return {};
		}
	}

	rotatedSpend(sinceMs: number): number {
		const from = localDay(sinceMs);
		let total = 0;
		for (const [day, cost] of Object.entries(this.rotatedSpendByDay())) if (day >= from) total += cost;
		return total;
	}
}

export function resolveJobRef(jobs: LoopJob[], ref: string, opts?: { ordinals?: boolean }): LoopJob | undefined {
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) return opts?.ordinals ? jobs[Number(trimmed) - 1] : undefined;
	const exact = jobs.find((j) => j.id === trimmed || j.name === trimmed);
	if (exact) return exact;
	const byPrefix = jobs.filter((j) => j.id.startsWith(trimmed));
	return byPrefix.length === 1 ? byPrefix[0] : undefined;
}

export interface V2Counters {
	lastDueAt?: string;
	lastFiredAt?: string;
	lastCompletedAt?: string;
	lastError?: string;
	running?: RunningMarker;
	runCount: number;
	skippedOverlap: number;
	consecutiveFailures?: number;
	owedSlot?: string;
	interruptions?: number;
	cwdMissingSince?: string;
}

export type V2Job = Omit<LoopJob, "disabled" | "proposed"> & V2Counters;

export const DEAD_SESSION_MARKER = "no longer exists (/cron gc removes it)";

export function fromV2(job: V2Job): { job: LoopJob; clock: JobClock } {
	const {
		lastDueAt, lastFiredAt, runCount, lastCompletedAt, lastError, running: _running,
		skippedOverlap, consecutiveFailures: _consecutiveFailures,
		owedSlot: _owedSlot, interruptions: _interruptions, cwdMissingSince: _cwdMissingSince,
		clearedAt, ...definition
	} = job as V2Job & { clearedAt?: unknown };
	const due = validStamp(lastDueAt) ? lastDueAt : undefined;
	const fired = validStamp(lastFiredAt) ? lastFiredAt : undefined;
	const error = typeof lastError === "string" ? lastError : undefined;
	const noteAt = due ?? (validStamp(job.createdAt) ? job.createdAt : undefined);
	let disabled: Disabled | undefined;
	if (!job.enabled) {
		const why = error ?? DISABLED_BY_PERSON;
		const code: Disabled["code"] = why.endsWith(DEAD_SESSION_MARKER) ? "session-gone" : why.startsWith("disabled: cwd ") ? "cwd-missing" : why.startsWith("parked: ") ? "interrupted" : why.startsWith("disabled: ") ? "schedule" : "person";
		const at = [lastCompletedAt, lastFiredAt, job.createdAt].find(validStamp) ?? stamp(0);
		disabled = { code, why, at };
	}
	return {
		job: { ...definition, enabled: job.enabled, ...(disabled ? { disabled } : {}) },
		clock: {
			...(due ? { slot: due } : {}),
			...(fired ? { fired } : {}),
			runs: Number.isInteger(runCount) && runCount >= 0 ? runCount : 0,
			...(Number.isInteger(skippedOverlap) && skippedOverlap > 0 ? { collapsed: skippedOverlap } : {}),
			...(error && job.enabled && noteAt ? { note: { at: noteAt, text: error } } : {}),
			...(validStamp(clearedAt) ? { cleared: clearedAt } : {}),
		},
	};
}
