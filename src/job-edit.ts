/**
 * What `/cron set` decides, as a function instead of a closure.
 *
 * The command handler lives inside the extension's default export, where nothing can import it, so
 * everything it decided was covered by reading rather than by tests — and what it decides is not
 * obvious: which stamp to anchor when a schedule changes, whether the job is now due at once,
 * whether an expression that parses will ever match. This module holds those decisions; the
 * handler is left with reading arguments, writing the store and printing.
 *
 * It returns a *patch*, not a whole job, on purpose. `JobStore.update` re-reads the job under a
 * lock, so a tick that started a run between the read and the write has already set `running` —
 * assigning a whole job built from a stale copy would erase it.
 */
import * as path from "node:path";
import { comparisonSpec } from "./file-spec.ts";
import { computeDue, computeNext, formatLocal, formatSchedule, stamp, type DueInput, type Schedule } from "./schedule.ts";
import { previewRedacted } from "./redact.ts";
import type { JobClock } from "./clock.ts";
import { gateCommandWhy, gateShown } from "./gate.ts";
import type { LoopJob } from "./store.ts";

/**
 * Where `/cron set --cwd` and `/triggers set --cwd` move a job or rule: `raw` resolved against the
 * session's project (an absolute path stays), refused when it is not a directory.
 */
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
	/** The tools the job's turns run with; null clears the list (a plain job's turns then run uncapped, as its 0.22 turns did). */
	tools?: string[] | null;
	prompt?: string;
	schedule?: Schedule;
	/** `--wake -`: remove what the loop set for itself (its follow-up and its quiet). */
	wake?: null;
	/** `--gate '<command>'` sets the loop's gate; `--gate -` (null) removes it. */
	gate?: string | null;
}

/** When the job runs next, for the confirmation. `due` means the next tick will fire it. */
export type NextRun = { kind: "disabled" } | { kind: "due" } | { kind: "at"; at: number } | { kind: "none" };

export interface AppliedJobEdit {
	/** Exactly the fields to write. Anything absent must keep whatever the store has. */
	patch: Partial<LoopJob>;
	/** The slot the clock restarts from (`Clock.reset`), when the schedule changed. */
	slot?: string;
	/** One line per field a person would not otherwise be able to recover, for the log. */
	changed: string[];
	/** The loop's wake goes from `clock.json` (`ClockStore.clearWake`): a write beside the patch, since jobs.json does not hold it. */
	clearWake?: true;
	nextRun: NextRun;
}

export interface JobEditContext {
	now: number;
	maxPromptBytes: number;
	/** Called with the requested name and the other jobs; throws if it is not usable as a reference. */
	checkName: (name: string, others: LoopJob[]) => void;
	/** Every other job, for the name check. The job being edited must not be in here. */
	others: LoopJob[];
}

/**
 * Apply `edit` to `job`. Throws — leaving the caller nothing to write — when the result would be a
 * job that cannot run or cannot be referred to.
 */
function validateJobEdit(job: LoopJob, edit: JobEdit, ctx: JobEditContext): void {
	if (edit.prompt !== undefined) {
		if (!edit.prompt.trim()) throw new Error("cron action cannot be empty");
		if (Buffer.byteLength(edit.prompt, "utf8") > ctx.maxPromptBytes) throw new Error(`cron action exceeds ${ctx.maxPromptBytes} bytes`);
	}
	if (edit.name) ctx.checkName(edit.name, ctx.others);
	// A one-shot is spent by running, and the scheduler deletes it afterwards — which would take the
	// loop's notes with it. That is the opposite of why editing in place exists.
	if (edit.schedule?.kind === "once") throw new Error("a job cannot be changed to a one-shot schedule; /cron run <id> runs it now instead");
	if (edit.wake === null && !job.stateful) throw new Error("--wake is for a loop: only a loop sets a wake for itself");
	if (edit.gate !== undefined && !job.stateful) throw new Error("--gate is for a loop: a plain job's turn is not gated");
	const gateWhy = typeof edit.gate === "string" ? gateCommandWhy(edit.gate) : undefined;
	if (gateWhy) throw new Error(gateWhy);
}

function patchCwd(job: LoopJob, edit: JobEdit, patch: Partial<LoopJob>, changed: string[]): void {
	if (edit.cwd === undefined || edit.cwd === job.cwd) return;
	patch.cwd = edit.cwd;
	changed.push(`cwd changed from ${job.cwd} to ${edit.cwd}`);
}

function patchScalarFields(edit: JobEdit, patch: Partial<LoopJob>): void {
	if (edit.model !== undefined) patch.model = edit.model ?? undefined;
	if (edit.thinking !== undefined) patch.thinking = edit.thinking ?? undefined;
	if (edit.timeoutMs !== undefined) patch.timeoutMs = edit.timeoutMs ?? undefined;
	if (edit.name !== undefined) patch.name = edit.name ?? undefined;
}

function patchTools(job: LoopJob, edit: JobEdit, patch: Partial<LoopJob>, changed: string[]): void {
	if (edit.tools === undefined) return;
	patch.tools = edit.tools ?? undefined;
	// The old list is what the job's turns were capped to, and the edit is what uncapped them.
	changed.push(`tools changed from ${job.tools ? job.tools.join(",") : "(none)"} to ${edit.tools ? edit.tools.join(",") : "(none)"}`);
}

function patchPrompt(job: LoopJob, edit: JobEdit, patch: Partial<LoopJob>, changed: string[]): void {
	if (edit.prompt === undefined) return;
	patch.prompt = edit.prompt;
	// The old wording is otherwise unrecoverable, and it is what ties "this loop started
	// behaving differently" to the edit that caused it. Only when it actually changed.
	if (edit.prompt !== job.prompt) changed.push(`prompt changed from ${JSON.stringify(job.prompt)} to ${JSON.stringify(edit.prompt)}`);
}

function patchGate(job: LoopJob, edit: JobEdit, patch: Partial<LoopJob>, changed: string[]): void {
	if (edit.gate === undefined) return;
	patch.gate = edit.gate === null ? undefined : { kind: "command", command: edit.gate };
	// The old command is what held the loop; a person reading why it ran (or did not) needs it.
	// Through gateShown, as every surface shows a gate: an old one written by hand may not show as itself.
	if (edit.gate !== (job.gate?.command ?? null)) changed.push(`gate changed from ${job.gate ? `"${gateShown(job.gate.command)}"` : "(none)"} to ${edit.gate === null ? "(none)" : `"${gateShown(edit.gate)}"`}`);
}

function jobFieldPatch(job: LoopJob, edit: JobEdit): { patch: Partial<LoopJob>; changed: string[] } {
	const patch: Partial<LoopJob> = {};
	const changed: string[] = [];
	patchCwd(job, edit, patch, changed);
	patchScalarFields(edit, patch);
	patchTools(job, edit, patch, changed);
	patchPrompt(job, edit, patch, changed);
	patchGate(job, edit, patch, changed);
	return { patch, changed };
}

function scheduleEdit(job: LoopJob, clock: JobClock | undefined, edit: JobEdit, ctx: JobEditContext, patch: Partial<LoopJob>, changed: string[]): string | undefined {
	if (edit.schedule === undefined) return undefined;
	const schedule = edit.schedule;
	const createdAt = Date.parse(job.createdAt);
	const fired = clock?.fired ? Date.parse(clock.fired) : undefined;
	// An expression can parse and still never match ("0 0 30 2 *"): the job would go quiet with
	// nothing to see. Refuse it, so the caller writes nothing.
	if (computeNext({ schedule, createdAt, fired }, ctx.now) === undefined) {
		throw new Error(`${formatSchedule(schedule)} has no next run; the job is unchanged`);
	}
	patch.schedule = schedule;
	// A cron job owes every slot its expression matched since its last slot, so moving a daily job
	// to "*/5 * * * *" at noon would owe a run at once — for a slot that only existed
	// retroactively. Restart the clock at the edit; the first run under the new expression is its
	// next one. An `every <dur>` job is measured from its last fire, which is real bookkeeping and
	// is left alone: "every 30m" means at most 30 minutes apart, so one that last ran an hour ago
	// is genuinely overdue and should fire on the next tick.
	const slot = stamp(ctx.now);
	changed.push(`schedule changed from ${formatSchedule(job.schedule)} to ${formatSchedule(edit.schedule)}`);
	return slot;
}

function wakeEditLines(clock: JobClock | undefined, edit: JobEdit, changed: string[]): void {
	if (edit.wake !== null) return;
	const wake = clock?.followup;
	if (wake || clock?.quietUntil !== undefined) changed.push(`wake removed${wake ? ` (it was ${wake.at}: ${JSON.stringify(wake.note)})` : ""}${clock?.quietUntil !== undefined ? ` (quiet until ${clock.quietUntil})` : ""}`);
}

export function applyJobEdit(job: LoopJob, clock: JobClock | undefined, edit: JobEdit, ctx: JobEditContext): AppliedJobEdit {
	validateJobEdit(job, edit, ctx);
	const { patch, changed } = jobFieldPatch(job, edit);
	const slot = scheduleEdit(job, clock, edit, ctx, patch, changed);
	const merged = { ...job, ...patch };
	if (edit.gate !== undefined || edit.prompt !== undefined) comparisonSpec(merged);
	const cursor = slot === undefined ? clock : { ...(clock ?? { runs: 0 }), slot };
	wakeEditLines(clock, edit, changed);
	return { patch, ...(slot === undefined ? {} : { slot }), changed, ...(edit.wake === null ? { clearWake: true as const } : {}), nextRun: nextRunOf(merged, cursor, ctx.now) };
}

/** Read the job back exactly as the scheduler will, so the confirmation cannot promise a fiction. */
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

/** The next-run line of an edit: when the job fires again, or why it does not. */
function nextRunLine(job: LoopJob, nextRun: NextRun): string {
	if (nextRun.kind === "disabled") return `— (disabled; /cron enable ${job.name ?? job.id})`;
	if (nextRun.kind === "due") return "due now (the next tick will fire it)";
	if (nextRun.kind === "at") return formatLocal(nextRun.at);
	return "—";
}

/** The lines an edit says only when the edit touched what they are about: the directory, the wake, the gate. */
function editTouchedLines(job: LoopJob, said: { woke?: boolean; gate: boolean; cwd?: string }): string[] {
	return [
		...(said.cwd !== undefined ? [`  directory: ${job.cwd}${said.cwd}`] : []),
		...(said.cwd !== undefined && job.disabled?.code === "cwd-missing" ? [`  still disabled: /cron enable ${job.name ?? job.id} turns it on`] : []),
		...(said.woke === undefined ? [] : [`  wake: ${said.woke ? "removed what the loop set; it runs on its schedule" : "(the loop had set none)"}`]),
		...(!said.gate ? [] : [`  gate: ${job.gate ? `\`${gateShown(job.gate.command)}\` runs first; no model call while it prints what the last run saw` : "(none: every due slot runs)"}`]),
	];
}

/**
 * What `/cron set` says after an edit of `job`: its id and name, then what it does now. The next run
 * is part of it, because a typo in a cron expression is invisible until it fails to fire. `woke` is
 * what clearing the loop's wake found (undefined when the edit did not clear it); `gate` is whether
 * the edit named the gate; `cwd` is said when the edit moved the job, as the words the
 * new directory's trust adds (`trustClause`), "" when none.
 */
export function editLines(job: LoopJob, nextRun: NextRun, said: { woke?: boolean; gate: boolean; cwd?: string }): { title: string; lines: string[] } {
	return {
		title: `updated cron job ${job.id}${job.name ? ` "${job.name}"` : ""}`,
		lines: [
			`  action: ${previewRedacted(job.prompt, 120)}`,
			`  schedule: ${formatSchedule(job.schedule)}`,
			`  next run: ${nextRunLine(job, nextRun)}`,
			`  model: ${job.model ?? "(the running session's current model)"}`,
			`  thinking: ${job.thinking ?? "(the running session's current level)"}`,
			`  timeout: ${job.timeoutMs ? `${Math.round(job.timeoutMs / 1000)}s` : "none"}`,
			`  tools: ${job.tools?.length ? job.tools.join(", ") : job.stateful ? "(this chat's built-in tools)" : "(none: its turns run uncapped, as your own do)"}`,
			...editTouchedLines(job, said),
		],
	};
}
