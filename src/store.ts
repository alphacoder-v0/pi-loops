/**
 * Persistent job store: one JSON file shared by every pi process on the machine,
 * plus per-job loop-state Markdown files and a run log.
 *
 * Layout (default root ~/.pi/agent/loops, override with PI_LOOPS_DIR):
 *   jobs.json            all jobs (global, survives pi restarts)
 *   state/<job-id>.md    loop state — the "state spine", human-readable
 *   inbox.jsonl          the triage inbox (see inbox.ts)
 *   runs.jsonl           run log, bounded
 *   leases/, requests/     which process holds a conversation, and what is queued for it (lease.ts, requests.ts)
 *   *.lock               mkdir locks
 */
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
	/** The machine that started it: another host's pid table says nothing about this run. */
	host?: string;
	runId: string;
	pid: number;
	startedAt: string;
}

export interface LoopJob {
	id: string;
	name?: string;
	schedule: Schedule;
	/** false = inject-and-run into the owning session; true = loop (fresh sub-agent + state spine + inbox). */
	stateful: boolean;
	prompt: string;
	/** Working directory the sub-agent runs in. */
	cwd: string;
	/** "provider/model-id" for the sub-agent; undefined → inherit from the hosting session at run time. */
	model?: string;
	thinking?: string;
	tools?: string[];
	/**
	 * The built-in tools (read, bash, edit, …) of the chat it was made in, when no `tools` were given:
	 * it runs in the background, which has no `--tools` of its own, and must not get more than that chat.
	 */
	builtinTools?: string[];
	enabled: boolean;
	/** Maker/checker: a second sub-agent reviews findings before they enter the inbox. */
	verify?: boolean;
	/** "provider/model-id" for the checker; undefined → same as the maker. */
	checkerModel?: string;
	/** Fire once when its scheduler starts if a tick was missed while it was not running (default true). */
	catchUp: boolean;
	timeoutMs?: number;
	/** The recipe that created this job (`/recipe add`), so `/recipe list|remove` can find it. */
	recipe?: string;
	createdAt: string;
	createdBy?: { sessionId?: string; cwd: string };
	/**
	 * `"project"`: the loop belongs to its project, not a conversation (made where no saved
	 * conversation was, recipe.ts installScope), and has no `createdBy`. A job with neither is from
	 * before `createdBy` existed.
	 */
	owner?: "project";
	/** non-stateful jobs only: the session that receives the message. */
	sessionId?: string;
	/**
	 * The page's suggestion for this loop that a person answered with Keep (src/job-tune.ts): the
	 * same one is not offered again. Its key names the schedule, so a schedule change makes a new one.
	 */
	tuneKept?: string;
	/** Why it does not run, when pi-loops or a person turned it off. */
	disabled?: Disabled;
	/** A watch nobody has said yes to yet (design 2.5): `enabled` is false, nothing runs it, and only its answer sets it up. */
	proposed?: { at: string; session: string };
	/**
	 * A loop only: a command looked at before a due slot's row is written (design 3.3). While its
	 * output is the one the last gated run saw, the slot is held and no model is called. Only a person
	 * sets one: `--gate`, a recipe's `gate` key, or their yes to a proposal that shows it.
	 */
	gate?: { kind: "command"; command: string };
}

/** The reason of a job a person turned off: main's `/cron disable` wrote no error, so a list shows the last failure instead. */
export const DISABLED_BY_PERSON = "disabled by a person";

/** Why a job does not run, and who said so. `at` is a stamp. */
export interface Disabled {
	code: "person" | "session-gone" | "cwd-missing" | "schedule" | "interrupted";
	/** One line for a person. It ends with what to do when there is something to do. */
	why: string;
	at: string;
}


/** Who asked for a run by hand: the conversation the request came from. */
export interface RunRequester {
	sessionId: string;
	also?: string[];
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
	/** The notes the run wrote were over the cap: characters written, and characters kept in the index (src/notes.ts `notesWrite`). */
	notesCut?: { from: number; to: number };
	model?: string;
	usage?: { input: number; output: number; cost: number; turns: number; cacheRead?: number; cacheWrite?: number };
	/** Something the run survived but the user should know about (a pinned model that fell back). */
	warning?: string;
	/** Provider retries and context compactions inside the run: a quiet retry storm looks clean without these. */
	retries?: number;
	compactions?: number;
	summary?: string;
	/** Child session id / transcript file (inspect with /cron trace, resume with `pi --session <file>`). */
	sessionId?: string;
	sessionFile?: string;
	/** Present when the job has verify=true and the maker reported findings. */
	checker?: CheckerRecord;
	/** The session that created this run's job (job.createdBy.sessionId), so its results can be counted for that conversation. */
	forSession?: string;
	/**
	 * Which run of its loop this was: the job's run count plus one when the record was written. A
	 * stopped run does not raise the count, so the run after it has the same ordinal. Absent on a record
	 * written before 0.24, and on a plain job's turn. The run log is halved as it grows, so counting
	 * records cannot tell run 3 from run 300.
	 */
	ordinal?: number;
	/**
	 * The conversation a person asked for this run from (`/cron run`, the page's run button). Its card
	 * goes there, whatever the run's number. Absent on a scheduled run and on a record written before
	 * 0.24.0 had it.
	 */
	requestedBy?: RunRequester;
	/** The run was stopped (a person, a quit, a restart), not failed: it gets no card and is no failure. */
	aborted?: true;
	/** Set beside `aborted` when a person stopped it (the page's Stop, `pi-loops abort`, `/triggers abort`), which `aborted` alone cannot tell from a quit. */
	stoppedBy?: "person";
	/** Where that person stopped it: the browser page, or a terminal (`pi-loops abort`, `/triggers abort`). */
	stoppedFrom?: "page" | "cli";
	/**
	 * The process that ran it was gone before it wrote a record, and the closing of its row wrote
	 * this one: `ok: false`, `error: "the process running it stopped"`. Never beside `aborted`.
	 */
	interrupted?: true;
	/** The request row this run claimed. */
	row?: string;
	/** Other loop runs stopped by the same process death. */
	stop?: ProcessStop;
	/** Findings the run reported that the repeat rule did not file again: a `new` finding of the loop has the same text. Absent when there were none. */
	repeats?: number;
	/** The notes of the follow-ups that started this run (`cause: "wake"`): `/cron runs` says the first, and `wake_me` counts these runs. */
	woken?: string[];
	/** Their ids, as the row carried them (`woken_ids`). */
	woken_ids?: string[];
	/** What started the run. M5a writes `answer` only. */
	cause?: "slot" | "run" | "wake" | "answer" | "check" | "push";
	/** The session file this run resumed. Present on a run that opened a transcript in place of a new one. */
	resumed?: string;
	/** The run of an answer to a question: whether the granted call was made. Only the guard of the live run knows. */
	grant_used?: boolean;
}

export interface CheckerRecord {
	ok: boolean;
	error?: string;
	/** Findings the checker kept (after rewrite) — these entered the inbox. */
	kept: number;
	/** Findings the checker dropped, with its reasons. */
	dropped: Array<{ text: string; reason: string }>;
	/** Findings the checker gave no verdict for; they enter the inbox marked unverified. */
	unreviewed: number;
	durationMs: number;
	cost: number;
	model?: string;
	sessionFile?: string;
}

/** Transcripts kept per loop; older ones are deleted when a run completes. */
export const SESSIONS_KEPT_PER_JOB = 20;
export const PINNED_TRANSCRIPTS_MAX = 100;

/** Past this the run log is halved (docs/configuration.md). */
export const RUNS_ROTATE_BYTES = 1_000_000;

/**
 * Which session a plain (inject) job belongs to. A sub-agent that schedules one is acting for the
 * session that runs it, so the parent's id wins over the child's throwaway one. Loops are
 * machine-global and belong to no session.
 */
export function owningSessionId(stateful: boolean, sessionId: string | undefined, parentSessionId?: string): string | undefined {
	if (stateful) return undefined;
	return parentSessionId || sessionId;
}

/**
 * Does pi still have a session with this id? A plain job whose session is gone can never inject
 * again, so this is what parks one.
 *
 * pi names the sessions it starts `<sessionsRoot>/<encoded cwd>/<timestamp>_<id>.jsonl`, and that
 * name is the cheap answer. It is not the authority, though: a session started from the browser
 * front end is created by asking pi to switch to a path that does not exist yet, and the id pi
 * mints for it cannot be known in time to put in the name. Believing the name disabled every
 * inject-and-run job in such a session ten minutes after it was made — and `/cron gc` deletes what
 * this parks. The header is what `listSessions` already reads, and it is what decides here too.
 */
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
			continue; // not a directory
		}
		if (files.some((f) => f.endsWith(suffix) || f === `${sessionId}.jsonl`)) return true;
		rest.push([dir, files]);
	}
	// Nothing is named after it, which is the usual answer for a session that is really gone — so
	// this second pass runs on the way to "no", and the scan that calls it runs every ten minutes.
	for (const [dir, files] of rest) {
		for (const f of files) {
			if (!f.endsWith(".jsonl")) continue;
			if (headerId(path.join(dir, f)) === sessionId) return true;
		}
	}
	return false;
}

/** The job definitions, and the lock every writer of them holds (the conversion of version 2 too). */
export const JOBS_FILE = "jobs.json";
export const JOBS_LOCK = "jobs.lock";

/**
 * On-disk shape of `jobs.json`, bumped whenever a field becomes load-bearing, so an older pi-loops sharing this directory refuses
 * the file instead of silently rewriting it without that field. Version 2 added `verify`/`checkerModel`,
 * `timeoutMs` and a job's failures in a row (and a `host` that gated dispatch until 0.19.0: pi-loops runs
 * on one machine, so the field is ignored when read and dropped when written). Version 3 holds
 * definitions only, with `disabled`: a job's cursor is in `clock.json`, its runs in `runs.jsonl` and
 * its going run on its row (src/convert-v2.ts converts a version 2 file at the start).
 */
export const JOBS_FILE_VERSION = 3;

/** A write that meets a `version: 2` file after the start: someone put `jobs.json.v2.bak` back while pi-loops ran. */
export class JobsNotConverted extends Error {
	constructor(file: string) {
		super(`${file}: version 2 was put back while pi-loops ran; restart pi-loops to convert it`);
		this.name = "JobsNotConverted";
	}
}

/** Local `YYYY-MM-DD`, so a day boundary means the same thing here as it does to the user. */
function localDay(ms: number): string {
	return new Date(ms).toLocaleDateString("en-CA");
}

interface JobsFile {
	version: number;
	jobs: LoopJob[];
}

/** The jobs of a file and whether it is the version 2 one that a conversion at the next start turns into version 3. */
interface Parsed {
	readonly jobs: LoopJob[];
	readonly v2: boolean;
}

/** The records of runs.jsonl's text: one per line that is a JSON object; a torn or blank line is skipped. The one reading of the run log. */
export function runRecordsOf(text: string): RunRecord[] {
	return text.split("\n").flatMap((line) => {
		if (!line.trim()) return [];
		try {
			const value: unknown = JSON.parse(line);
			return value !== null && typeof value === "object" && !Array.isArray(value) ? [value as RunRecord] : [];
		} catch {
			return []; // a torn line: a write that a crash cut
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

	/** Where a job's sub-agent transcripts live. Created on demand. */
	sessionDirFor(jobId: string): string {
		const dir = path.join(this.sessionsDir, jobId);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	}

	/** Keep the newest `keep` transcripts and up to `PINNED_TRANSCRIPTS_MAX` pinned files. Best effort. */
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

	/** Read all jobs. A missing file is an empty store; a corrupt or too-new file throws. */
	load(): LoopJob[] {
		return this.parse(this.read()).jobs;
	}

	/** The file exactly as it is on disk, or undefined when it does not exist yet. */
	private read(): string | undefined {
		try {
			return fs.readFileSync(this.jobsFile, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return undefined;
			throw err;
		}
	}

	private parse(text: string | undefined): Parsed {
		if (text === undefined) return { jobs: [], v2: false }; // no file yet: a machine with no jobs
		// An existing but empty file is damage (a torn write, an external truncation), not "no jobs".
		// Returning [] here would let the next tick's write erase every job with no error anywhere.
		if (!text.trim()) throw new Error(`${this.jobsFile} is empty; restore it from ${this.jobsFile}.bak or delete it to start over`);
		let parsed: JobsFile;
		try {
			parsed = JSON.parse(text) as JobsFile;
		} catch (err: any) {
			throw new Error(`${this.jobsFile}: ${errorText(err)}`);
		}
		// A file stamped by a newer pi-loops may carry fields this build does not know and would
		// drop on its next write. Refuse it instead: two versions sharing a $HOME must not silently
		// downgrade each other's jobs.
		if (typeof parsed?.version === "number" && parsed.version > JOBS_FILE_VERSION) {
			throw new Error(`${this.jobsFile}: version ${parsed.version} was written by a newer pi-loops (this build understands ${JOBS_FILE_VERSION}); upgrade pi-loops`);
		}
		if (!Array.isArray(parsed?.jobs)) throw new Error(`${this.jobsFile}: missing "jobs" array`);
		// Until 0.19.0 a job carried the hostname that created it and other machines ignored it.
		// pi-loops runs on one machine: the stamp is dropped here and gone on the next write.
		for (const j of parsed.jobs) delete (j as { host?: unknown }).host;
		// A version 2 file here was put back after the start converted it: read as definitions, written never.
		if (typeof parsed.version === "number" && parsed.version < JOBS_FILE_VERSION) return { jobs: (parsed.jobs as unknown as V2Job[]).map((job) => fromV2(job).job), v2: true };
		return { jobs: parsed.jobs, v2: false };
	}

	/** The last content that parsed, so a truncated `jobs.json` has something to restore from. */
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

	/**
	 * Read-modify-write under the cross-process lock. `fn` returns the new job list.
	 *
	 * A pass that changes nothing writes nothing: every pi window runs this on every 30s tick, so an
	 * unconditional save means three idle windows rewriting the file 8640 times a day — and a file
	 * whose mtime moves constantly tells a reader nothing about when the automation last changed.
	 */
	async mutate<T>(fn: (jobs: LoopJob[]) => { jobs: LoopJob[]; result: T }): Promise<T> {
		return withFileLock(this.lockPath, () => {
			const before = this.read();
			const parsed = this.parse(before);
			// Its counters are not in clock.json yet: a write would lose them before the next start converts the file.
			if (parsed.v2) throw new JobsNotConverted(this.jobsFile);
			const { jobs, result } = fn(parsed.jobs);
			if (before === undefined && !jobs.length) return result; // no file and no jobs: create nothing
			const next = this.serialize(jobs);
			if (next !== before) {
				// The content that just parsed is worth keeping: it is what a truncated file is restored from.
				if (before !== undefined) this.backup(before);
				writeFileAtomic(this.jobsFile, next);
			}
			return result;
		});
	}

	/** Update one job in place. Returns the updated job, or undefined when it no longer exists. */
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

	/** Turn a job off with its reason. A job already off keeps the reason it has. */
	async disable(id: string, disabled: Disabled): Promise<LoopJob | undefined> {
		return this.update(id, (job) => {
			if (!job.enabled) return;
			job.enabled = false;
			job.disabled = disabled;
		});
	}

	/** Turn a job on, and forget why it was off. A proposal is left as it is: only its answer sets it up (src/watch-plan.ts `answerProposal`). */
	async enable(id: string): Promise<LoopJob | undefined> {
		return this.update(id, (job) => {
			if (job.proposed) return;
			job.enabled = true;
			delete job.disabled;
		});
	}

	/**
	 * Remove every job matching `pred`; returns them. Its state and transcripts are kept unless
	 * `purge` is set — the caller decides, as with `remove` — because the usual way to change a job
	 * is to remove it and add it again, and a stateful loop's notes are what it accumulated.
	 */
	async removeWhere(pred: (job: LoopJob) => boolean, opts: { purge?: boolean } = {}): Promise<LoopJob[]> {
		const removed = await this.mutate((jobs) => ({ jobs: jobs.filter((j) => !pred(j)), result: jobs.filter(pred) }));
		if (!opts.purge) return removed;
		for (const job of removed) this.purgeState(job.id);
		return removed;
	}

	/**
	 * Remove a job. Its loop state — the notes it accumulated over months, and the whole reason a
	 * stateful loop can say "only what changed" — is kept unless `purge` is set, because the usual
	 * way to change a job's schedule or prompt is to remove it and add it again. Nothing deletes
	 * the state file from any production path either. Transcripts follow the state.
	 */
	async remove(id: string, opts: { purge?: boolean } = {}): Promise<LoopJob | undefined> {
		const removed = await this.mutate((jobs) => {
			const job = jobs.find((j) => j.id === id);
			return { jobs: jobs.filter((j) => j.id !== id), result: job };
		});
		if (removed && opts.purge) this.purgeState(id);
		return removed;
	}

	/** Delete one loop's notes (the index and its notes directory) and transcripts (`/cron gc --purge`). */
	purgeState(id: string): void {
		try {
			fs.rmSync(this.statePath(id), { force: true });
			fs.rmSync(this.notesDir(id), { recursive: true, force: true });
			fs.rmSync(path.join(this.sessionsDir, id), { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	}

	/**
	 * Loop state and transcripts left behind by removed jobs, so `/cron gc` can offer to clear both.
	 * An id qualifies if a `state/<id>.md`, a `state/<id>/` notes directory or a `sessions/<id>/`
	 * directory is there and no job claims it; `bytes` is the state file plus the whole notes and
	 * transcript trees, since that is what `purgeState` deletes.
	 */
	orphanStates(): Array<{ id: string; bytes: number }> {
		const live = new Set(this.load().map((j) => j.id));
		const bytes = new Map<string, number>();
		const add = (id: string, n: number) => {
			if (!live.has(id)) bytes.set(id, (bytes.get(id) ?? 0) + n);
		};
		// The whole tree: `purgeState` deletes a directory recursively, so counting only the files
		// directly under it understated what `/cron gc` is about to remove.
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
				return 0; // an unreadable directory counts 0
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

	/** The loop's notes directory, `state/<id>/`: the files it keeps, and `overflow.md`. */
	notesDir(jobId: string): string {
		return notesDirOf(this.dir, jobId);
	}

	/** The index as it is on disk: it was capped when it was written (src/notes.ts `notesWrite`). */
	readState(jobId: string): string | undefined {
		try {
			const text = fs.readFileSync(this.statePath(jobId), "utf8");
			return text.trim() ? text.trim() : undefined;
		} catch (err: any) {
			if (err?.code === "ENOENT") return undefined;
			throw err;
		}
	}

	/** Write the index as given: the caller gives what `notesWrite` decided. */
	writeState(jobId: string, state: string): void {
		writeFileAtomic(this.statePath(jobId), `${state}\n`);
	}

	/** The whole text of a write that was cut, in `state/<id>/overflow.md`. */
	writeOverflow(jobId: string, text: string): void {
		fs.mkdirSync(this.notesDir(jobId), { recursive: true });
		writeFileAtomic(path.join(this.notesDir(jobId), OVERFLOW_FILE), `${text}\n`);
	}


	/**
	 * Append one run record, then rotate if the log grew past its cap. Both under `runs.lock`:
	 * rotation rewrites the whole file, so an append that walked in between another process's read
	 * and its write would simply be lost. Its own lock rather than `jobs.lock` — this is a
	 * synchronous spin, and `mutate` holds `jobs.lock` across an await.
	 */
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

	/** runs.jsonl as it is on disk: empty when it is not there yet, a throw for any other failure to read it. */
	private runsText(): string {
		try {
			return fs.readFileSync(this.runsFile, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return "";
			throw err;
		}
	}

	/**
	 * What automation has cost since `sinceMs`. A loop that dies with its session never needs this;
	 * one that outlives it does, because nobody is watching the bill. A headless host runs for days,
	 * so the only way a user learns the cost is if something adds it up.
	 *
	 * `total` includes `rotated` — costs whose individual records the log has already
	 * dropped — because a cap that forgets what rotation ate stops capping. `byJob` covers only the
	 * records still in the log, and `sinceMs` is rounded down to its local day for the rotated part.
	 */
	spend(sinceMs: number): { total: number; runs: number; rotated: number; byJob: Map<string, { cost: number; runs: number; name?: string }> } {
		const byJob = new Map<string, { cost: number; runs: number; name?: string }>();
		let total = 0;
		let runs = 0;
		for (const rec of this.allRuns()) {
			const at = Date.parse(rec.finishedAt || rec.startedAt);
			// An unparseable stamp must not count toward today forever: one such record carrying a
			// real cost above the cap would pause every job on the machine, permanently.
			if (!Number.isFinite(at) || at < sinceMs) continue;
			const cost = (rec.usage?.cost ?? 0) + (rec.checker?.cost ?? 0);
			total += cost;
			runs++;
			// A project's checks are in the log under its check lane, which names no job: the line says whose checks they are.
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

	/** Every record still in the log (it is rotated, so this is bounded). */
	allRuns(): RunRecord[] {
		return this.listRuns(undefined, Number.MAX_SAFE_INTEGER);
	}

	/**
	 * Halve the log once it passes `RUNS_ROTATE_BYTES`, after folding what is about to be dropped
	 * into the daily totals. The log rotates by size, so on a busy machine the morning's records can
	 * be gone before the day is over — and a spend cap reading only the log would then see the day as
	 * cheap and resume dispatching. `spend.json` is a few hundred bytes and rotation never touches
	 * it. Caller holds `runs.lock`.
	 */
	private rotateRuns(): void {
		try {
			const size = fs.statSync(this.runsFile).size;
			if (size < RUNS_ROTATE_BYTES) return;
			const lines = fs.readFileSync(this.runsFile, "utf8").split("\n").filter(Boolean);
			const keep = Math.floor(lines.length / 2);
			// One record can be over the limit on its own, and `slice(-0)` is the whole array — so
			// without this the file would never shrink and its cost would be counted twice.
			this.foldSpend(keep === 0 ? lines : lines.slice(0, lines.length - keep));
			writeFileAtomic(this.runsFile, keep === 0 ? "" : `${lines.slice(-keep).join("\n")}\n`);
		} catch {
			/* best effort */
		}
	}

	/** Daily totals that outlive rotation: `{ "2026-09-09": 1.23 }`, kept for a week. */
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

	/** What rotation already folded away on or after `sinceMs`, so a cap still counts it. */
	rotatedSpend(sinceMs: number): number {
		const from = localDay(sinceMs);
		let total = 0;
		for (const [day, cost] of Object.entries(this.rotatedSpendByDay())) if (day >= from) total += cost;
		return total;
	}
}

/**
 * Resolve an id / unique id prefix / exact name — and, with `ordinals: true`, "<n>", the 1-based
 * position in `jobs`. A number is a position in a list the caller printed, so only a caller that
 * printed one may ask for it (`/cron`, which numbers what it shows); everywhere else, the
 * model-facing tools included, an all-digit ref resolves to nothing.
 */
export function resolveJobRef(jobs: LoopJob[], ref: string, opts?: { ordinals?: boolean }): LoopJob | undefined {
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) return opts?.ordinals ? jobs[Number(trimmed) - 1] : undefined;
	const exact = jobs.find((j) => j.id === trimmed || j.name === trimmed);
	if (exact) return exact;
	const byPrefix = jobs.filter((j) => j.id.startsWith(trimmed));
	return byPrefix.length === 1 ? byPrefix[0] : undefined;
}

/** The eleven counters a job of a version 2 `jobs.json` carried beside its definition. */
export interface V2Counters {
	lastDueAt?: string;
	lastFiredAt?: string;
	lastCompletedAt?: string;
	lastError?: string;
	running?: RunningMarker;
	runCount: number;
	skippedOverlap: number;
	/** Failures in a row. Cleared by a success; drives the backoff in the scheduler. */
	consecutiveFailures?: number;
	/**
	 * A slot handed back unrun: the host's turn in a closed conversation was taken back by a window,
	 * or stopped by the host itself (a stop, an upgrade, the budget), or its process died before a
	 * record was written. The next dispatch runs it at once instead of calling it missed — the
	 * catch-up rule is for slots nobody tried, and this one was tried. Cleared by the next claim.
	 */
	owedSlot?: string;
	/**
	 * Runs in a row that started and never finished: the process running them died mid-run. Three
	 * park the job (disabled, with why) rather than letting one that takes its process down with it
	 * do so on every start. Cleared by a run that finishes, and by enabling the job again.
	 */
	interruptions?: number;
	/**
	 * When this job's `cwd` was first found missing, if it still is.
	 *
	 * A directory that is not there at this instant is usually not a directory that is gone: a
	 * network mount, an external disk or an encrypted volume comes up *after* the first pi does at
	 * boot. Disabling on the first miss killed jobs for being twenty seconds early. Cleared the
	 * moment the directory is back — so this is a transient marker like `lastError`, which is why
	 * it does not bump `JOBS_FILE_VERSION`: an older build sharing this directory drops it on its
	 * next write, and the only consequence is that the grace period starts again.
	 */
	cwdMissingSince?: string;
}

/** A job as a version 2 `jobs.json` holds it: the definition and the counters, and no `disabled`. */
export type V2Job = Omit<LoopJob, "disabled" | "proposed"> & V2Counters;

/** The end of the `lastError` of a job whose conversation was gone: such a job is `disabled.code: "session-gone"`, and `/cron gc` removes it. */
export const DEAD_SESSION_MARKER = "no longer exists (/cron gc removes it)";

/** The disabled marker a disabled v2 job implies, from its error text or the person's switch. */
function v2Disabled(job: V2Job, error: string | undefined): Disabled {
	const why = error ?? DISABLED_BY_PERSON;
	const code: Disabled["code"] = why.endsWith(DEAD_SESSION_MARKER) ? "session-gone" : why.startsWith("disabled: cwd ") ? "cwd-missing" : why.startsWith("parked: ") ? "interrupted" : why.startsWith("disabled: ") ? "schedule" : "person";
	const at = [job.lastCompletedAt, job.lastFiredAt, job.createdAt].find(validStamp) ?? stamp(0);
	return { code, why, at };
}

/** The clock entry a v2 job's counters imply, each field kept only when it is what it says. */
function v2Clock(job: V2Job, due: string | undefined, fired: string | undefined, error: string | undefined, noteAt: string | undefined): JobClock {
	return {
		...(due ? { slot: due } : {}),
		...(fired ? { fired } : {}),
		runs: Number.isInteger(job.runCount) && (job.runCount as number) >= 0 ? (job.runCount as number) : 0,
		...(Number.isInteger(job.skippedOverlap) && (job.skippedOverlap as number) > 0 ? { collapsed: job.skippedOverlap as number } : {}),
		...(error && job.enabled && noteAt ? { note: { at: noteAt, text: error } } : {}),
		...(validStamp((job as { clearedAt?: unknown }).clearedAt) ? { cleared: (job as { clearedAt?: unknown }).clearedAt as string } : {}),
	};
}

/** Read a version 2 job as its version 3 definition and clock entry. */
export function fromV2(job: V2Job): { job: LoopJob; clock: JobClock } {
	const {
		lastDueAt, lastFiredAt, runCount, lastCompletedAt, lastError, running: _running,
		skippedOverlap, consecutiveFailures: _consecutiveFailures,
		owedSlot: _owedSlot, interruptions: _interruptions, cwdMissingSince: _cwdMissingSince,
		clearedAt, ...definition
	} = job as V2Job & { clearedAt?: unknown };
	// A hand-edited file may hold anything: each field is kept only when it is what it says, and a
	// field that is not is dropped alone, so the rest of the cursor stays readable (src/clock.ts validEntry).
	const due = validStamp(lastDueAt) ? lastDueAt : undefined;
	const fired = validStamp(lastFiredAt) ? lastFiredAt : undefined;
	const error = typeof lastError === "string" ? lastError : undefined;
	const noteAt = due ?? (validStamp(job.createdAt) ? job.createdAt : undefined);
	const disabled = job.enabled ? undefined : v2Disabled(job, error);
	return {
		job: { ...definition, enabled: job.enabled, ...(disabled ? { disabled } : {}) },
		clock: v2Clock(job, due, fired, error, noteAt),
	};
}
