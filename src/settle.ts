import { DEAD_AFTER_ATTEMPTS } from "./backoff.ts";
import type { ClaimedRow } from "./requests.ts";
import type { Disabled, LoopJob, RunRecord } from "./store.ts";
import type { JobHistory } from "./job-status.ts";

export const INTERRUPTIONS_BEFORE_PARKING = 3;

export type RunEnd = (
	| { readonly how: "succeeded" }
	| { readonly how: "failed"; readonly error: string }
	| { readonly how: "stopped" }
	| { readonly how: "handed-back" }
	| { readonly how: "interrupted" }
) & { readonly at: string };

export function runEnd(record: RunRecord): RunEnd {
	const at = record.finishedAt;
	if (record.interrupted) return { how: "interrupted", at };
	if (record.aborted && record.stoppedBy === "person") return { how: "stopped", at };
	if (record.aborted) return { how: "handed-back", at };
	if (record.ok) return { how: "succeeded", at };
	return { how: "failed", error: record.error || "run failed", at };
}

export const INTERRUPTED = "the process running it stopped";

export interface Settlement {
	readonly row:
		| { readonly do: "leave"; readonly exit: "delivered"; readonly successor?: true }
		| { readonly do: "leave"; readonly exit: "stopped" }
		| { readonly do: "owed" }
		| { readonly do: "retry"; readonly why: string };
	readonly disable?: Disabled;
}

export interface SettleCounts {
	readonly streak: number;
	readonly interrupted: number;
}

type JobCell = "success" | "failure" | "stop" | "interruption" | "none";

type Cell =
	| { readonly row: "delivered"; readonly job: JobCell; readonly successor: "never" | "always" | "one-shot-retry" }
	| { readonly row: "stopped" | "owed" | "retry"; readonly job: JobCell };

const SPENT_OK: Cell = { row: "delivered", job: "success", successor: "never" };
const SPENT_FAILED: Cell = { row: "delivered", job: "failure", successor: "one-shot-retry" };
const CELLS: Record<RunEnd["how"], Record<"written" | "unwritten", Cell>> = {
	succeeded: { written: SPENT_OK, unwritten: SPENT_OK },
	failed: { written: SPENT_FAILED, unwritten: SPENT_FAILED },
	stopped: {
		written: { row: "delivered", job: "stop", successor: "never" },
		unwritten: { row: "stopped", job: "stop" },
	},
	"handed-back": {
		written: { row: "delivered", job: "none", successor: "always" },
		unwritten: { row: "owed", job: "none" },
	},
	interrupted: {
		written: { row: "delivered", job: "interruption", successor: "never" },
		unwritten: { row: "retry", job: "interruption" },
	},
};

export function settle(job: Pick<LoopJob, "id" | "schedule" | "enabled"> | undefined, end: RunEnd, written: boolean, counts: SettleCounts): Settlement {
	const cell = CELLS[end.how][written ? "written" : "unwritten"];
	const retryOnce = job?.schedule.kind === "once" && cell.job === "failure" && counts.streak < 2;
	const disable: Disabled | undefined = job && job.enabled && cell.job === "interruption" && counts.interrupted >= INTERRUPTIONS_BEFORE_PARKING
		? { code: "interrupted", why: `parked: its last ${counts.interrupted} runs were interrupted before they finished (the process running them stopped each time; see host.log) — /cron enable ${job.id} to try again`, at: end.at }
		: undefined;
	let row: Settlement["row"];
	if (cell.row === "delivered") {
		const successor = job !== undefined && (cell.successor === "always" || (cell.successor === "one-shot-retry" && retryOnce));
		row = successor ? { do: "leave", exit: "delivered", successor: true } : { do: "leave", exit: "delivered" };
	} else if (cell.row === "retry") {
		row = { do: "retry", why: INTERRUPTED };
	} else {
		row = cell.row === "stopped" ? { do: "leave", exit: "stopped" } : { do: "owed" };
	}
	return disable === undefined ? { row } : { row, disable };
}

export type LoopEnd = RunEnd & { readonly runs: number; readonly streak: number };

export function loopEnd(record: RunRecord, history: JobHistory): LoopEnd {
	return { ...runEnd(record), runs: history.ordinal, streak: history.streak } as LoopEnd;
}

export interface LoopSettlement {
	readonly row:
		| { readonly do: "leave"; readonly exit: "delivered"; readonly successor?: true }
		| { readonly do: "leave"; readonly exit: "stopped" | "parked" }
		| { readonly do: "owed" }
		| { readonly do: "retry"; readonly attempts: number; readonly why: string; readonly wait: false }
		| { readonly do: "dead"; readonly attempts: number; readonly why: string };
	readonly job?: { readonly disabled: Disabled };
	readonly runs?: number;
}

type LoopCell =
	| { readonly row: "spent"; readonly successor: "never" | "first-failure" }
	| { readonly row: "stopped"; readonly job: "keep" | "disable" }
	| { readonly row: "owed" }
	| { readonly row: "attempt" };

const LOOP_CELLS: Record<RunEnd["how"], Record<"repeating" | "one-shot", LoopCell>> = {
	succeeded: { repeating: { row: "spent", successor: "never" }, "one-shot": { row: "spent", successor: "never" } },
	failed: { repeating: { row: "spent", successor: "never" }, "one-shot": { row: "spent", successor: "first-failure" } },
	stopped: { repeating: { row: "stopped", job: "keep" }, "one-shot": { row: "stopped", job: "disable" } },
	"handed-back": { repeating: { row: "owed" }, "one-shot": { row: "owed" } },
	interrupted: { repeating: { row: "attempt" }, "one-shot": { row: "attempt" } },
};

export function settleLoop(row: ClaimedRow, job: Pick<LoopJob, "id" | "name" | "schedule"> | undefined, end: LoopEnd, alone: boolean): LoopSettlement {
	const kind = job?.schedule.kind === "once" ? "one-shot" : "repeating";
	const cell = LOOP_CELLS[end.how][kind];
	if (cell.row === "spent") {
		const successor = !!job && cell.successor === "first-failure" && end.streak === 1;
		return { row: { do: "leave", exit: "delivered", ...(successor ? { successor: true as const } : {}) }, runs: end.runs };
	}
	if (cell.row === "stopped") {
		if (cell.job === "disable" && job) return { row: { do: "leave", exit: "stopped" }, job: { disabled: { code: "person", why: `stopped by a person; /cron run ${job.name ?? job.id} runs it now`, at: end.at } } };
		return { row: { do: "leave", exit: "stopped" } };
	}
	if (cell.row === "owed" || !alone) return { row: { do: "owed" } };
	const attempts = row.attempts + 1;
	if (attempts < DEAD_AFTER_ATTEMPTS) return { row: { do: "retry", attempts, why: INTERRUPTED, wait: false } };
	if (!job) return { row: { do: "dead", attempts, why: INTERRUPTED } };
	return {
		row: { do: "leave", exit: "parked" },
		job: { disabled: { code: "interrupted", at: end.at, why: `parked: its last ${attempts} runs were interrupted before they finished (the process running them stopped each time, with no other loop running; see host.log) — /cron enable ${job.id} to try again` } },
	};
}

export function oneShotDoneV3(job: Pick<LoopJob, "schedule">, status: { running?: unknown; queued?: unknown; runs: number; error?: { streak: number } }): boolean {
	return job.schedule.kind === "once" && !status.running && status.runs >= 1 && ((status.error?.streak ?? 0) >= 2 || !status.queued);
}
