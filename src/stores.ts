import * as fs from "node:fs";
import * as path from "node:path";
import { type ClockFile, ClockStore } from "./clock.ts";
import { convertStores } from "./convert-v2.ts";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";
import { Inbox } from "./inbox.ts";
import { RequestStore } from "./requests.ts";
import { runHistory, type JobHistory } from "./job-status.ts";
import { RunList } from "./run-list.ts";
import { JobStore, type LoopJob } from "./store.ts";
import { TriggerStore } from "./triggers.ts";
import { HOLD_ENDED, holdLine, resumeUpgrade } from "./upgrade-hold.ts";

export interface Book {
	readonly jobs: readonly LoopJob[];
	readonly clock: ClockFile;
}
export interface Stores {
	readonly dir: string;
	readonly jobs: JobStore;
	readonly clock: ClockStore;
	readonly inbox: Inbox;
	readonly requests: RequestStore;
	readonly rules: TriggerStore;
	book(): Book;
	history(): ReadonlyMap<string, JobHistory>;
}

/** The cursors of a loops directory (`clock.json`), for a reader that opens no other store. */
export function clockStore(dir: string): ClockStore {
	return new ClockStore({ file: path.join(dir, "clock.json"), lock: path.join(dir, "clock.lock") }, { locked: withFileLockSync, write: writeFileAtomic });
}

/** The run history of each job, read again only when the run log changed (its size and mtime). */
export function historyOf(jobs: JobStore): () => ReadonlyMap<string, JobHistory> {
	let stamp = "";
	let histories: ReadonlyMap<string, JobHistory> = new Map();
	return () => {
		let current = "missing";
		try { const stat = fs.statSync(jobs.runsFile); current = `${stat.size}:${stat.mtimeMs}`; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		if (current !== stamp) {
			histories = runHistory(jobs.allRuns());
			stamp = current;
		}
		return histories;
	};
}

export function openStores(dir: string, log: (line: string) => void = () => {}): Stores {
	const { removed, held } = convertStores(dir, log);
	if (removed.length) log(`removed ${removed.join(", ")}: files of an older version that nothing reads now`);
	// The start that converted, and so paused, ends the pause at once when no older pi-loops runs here
	// (src/upgrade-hold.ts): the file is written before the conversion's commit point, and removed here.
	if (held) {
		const r = resumeUpgrade(dir);
		log(r.resumed ? HOLD_ENDED : holdLine(r.olderPids));
	}
	const jobs = new JobStore(dir);
	const inbox = new Inbox(dir);
	const requests = new RequestStore(dir);
	const rules = new TriggerStore(dir);
	const clock = clockStore(dir);
	const history = historyOf(jobs);
	return {
		dir, jobs, clock, inbox, requests, rules,
		book() {
			return { jobs: jobs.load(), clock: clock.read() };
		},
		history,
	};
}

/** How long `removeJob` waits for an aborted run to write its record. */
export const REMOVE_DRAIN_MS = 2_000;

export async function removeJob(stores: Pick<Stores, "jobs">, runs: RunList | undefined, id: string, opts: { purge?: boolean } = {}): Promise<{ job: ReturnType<JobStore["load"]>[number] | undefined; aborted: number }> {
	const runIds = runs?.all().filter((run) => run.jobId === id).map((run) => run.runId) ?? [];
	for (const runId of runIds) runs?.get(runId)?.ctrl.abort();
	const deadline = Date.now() + REMOVE_DRAIN_MS;
	while (runIds.some((runId) => runs?.get(runId) !== undefined) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
	return { job: await stores.jobs.remove(id, opts), aborted: runIds.length };
}

