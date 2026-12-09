import * as path from "node:path";
import { computeDue, computeNext, formatLocal, formatSchedule, stamp, type DueInput, type Schedule } from "./schedule.ts";
import { previewRedacted } from "./redact.ts";
import type { JobClock } from "./clock.ts";
import { gateCommandWhy, gateShown } from "./gate.ts";
import type { LoopJob } from "./store.ts";

export function movedCwd(sessionCwd: string, raw: string, isDirectory: (p: string) => boolean): string {
	const resolved = path.resolve(sessionCwd, raw);
	if (!isDirectory(resolved)) throw new Error(`--cwd ${resolved} is not a directory`);
	return resolved;
}

export interface JobEdit {
	cwd?: string;
	model?: string | null;
	thinking?: string | null;
	timeoutMs?: number | null;
	name?: string | null;
	tools?: string[] | null;
	prompt?: string;
	schedule?: Schedule;
	wake?: null;
	gate?: string | null;
}

export type NextRun = { kind: "disabled" } | { kind: "due" } | { kind: "at"; at: number } | { kind: "none" };

export interface AppliedJobEdit {
	patch: Partial<LoopJob>;
	slot?: string;
	changed: string[];
	clearWake?: true;
	nextRun: NextRun;
}

export interface JobEditContext {
	now: number;
	maxPromptBytes: number;
	checkName: (name: string, others: LoopJob[]) => void;
	others: LoopJob[];
}

export function applyJobEdit(job: LoopJob, clock: JobClock | undefined, edit: JobEdit, ctx: JobEditContext): AppliedJobEdit {
	if (edit.prompt !== undefined) {
		if (!edit.prompt.trim()) throw new Error("cron action cannot be empty");
		if (Buffer.byteLength(edit.prompt, "utf8") > ctx.maxPromptBytes) throw new Error(`cron action exceeds ${ctx.maxPromptBytes} bytes`);
	}
	if (edit.name) ctx.checkName(edit.name, ctx.others);
	if (edit.schedule?.kind === "once") throw new Error("a job cannot be changed to a one-shot schedule; /cron run <id> runs it now instead");
	if (edit.wake === null && !job.stateful) throw new Error("--wake is for a loop: only a loop sets a wake for itself");
	if (edit.gate !== undefined && !job.stateful) throw new Error("--gate is for a loop: a plain job's turn is not gated");
	const gateWhy = typeof edit.gate === "string" ? gateCommandWhy(edit.gate) : undefined;
	if (gateWhy) throw new Error(gateWhy);

	const patch: Partial<LoopJob> = {};
	let slot: string | undefined;
	const changed: string[] = [];
	if (edit.cwd !== undefined && edit.cwd !== job.cwd) {
		patch.cwd = edit.cwd;
		changed.push(`cwd changed from ${job.cwd} to ${edit.cwd}`);
	}
	if (edit.model !== undefined) patch.model = edit.model ?? undefined;
	if (edit.thinking !== undefined) patch.thinking = edit.thinking ?? undefined;
	if (edit.timeoutMs !== undefined) patch.timeoutMs = edit.timeoutMs ?? undefined;
	if (edit.name !== undefined) patch.name = edit.name ?? undefined;
	if (edit.tools !== undefined) {
		patch.tools = edit.tools ?? undefined;
		changed.push(`tools changed from ${job.tools ? job.tools.join(",") : "(none)"} to ${edit.tools ? edit.tools.join(",") : "(none)"}`);
	}
	if (edit.prompt !== undefined) {
		patch.prompt = edit.prompt;
		if (edit.prompt !== job.prompt) changed.push(`prompt changed from ${JSON.stringify(job.prompt)} to ${JSON.stringify(edit.prompt)}`);
	}
	if (edit.gate !== undefined) {
		patch.gate = edit.gate === null ? undefined : { kind: "command", command: edit.gate };
		if (edit.gate !== (job.gate?.command ?? null)) changed.push(`gate changed from ${job.gate ? `"${gateShown(job.gate.command)}"` : "(none)"} to ${edit.gate === null ? "(none)" : `"${gateShown(edit.gate)}"`}`);
	}

	const schedule = edit.schedule ?? job.schedule;
	const createdAt = Date.parse(job.createdAt);
	const fired = clock?.fired ? Date.parse(clock.fired) : undefined;
	if (edit.schedule !== undefined) {
		if (computeNext({ schedule, createdAt, fired }, ctx.now) === undefined) {
			throw new Error(`${formatSchedule(edit.schedule)} has no next run; the job is unchanged`);
		}
		patch.schedule = edit.schedule;
		slot = stamp(ctx.now);
		changed.push(`schedule changed from ${formatSchedule(job.schedule)} to ${formatSchedule(edit.schedule)}`);
	}

	const merged = { ...job, ...patch };
	const cursor = slot === undefined ? clock : { ...(clock ?? { runs: 0 }), slot };
	if (edit.wake === null) {
		const wake = clock?.followup;
		if (wake || clock?.quietUntil !== undefined) changed.push(`wake removed${wake ? ` (it was ${wake.at}: ${JSON.stringify(wake.note)})` : ""}${clock?.quietUntil !== undefined ? ` (quiet until ${clock.quietUntil})` : ""}`);
	}
	return { patch, ...(slot === undefined ? {} : { slot }), changed, ...(edit.wake === null ? { clearWake: true as const } : {}), nextRun: nextRunOf(merged, cursor, ctx.now) };
}

export function nextRunOf(job: LoopJob, clock: JobClock | undefined, now: number): NextRun {
	if (!job.enabled) return { kind: "disabled" };
	const input: DueInput = {
		schedule: job.schedule,
		createdAt: Date.parse(job.createdAt),
		due: clock?.slot ? Date.parse(clock.slot) : undefined,
		fired: clock?.fired ? Date.parse(clock.fired) : undefined,
	};
	if (computeDue(input, now) !== undefined) return { kind: "due" };
	const at = computeNext(input, now);
	return at === undefined ? { kind: "none" } : { kind: "at", at };
}

export function editLines(job: LoopJob, nextRun: NextRun, said: { woke?: boolean; gate: boolean; cwd?: string }): { title: string; lines: string[] } {
	const next =
		nextRun.kind === "disabled"
			? `— (disabled; /cron enable ${job.name ?? job.id})`
			: nextRun.kind === "due"
				? "due now (the next tick will fire it)"
				: nextRun.kind === "at"
					? formatLocal(nextRun.at)
					: "—";
	return {
		title: `updated cron job ${job.id}${job.name ? ` "${job.name}"` : ""}`,
		lines: [
			`  action: ${previewRedacted(job.prompt, 120)}`,
			`  schedule: ${formatSchedule(job.schedule)}`,
			`  next run: ${next}`,
			`  model: ${job.model ?? "(the running session's current model)"}`,
			`  thinking: ${job.thinking ?? "(the running session's current level)"}`,
			`  timeout: ${job.timeoutMs ? `${Math.round(job.timeoutMs / 1000)}s` : "none"}`,
			`  tools: ${job.tools?.length ? job.tools.join(", ") : job.stateful ? "(this chat's built-in tools)" : "(none: its turns run uncapped, as your own do)"}`,
			...(said.cwd !== undefined ? [`  directory: ${job.cwd}${said.cwd}`] : []),
			...(said.cwd !== undefined && job.disabled?.code === "cwd-missing" ? [`  still disabled: /cron enable ${job.name ?? job.id} turns it on`] : []),
			...(said.woke === undefined ? [] : [`  wake: ${said.woke ? "removed what the loop set; it runs on its schedule" : "(the loop had set none)"}`]),
			...(!said.gate ? [] : [`  gate: ${job.gate ? `\`${gateShown(job.gate.command)}\` runs first; no model call while it prints what the last run saw` : "(none: every due slot runs)"}`]),
		],
	};
}
