import * as fs from "node:fs";
import * as path from "node:path";
import { hex32 } from "./id.ts";
import { writeFileAtomic } from "./lock.ts";
import type { LoopRunDeps } from "./loop-run.ts";
import { notesWrite, OVERFLOW_FILE } from "./notes.ts";
import type { RunFinding } from "./protocol.ts";
import { previewRedacted } from "./redact.ts";
import type { ClaimedRow, Row } from "./requests.ts";
import type { JobStore, LoopJob, RunRecord } from "./store.ts";

export const SAVE_PENDING = "Delivery will retry automatically.";

export type ReviewedFinding = RunFinding & { verified?: boolean; reason?: string };

export interface LoopResult {
	record: RunRecord;
	reviewed: ReviewedFinding[];
	state?: string;
}

function resultFile(jobs: JobStore, jobId: string, row: Row): string {
	return path.join(jobs.sessionsDir, jobId, `${hex32(row.id)}.result.json`);
}

export function savingResult(jobs: JobStore, jobId: string, row: Row): boolean {
	return row.last_error === SAVE_PENDING || fs.existsSync(resultFile(jobs, jobId, row));
}

export function saveResult(jobs: JobStore, row: ClaimedRow, result: LoopResult): void {
	writeFileAtomic(resultFile(jobs, result.record.jobId, row), JSON.stringify({ v: 1, ...result }), 0o600);
}

export function clearResult(jobs: JobStore, jobId: string, row: ClaimedRow): void {
	fs.rmSync(resultFile(jobs, jobId, row), { force: true });
}

export function loadResult(jobs: JobStore, job: LoopJob, row: ClaimedRow): LoopResult | undefined {
	const file = resultFile(jobs, job.id, row);
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!entry && row.last_error !== SAVE_PENDING) return undefined;
	if (!entry?.isFile()) throw new Error("Cannot read the saved loop result.");
	const saved: LoopResult & { v: number } = JSON.parse(fs.readFileSync(file, "utf8"));
	const { record, reviewed, state } = saved;
	if (saved.v !== 1 || !record?.ok || record.jobId !== job.id || record.cwd !== job.cwd ||
		record.row !== row.id || record.runId !== row.run.id || !Array.isArray(reviewed) ||
		!reviewed.every((f) => typeof f?.text === "string") || (state !== undefined && typeof state !== "string")) {
		throw new Error("The saved loop result does not match this run.");
	}
	// The queue remembers a return even after the run log rotates.
	if (row.last_error === SAVE_PENDING || jobs.allRuns().some((r) =>
		r.runId === record.runId && r.jobId === job.id && r.warning === SAVE_PENDING)) {
		record.usage = undefined;
		if (record.checker) record.checker.cost = 0;
	}
	record.pid = row.run.pid;
	record.startedAt = row.run.started_at;
	return { record, reviewed, state };
}

/** Keep the old index until every finding has reached the inbox. */
export async function deliverResult(row: ClaimedRow, job: LoopJob, result: LoopResult, deps: LoopRunDeps) {
	const { record, reviewed, state } = result;
	const { jobs, inbox } = deps.stores;
	const source = `cron:${job.name ?? job.id.slice(0, "cron-".length + 8)}`;
	while (reviewed.length) {
		const finding = reviewed[0];
		const filed = await inbox.append({
			source, text: finding.text, run_id: record.runId, job_id: job.id, cwd: job.cwd,
			kind: finding.kind, verified: finding.verified,
			verified_reason: finding.reason, session_id: job.createdBy?.sessionId,
			transcript: record.sessionFile, transcript_id: record.sessionId, lane: row.lane,
		}, { unlessRepeat: true });
		if (filed) {
			if (!record.findings) record.summary = previewRedacted(finding.text, 400);
			record.findings++;
		} else record.repeats = (record.repeats ?? 0) + 1;
		reviewed.shift();
	}
	if (state === undefined) return;
	const notes = notesWrite(state);
	// Never point at an overflow file until its contents are on disk.
	if (notes.overflow !== undefined) jobs.writeOverflow(job.id, notes.overflow);
	jobs.writeState(job.id, notes.index);
	record.stateUpdated = true;
	if (notes.cut) {
		record.notesCut = notes.cut;
		const file = path.join(jobs.notesDir(job.id), OVERFLOW_FILE);
		const cut = `notes cut ${notes.cut.from}→${notes.cut.to} characters; the whole text is in ${file}`;
		deps.sinks.log(`loop ${job.name ?? job.id}: ${cut}`, "warning", job);
	}
}
