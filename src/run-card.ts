import { fitChars, screenText } from "./redact.ts";
import { loopLabel, wokeWords } from "./job-lines.ts";
import { OVERFLOW_FILE } from "./notes.ts";
import { plural } from "./plural.ts";
import { plainLine, previewRedacted } from "./redact.ts";
import type { LoopJob, RunRecord } from "./store.ts";
import { formatLocal } from "./schedule.ts";

export const CARDED_FIRST_RUNS = 1;
export const CARDS_PER_TICK = 5;
export const FRESH_RUNS_READ = 500;
const ERROR_CHARS = 120;

export function runCardFor(r: Pick<RunRecord, "ok" | "ordinal" | "aborted" | "requestedBy" | "forSession">): "card" | "quiet" {
	if (r.aborted) return "quiet";
	if (!r.ok || r.requestedBy) return "card";
	return r.forSession && r.ordinal !== undefined && r.ordinal <= CARDED_FIRST_RUNS ? "card" : "quiet";
}

export function runCardsHere<R extends Pick<RunRecord, "cwd" | "forSession" | "requestedBy">>(fresh: readonly R[], here: { sessionId: string | undefined; inProject: (cwd: string) => boolean }): R[] {
	return fresh.filter((r) => (r.requestedBy ? r.requestedBy.sessionId === here.sessionId : here.inProject(r.cwd) && (!r.forSession || r.forSession === here.sessionId)));
}

export function runCardLines(r: Pick<RunRecord, "ok" | "requestedBy" | "summary" | "warning">): string[] {
	const lines = r.warning ? [`! ${screenText(previewRedacted(r.warning, ERROR_CHARS))}`] : [];
	if (!r.requestedBy || !r.ok || !r.summary) return lines;
	const first = screenText(r.summary.split("\n").find((line) => line.trim()) ?? "").trim();
	return first ? [...lines, fitChars(first, ERROR_CHARS)] : lines;
}

export function runLine(r: RunRecord, name?: string): string {
	const label = loopLabel({ id: r.jobId, name: name ?? r.jobName });
	const secs = Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000)) || 0;
	if (r.aborted) return `${label} stopped · ${secs}s`;
	if (!r.ok) return `${label} FAILED · ${secs}s · ${previewRedacted(r.error ?? "unknown error", ERROR_CHARS)}`;
	const cost = r.usage?.cost ? ` · $${r.usage.cost.toFixed(3)}` : "";
	return `${label} · ${secs}s${cost} · ${plural(r.findings, "finding")}`;
}

export function notesCutWords(r: Pick<RunRecord, "notesCut">): string {
	return r.notesCut ? `, notes cut ${r.notesCut.from}→${r.notesCut.to} (whole text in ${OVERFLOW_FILE})` : "";
}

export function warningWords(r: Pick<RunRecord, "warning">): string {
	return r.warning ? `, ! ${previewRedacted(r.warning, 80)}` : "";
}

export function burstLine(placed: { more: number; failed: number }): string {
	return `+${plural(placed.more, "more run")} finished${placed.failed ? ` (${placed.failed} failed)` : ""} — /cron runs`;
}

export function placeRunCards(fresh: readonly RunRecord[], max = CARDS_PER_TICK): { cards: RunRecord[]; more: number; failed: number } {
	const carded = fresh.filter((r) => runCardFor(r) === "card").sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));
	const rest = carded.slice(max);
	return { cards: carded.slice(0, max), more: rest.length, failed: rest.filter((r) => !r.ok).length };
}

export function runCardDelivery(r: Pick<RunRecord, "ok" | "ordinal" | "aborted" | "requestedBy" | "forSession">, where: { mode: string; mayAppend: boolean }): { save: boolean; notify?: "info" | "warning" } {
	if (runCardFor(r) !== "card") return { save: false };
	if (where.mayAppend && where.mode === "tui") return r.ok ? { save: true } : { save: true, notify: "warning" };
	if (where.mayAppend && where.mode === "rpc") return { save: true };
	return { save: false, notify: r.ok ? "info" : "warning" };
}

export function panelRuns(all: readonly RunRecord[], inProject: (cwd: string) => boolean, limit: number): RunRecord[] {
	return all.filter((r) => r.stateful && inProject(r.cwd)).slice(-(limit + 1));
}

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

export function cronRunsLines(runs: readonly RunRecord[], job?: Pick<LoopJob, "id" | "name">): { title: string; lines: string[] } {
	if (!runs.length) return { title: "Runs: none yet", lines: [] };
	const newestFirst = [...runs].reverse();
	return {
		title: plainLine(`Recent runs${job ? ` of ${job.name ?? job.id}` : ""} (${runs.length}, newest first)`),
		lines: [
			...newestFirst.map((r, i) => {
				const secs = Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000));
				const who = job ? "" : `${r.jobName ?? r.jobId} `;
				const cost = r.usage?.cost ? ` $${r.usage.cost.toFixed(3)}` : "";
				const chk = r.checker ? (r.checker.ok ? `, checker kept ${r.checker.kept}/${r.checker.kept + r.checker.dropped.length + r.checker.unreviewed}` : ", checker FAILED") : "";
				const tail = r.ok ? `${plural(r.findings, "finding")}${chk}${r.stateUpdated ? ", state updated" : ""}${notesCutWords(r)}${wokeWords(r)}` : r.stoppedBy === "person" ? `stopped by you ${r.stoppedFrom === "page" ? "from the page" : "from a terminal"}` : r.aborted ? "stopped" : `FAILED: ${previewRedacted(r.error ?? "?", 80)}`;
				return `${String(i + 1).padStart(2)}. ${formatLocal(Date.parse(r.startedAt))} ${who}${secs}s${cost} · ${tail}${warningWords(r)}${r.sessionFile ? "" : " (no transcript)"}`;
			}),
			job ? `transcript: /cron trace ${job.name ?? job.id} <k>` : "transcript: /cron trace <job> <k>",
		].map(plainLine),
	};
}

export function checkerLines(checker: NonNullable<RunRecord["checker"]>): string[] {
	return [
		`checker ${checker.ok ? "ok" : `FAILED: ${checker.error}`} · kept ${checker.kept} · dropped ${checker.dropped.length} · unreviewed ${checker.unreviewed} · ${Math.round(checker.durationMs / 1000)}s${checker.cost ? ` $${checker.cost.toFixed(3)}` : ""}${checker.model ? ` · ${checker.model}` : ""}`,
		...checker.dropped.map((drop) => `  dropped: ${drop.text} — ${drop.reason}`),
	];
}
