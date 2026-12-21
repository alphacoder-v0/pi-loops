/**
 * What a finished loop run writes into the conversation (docs/loops.md "Run cards"). A loop's first
 * run, when a conversation made the loop, every failed run and every run a person asked for get a
 * compact card; every other run is a line in the panel above the editor only. A run that was stopped is not a failure and gets no
 * card.
 */
import { fitChars, screenText } from "./redact.ts";
import { loopLabel, wokeWords } from "./job-lines.ts";
import { SAVE_PENDING } from "./loop-result.ts";
import { OVERFLOW_FILE } from "./notes.ts";
import { plural } from "./plural.ts";
import { plainLine, previewRedacted } from "./redact.ts";
import type { LoopJob, RunRecord } from "./store.ts";
import { formatLocal } from "./schedule.ts";

/** The runs of a loop that card in the conversation that made it: its answer, that it works and what it reports. */
export const CARDED_FIRST_RUNS = 1;
/** Cards shown for one look at the run log; the rest of a burst is one line. */
export const CARDS_PER_TICK = 5;
/** Run log records a window reads at each look: the cards of a burst are placed from these, not from the last 20. */
export const FRESH_RUNS_READ = 500;
/** A run line's error, and a card's reply line, clipped so each stays one line. */
const ERROR_CHARS = 120;

type CardRun = Pick<RunRecord, "ok" | "ordinal" | "aborted" | "warning" | "requestedBy" | "forSession">;

export function runCardFor(r: CardRun): "card" | "quiet" {
	if (r.aborted) return r.warning === SAVE_PENDING ? "card" : "quiet";
	if (!r.ok || r.requestedBy) return "card";
	// A loop nobody's conversation made (imported, made from a shell) has no conversation to answer.
	return r.forSession && r.ordinal !== undefined && r.ordinal <= CARDED_FIRST_RUNS ? "card" : "quiet";
}

/**
 * The fresh runs whose card belongs to this conversation. A run a person asked for cards where they
 * asked, whichever loop or project it was; any other run cards in the conversation that created its
 * loop, and a loop nobody's conversation made (imported, made from a shell) in any window of its
 * project.
 */
export function runCardsHere<R extends Pick<RunRecord, "cwd" | "forSession" | "requestedBy">>(fresh: readonly R[], here: { sessionId: string | undefined; inProject: (cwd: string) => boolean }): R[] {
	return fresh.filter((r) => {
		const by = r.requestedBy;
		if (!by) return here.inProject(r.cwd) && (!r.forSession || r.forSession === here.sessionId);
		return !!here.sessionId && (by.sessionId === here.sessionId ||
			(Array.isArray(by.also) && by.also.includes(here.sessionId)));
	});
}

/**
 * The lines under a card's title: what the run survived (a pinned model it fell back from), then,
 * for a run someone asked for that finished, the first line of its reply.
 */
export function runCardLines(r: Pick<RunRecord, "ok" | "requestedBy" | "summary" | "warning">): string[] {
	const lines = r.warning ? [`! ${screenText(previewRedacted(r.warning, ERROR_CHARS))}`] : [];
	if (!r.requestedBy || !r.ok || !r.summary) return lines;
	const first = screenText(r.summary.split("\n").find((line) => line.trim()) ?? "").trim();
	return first ? [...lines, fitChars(first, ERROR_CHARS)] : lines;
}

/** One line for a run: the card's title, the panel's row and the burst line say it the same way. `name` is the loop's, when it has one. */
export function runLine(r: RunRecord, name?: string): string {
	const label = loopLabel({ id: r.jobId, name: name ?? r.jobName });
	const secs = Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000)) || 0;
	if (r.aborted && r.warning === SAVE_PENDING) return `${label} delivery pending · ${secs}s`;
	if (r.aborted) return `${label} stopped · ${secs}s`;
	if (!r.ok) return `${label} FAILED · ${secs}s · ${previewRedacted(r.error ?? "unknown error", ERROR_CHARS)}`;
	const cost = r.usage?.cost ? ` · $${r.usage.cost.toFixed(3)}` : "";
	return `${label} · ${secs}s${cost} · ${plural(r.findings, "finding")}`;
}

/** What `/cron runs` adds to a run whose notes were cut at the write (src/notes.ts `notesWrite`), or "". */
export function notesCutWords(r: Pick<RunRecord, "notesCut">): string {
	return r.notesCut ? `, notes cut ${r.notesCut.from}→${r.notesCut.to} (whole text in ${OVERFLOW_FILE})` : "";
}

/** What `/cron runs` adds to a run that fell back from its pinned model, or "": without it the fallback looks like a clean run. */
export function warningWords(r: Pick<RunRecord, "warning">): string {
	return r.warning ? `, ! ${previewRedacted(r.warning, 80)}` : "";
}

/** The one line a burst's carded rest is folded into. */
export function burstLine(placed: { more: number; failed: number; pending?: number }): string {
	if (placed.pending) {
		const extra = placed.failed ? `, ${placed.failed} failed` : "";
		return `+${plural(placed.more, "more run")} (${placed.pending} pending delivery${extra}) — /cron runs`;
	}
	return `+${plural(placed.more, "more run")} finished${placed.failed ? ` (${placed.failed} failed)` : ""} — /cron runs`;
}

/** The carded runs of `fresh`, oldest first, at most `max`; `more` counts the carded rest and `failed` the failures among them. */
export function placeRunCards(fresh: readonly RunRecord[], max = CARDS_PER_TICK) {
	const carded = fresh.filter((r) => runCardFor(r) === "card").sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));
	const rest = carded.slice(max);
	const pending = rest.filter((r) => r.aborted && r.warning === SAVE_PENDING).length;
	const failed = rest.filter((r) => !r.ok && !r.aborted).length;
	return { cards: carded.slice(0, max), more: rest.length, failed, ...(pending ? { pending } : {}) };
}

/**
 * Where a finished run's card goes. A window that holds its conversation saves the card in it, a
 * terminal and the page's pi alike (pi writes the entry, and the page draws it as it lands and when
 * it reads the conversation again); a terminal also says a failure, for when the card has scrolled
 * by. The page draws a notice as a line of the conversation, so there a notice would be the card
 * twice. A window that does not hold the conversation, or has nowhere to save it, only says it.
 */
export function runCardDelivery(r: CardRun, where: { mode: string; mayAppend: boolean }):
	{ save: boolean; notify?: "info" | "warning" } {
	if (runCardFor(r) !== "card") return { save: false };
	if (where.mayAppend && where.mode === "tui") return r.ok ? { save: true } : { save: true, notify: "warning" };
	if (where.mayAppend && where.mode === "rpc") return { save: true };
	return { save: false, notify: r.ok ? "info" : "warning" };
}

/** The runs the panel above the editor lists: the project's latest loop runs, and one more so it can say there are others. A plain job's turn and a `/goal` evaluator's are not loop runs. */
export function panelRuns(all: readonly RunRecord[], inProject: (cwd: string) => boolean, limit: number): RunRecord[] {
	return all.filter((r) => r.stateful && inProject(r.cwd)).slice(-(limit + 1));
}

/**
 * The loop runs a window has not carded yet: those that finished after `after`, the stamp of the
 * last look, and the stamp to look after next time (the latest of theirs, else `after`). Times are
 * compared as instants: a record written in another offset (UTC, or either side of a
 * daylight-saving change) sorts wrongly as text, and was carded again on every restart. A record
 * whose time does not parse is skipped.
 */
export function freshRuns<R extends Pick<RunRecord, "stateful" | "finishedAt">>(records: readonly R[], after: string): { fresh: R[]; cursor: string } {
	let cursor = after;
	let latest = Date.parse(after);
	const fresh = records.filter((r) => {
		const at = Date.parse(r.finishedAt);
		if (!r.stateful || !Number.isFinite(at) || !(at > Date.parse(after))) return false;
		if (!(at <= latest)) {
			latest = at;
			cursor = r.finishedAt;
		}
		return true;
	});
	return { fresh, cursor };
}

/** How a run ended, for its row in the recent-runs list: its findings and what the run did, its stop, or its failure. */
function tailOf(r: RunRecord, chk: string): string {
	if (r.ok) return `${plural(r.findings, "finding")}${chk}${r.stateUpdated ? ", state updated" : ""}${notesCutWords(r)}${wokeWords(r)}`;
	if (r.stoppedBy === "person") return `stopped by you ${r.stoppedFrom === "page" ? "from the page" : "from a terminal"}`;
	if (r.aborted) return r.warning === SAVE_PENDING ? "delivery pending" : "stopped";
	return `FAILED: ${previewRedacted(r.error ?? "?", 80)}`;
}

/** One run's row in the recent-runs list: when, who, how long, what it cost, and how it ended. */
function recentRunLine(r: RunRecord, i: number, job?: Pick<LoopJob, "id" | "name">): string {
	const secs = Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000));
	const who = job ? "" : `${r.jobName ?? r.jobId} `;
	const cost = r.usage?.cost ? ` $${r.usage.cost.toFixed(3)}` : "";
	const chk = r.checker ? (r.checker.ok ? `, checker kept ${r.checker.kept}/${r.checker.kept + r.checker.dropped.length + r.checker.unreviewed}` : ", checker FAILED") : "";
	return `${String(i + 1).padStart(2)}. ${formatLocal(Date.parse(r.startedAt))} ${who}${secs}s${cost} · ${tailOf(r, chk)}${warningWords(r)}${r.sessionFile ? "" : " (no transcript)"}`;
}


/**
 * What `/cron runs` shows for `runs` (oldest first), of `job` or of every job: a title, then one
 * line for each run, newest first, and where its transcript is. Each line through `plainLine` as
 * its last step, as every `/cron` line is (src/job-lines.ts `jobLines`).
 */
export function cronRunsLines(runs: readonly RunRecord[], job?: Pick<LoopJob, "id" | "name">): { title: string; lines: string[] } {
	if (!runs.length) return { title: "Runs: none yet", lines: [] };
	const newestFirst = [...runs].reverse();
	return {
		title: plainLine(`Recent runs${job ? ` of ${job.name ?? job.id}` : ""} (${runs.length}, newest first)`),
		lines: [
			...newestFirst.map((r, i) => recentRunLine(r, i, job)),
			job ? `transcript: /cron trace ${job.name ?? job.id} <k>` : "transcript: /cron trace <job> <k>",
		].map(plainLine),
	};
}

/** What `/cron trace … checker` says of a run's checker before its transcript: how it ended, what it kept and dropped, and why each was dropped. */
export function checkerLines(checker: NonNullable<RunRecord["checker"]>): string[] {
	return [
		`checker ${checker.ok ? "ok" : `FAILED: ${checker.error}`} · kept ${checker.kept} · dropped ${checker.dropped.length} · unreviewed ${checker.unreviewed} · ${Math.round(checker.durationMs / 1000)}s${checker.cost ? ` $${checker.cost.toFixed(3)}` : ""}${checker.model ? ` · ${checker.model}` : ""}`,
		...checker.dropped.map((drop) => `  dropped: ${drop.text} — ${drop.reason}`),
	];
}
