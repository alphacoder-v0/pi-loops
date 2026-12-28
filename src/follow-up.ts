import { decideWake, wakeSetText, type WakeAsk } from "./clock.ts";
import { errorText } from "./error-text.ts";
import { listedJob } from "./job-status.ts";
import type { ClaimedRow, Row } from "./requests.ts";
import type { Stores } from "./stores.ts";
import { draftArguments, type WatchResult } from "./watch-request.ts";

export function wakeRequest(args: string[]): WakeAsk {
	const [when, note, mode] = args;
	if ((args.length !== 2 && (args.length !== 3 || mode !== "quiet")) ||
		args.some((s) => !s.trim() || s.startsWith("--") || /['\n\r]/.test(s))) {
		throw new Error("give one time, a note and optionally quiet as separate single-quoted arguments");
	}
	return { when, note, quiet: mode === "quiet" };
}

type Owner = Pick<Stores, "jobs" | "clock" | "requests">;

function reply(text: string, set = false) {
	return { content: [{ type: "text" as const, text }], isError: !set, details: { set } };
}

/** Count the slot of the current run as fired, as the job list does. */
export function scheduleFollowup(stores: Owner, jobId: string, runId: string, rows: readonly Row[],
	ask: WakeAsk, now: number) {
	const job = stores.jobs.load().find((item) => item.id === jobId);
	if (!job?.stateful) return reply("not set: this loop is no longer in the store.");
	const stored = stores.clock.read().jobs[jobId];
	const fired = listedJob(job, stored, rows, undefined, (row) => row.run.id === runId).status.fired;
	const clock = stored ? { ...stored, fired } : fired === undefined ? undefined : { runs: 0, fired };
	// A wake enters the run log only when it finishes. A joined row still counts as one wake.
	const history = stores.jobs.allRuns();
	const current = rows.find((r) => r.run?.id === runId && r.payload?.woken?.length)?.run;
	const runs = current && !history.some((r) =>
		r.runId === runId && Date.parse(r.startedAt) >= Date.parse(current.started_at))
		? [...history, { jobId, startedAt: current.started_at, cause: "wake" as const }]
		: history;
	const answer = decideWake(ask, { job, clock, runs, now });
	if ("refused" in answer) return reply(answer.refused);
	const next = { at: answer.at, note: answer.note, set_by: runId };
	const replaced = stores.clock.setFollowup(jobId, next, answer.quiet, now);
	return reply(wakeSetText(job, clock, answer, replaced, now), true);
}

/** Only the active maker owns this claim. The command carries no job or run identifier. */
export function followupReceiver(stores: Owner, row: ClaimedRow, jobId: string, signal?: AbortSignal) {
	return (event: WatchResult) => {
		const args = draftArguments(event, "wake");
		if (args === undefined) return;
		try {
			const rows = stores.requests.list(row.lane);
			// A retry reuses the request ID. Only the same attempt may finish its call.
			const run = rows.find((r) => r.id === row.id)?.run;
			const owns = run?.id === row.run.id && run.started_at === row.run.started_at &&
				run.pid === row.run.pid && run.procStart === row.run.procStart;
			if (signal?.aborted || !owns) {
				return reply("not set: this run no longer owns the request.");
			}
			return scheduleFollowup(stores, jobId, row.run.id, rows, wakeRequest(args), Date.now());
		} catch (err) {
			return reply("not set: " + errorText(err));
		}
	};
}
