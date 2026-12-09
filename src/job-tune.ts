import { applyJobEdit, type JobEditContext, type NextRun } from "./job-edit.ts";
import type { LoopSignal } from "./job-signal.ts";
import type { ListedJob } from "./job-status.ts";
import { computeNext, formatSchedule, stamp, type Schedule } from "./schedule.ts";
import type { JobClock } from "./clock.ts";
import { DISABLED_BY_PERSON, type LoopJob } from "./store.ts";
import type { AuditRecord } from "./triggers.ts";

export const QUIET_SUGGEST_AFTER = 12;
export const PAUSE_FINDINGS = 5;
export const PAUSE_DISMISSED = 5;
const HOUR_MS = 3_600_000;

export type TuneKind = "slower" | "pause";

export interface Suggestion {
	kind: TuneKind;
	key: string;
	label: "Run hourly instead" | "Pause";
}

export interface RowSignal {
	findings30d: number;
	claimed30d: number;
	dismissed30d: number;
	quietStreak: number;
}

export function rowSignal(s: LoopSignal): RowSignal {
	return { findings30d: s.findings, claimed30d: s.claimed, dismissed30d: s.dismissed, quietStreak: s.quiet };
}

function periodMs(schedule: Schedule, createdAt: number, now: number): number | undefined {
	if (schedule.kind === "every") return schedule.ms;
	if (schedule.kind !== "cron") return undefined;
	const first = computeNext({ schedule, createdAt }, now);
	const second = first === undefined ? undefined : computeNext({ schedule, createdAt }, first);
	return first === undefined || second === undefined ? undefined : second - first;
}

function hourly(schedule: Schedule): Schedule {
	return schedule.kind === "every" ? { kind: "every", ms: HOUR_MS } : { kind: "cron", expr: "0 * * * *" };
}

export function suggestTune(job: ListedJob, s: LoopSignal, now: number): Suggestion | undefined {
	if (!job.enabled || !job.stateful || job.schedule.kind === "once" || job.status.run) return undefined;
	const at = `${job.id}:${formatSchedule(job.schedule)}`;
	let suggestion: Suggestion | undefined;
	if (s.findings >= PAUSE_FINDINGS && s.claimed === 0 && s.dismissed >= PAUSE_DISMISSED) suggestion = { kind: "pause", key: `pause:${at}`, label: "Pause" };
	else if (s.quiet >= QUIET_SUGGEST_AFTER) {
		const period = periodMs(job.schedule, Date.parse(job.createdAt), now);
		if (period !== undefined && period < HOUR_MS) suggestion = { kind: "slower", key: `slower:${at}`, label: "Run hourly instead" };
	}
	return suggestion && job.tuneKept === suggestion.key ? undefined : suggestion;
}

export interface AppliedTune {
	patch: Partial<LoopJob>;
	slot?: string;
	op: "set" | "disable";
	changed: string[];
	nextRun: NextRun;
}

export function applyTune(job: LoopJob, clock: JobClock | undefined, suggestion: Suggestion, ctx: JobEditContext): AppliedTune {
	if (suggestion.kind === "pause") return { patch: { enabled: false, disabled: { code: "person", why: DISABLED_BY_PERSON, at: stamp(ctx.now) }, tuneKept: undefined }, op: "disable", changed: ["paused from the page"], nextRun: { kind: "disabled" } };
	const edit = applyJobEdit(job, clock, { schedule: hourly(job.schedule) }, ctx);
	return { patch: { ...edit.patch, tuneKept: undefined }, ...(edit.slot === undefined ? {} : { slot: edit.slot }), op: "set", changed: edit.changed, nextRun: edit.nextRun };
}

export function scheduleAudit(before: LoopJob, after: LoopJob, by: { sourceLabel: "page" | "slash"; suggestion?: string }): Omit<AuditRecord, "ts" | "traceId"> | undefined {
	const was = formatSchedule(before.schedule);
	const now = formatSchedule(after.schedule);
	const state = was !== now ? "set" : before.enabled && !after.enabled ? "disable" : !before.enabled && after.enabled ? "enable" : undefined;
	if (!state) return undefined;
	return {
		cwd: before.cwd,
		type: "cron_control_plane",
		state,
		sourceLabel: by.sourceLabel,
		eventLabel: before.id,
		summary: `${before.name ?? before.id}: ${state === "set" ? `${was} → ${now}` : state === "enable" ? "resumed" : "paused"}`,
		details: { before_schedule: was, after_schedule: now, before_enabled: before.enabled, after_enabled: after.enabled, ...(by.suggestion ? { suggestion: by.suggestion } : {}) },
	};
}
