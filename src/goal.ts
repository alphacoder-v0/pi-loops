import { TURN_TYPE } from "./mark.ts";
import { previewRedacted } from "./redact.ts";
import { stamp } from "./schedule.ts";

export const GOAL_ENTRY = "goal_state";
export const MAX_CONTINUATIONS = 8;
export const TRANSCRIPT_CHAR_LIMIT = 40_000;

export type GoalStatus = "pursuing" | "waiting" | "paused" | "achieved" | "budget_limited" | "cleared";

export interface GoalState {
	condition: string;
	status: GoalStatus;
	iterations: number;
	lastReason?: string;
	updatedAt: string;
}

export function goalActive(state: GoalState): boolean {
	return state.status === "pursuing" || state.status === "waiting" || state.status === "paused" || state.status === "budget_limited";
}

export function goalPursued(state: GoalState | undefined): boolean {
	return state?.status === "pursuing";
}

export interface EvaluatorDecision {
	ok: boolean;
	needsPerson?: boolean;
	reason: string;
}

export function newGoal(condition: string, now = new Date()): GoalState {
	return { condition, status: "pursuing", iterations: 0, updatedAt: stamp(now.getTime()) };
}

export function readGoalEntry(entry: { customType?: unknown; data?: unknown } | null | undefined): GoalState | undefined {
	if (entry?.customType !== GOAL_ENTRY) return undefined;
	const data = entry.data as GoalState | undefined;
	if (!data || typeof data.condition !== "string" || typeof data.status !== "string") return undefined;
	return { ...data, iterations: Number.isInteger(data.iterations) && data.iterations >= 0 ? data.iterations : 0 };
}

export function latestGoal(entries: Array<{ type?: string; customType?: string; data?: unknown }>): GoalState | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const goal = readGoalEntry(entries[i]);
		if (goal) return goal.status === "cleared" ? undefined : goal;
	}
	return undefined;
}

export function transcriptFromMessages(messages: Array<{ role?: string; content?: unknown }>, limit = TRANSCRIPT_CHAR_LIMIT): string {
	const lines: string[] = [];
	for (const m of messages) {
		const role = typeof m?.role === "string" ? m.role : "unknown";
		const text = renderContent(m?.content);
		if (text) lines.push(`${role}: ${text}`);
	}
	const joined = lines.join("\n");
	const tail = tailChars(joined, limit);
	return tail === joined ? joined : `…\n${tail}`;
}

function renderContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const b = block as any;
		if (typeof b?.text === "string") parts.push(b.text);
		else if (b?.type === "toolCall") parts.push(`<tool_call ${b.name ?? "?"}>`);
		else if (b?.type === "thinking") parts.push("<thinking>");
	}
	return parts.join(" ").trim();
}

export function evaluatorPrompt(condition: string, transcript: string): string {
	return [
		"You are evaluating a stop-condition hook in pi-loops.",
		"Read the conversation transcript carefully, then judge whether the user-provided condition is satisfied.",
		"You cannot call tools. Only use explicit evidence in the transcript.",
		"Your response must be a JSON object with one of these shapes:",
		'{"ok": true, "reason": "<quote evidence from the transcript that satisfies the condition>"}',
		'{"ok": false, "reason": "<quote what is missing or what blocks the condition>"}',
		'{"ok": false, "needs_person": true, "reason": "<quote the question or approval the agent is waiting on>"}',
		"Use needs_person only when the agent asked a person for something it cannot get or decide alone.",
		"Always include a reason field, quoting specific text from the transcript whenever possible.",
		'If the transcript does not contain clear evidence that the condition is satisfied, return {"ok": false, "reason": "insufficient evidence in transcript"}.',
		"",
		`Goal condition:\n${condition}`,
		"",
		`Conversation transcript:\n${transcript}`,
	].join("\n");
}

export function parseDecision(text: string): EvaluatorDecision {
	const trimmed = text.trim();
	const candidates = [trimmed];
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
	for (const candidate of candidates) {
		let parsed: any;
		try {
			parsed = JSON.parse(candidate);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed.ok !== "boolean" || typeof parsed.reason !== "string") continue;
		if (!parsed.reason.trim()) throw new Error("goal evaluator returned an empty reason");
		return parsed.ok === false && parsed.needs_person === true ? { ok: false, needsPerson: true, reason: parsed.reason } : { ok: parsed.ok, reason: parsed.reason };
	}
	throw new Error(`goal evaluator returned invalid JSON: ${tailChars(trimmed, 300)}`);
}

function tailChars(text: string, maxChars: number): string {
	const chars = Array.from(text);
	return chars.length <= maxChars ? text : chars.slice(chars.length - maxChars).join("");
}

export function continuationPrompt(condition: string, reason: string): string {
	return `The current /goal is not satisfied yet.\n\nGoal condition:\n${condition}\n\nGoal evaluator says what is missing or blocking completion:\n${reason}\n\nContinue working toward the goal. Do not claim completion until the transcript contains explicit evidence that satisfies the condition. If only a person can unblock it, ask them and stop.`;
}

export function goalWaitingLine(reason: string): string {
	const said = previewRedacted(reason, 200);
	return `[goal] ${said}${/[.?!…]$/.test(said) ? "" : "."} Answer here and the goal goes on.`;
}

export type GoalAction = { kind: "stop" } | { kind: "continue"; prompt: string } | { kind: "pause"; reason: string } | { kind: "wait"; reason: string };

export function applyDecision(state: GoalState, decision: EvaluatorDecision, now = new Date()): { state: GoalState; action: GoalAction } {
	if (decision.needsPerson) return { state: { ...state, status: "waiting", lastReason: decision.reason, updatedAt: stamp(now.getTime()) }, action: { kind: "wait", reason: `waiting on you: ${decision.reason}` } };
	const next: GoalState = { ...state, iterations: state.iterations + 1, lastReason: decision.reason, updatedAt: stamp(now.getTime()) };
	if (decision.ok) return { state: { ...next, status: "achieved" }, action: { kind: "stop" } };
	if (next.iterations >= MAX_CONTINUATIONS) {
		return { state: { ...next, status: "budget_limited" }, action: { kind: "pause", reason: `goal continuation limit reached (${MAX_CONTINUATIONS}); resume with /goal resume` } };
	}
	return { state: next, action: { kind: "continue", prompt: continuationPrompt(next.condition, decision.reason) } };
}

export function branchMovedSince(entries: Array<{ id: string; type: string; customType?: string; message?: { role?: string } }>, at: string | null): boolean {
	if (at === null) return false;
	const from = entries.findIndex((e) => e.id === at);
	if (from < 0) return true;
	return entries.slice(from + 1).some((e) => (e.type === "message" && e.message?.role === "user") || (e.type === "custom_message" && e.customType === TURN_TYPE));
}

type RowGeneration = { id: string; created_at: string };

export function continuationPending(queued: ReadonlyArray<RowGeneration & { source: string }>, inFlight: Iterable<RowGeneration>, delivered: (row: RowGeneration) => boolean): boolean {
	if (queued.some((row) => row.source === "goal" && !delivered(row))) return true;
	for (const row of inFlight) if (row.id.startsWith("goal-") && !delivered(row)) return true;
	return false;
}

export async function settledTurn(queued: ReadonlyArray<RowGeneration & { source: string }>, inFlight: Iterable<RowGeneration>, delivered: (row: RowGeneration) => boolean, evaluate: () => Promise<boolean>, drain: () => Promise<unknown>): Promise<{ pending: boolean; continued: boolean }> {
	const pending = continuationPending(queued, inFlight, delivered);
	const continued = !pending && (await evaluate());
	if (!continued) await drain();
	return { pending, continued };
}

export async function judgeCaughtUp(evaluate: () => Promise<boolean>, skippedMeanwhile: () => boolean, idle: () => boolean): Promise<boolean> {
	let continued = await evaluate();
	while (!continued && skippedMeanwhile() && idle()) continued = await evaluate();
	return continued;
}

export function pauseFor(state: GoalState, reason: string, now = new Date()): { state: GoalState; action: GoalAction } {
	return { state: { ...state, status: "paused", lastReason: reason, updatedAt: stamp(now.getTime()) }, action: { kind: "pause", reason } };
}

export function abortedTurn(state: GoalState, now = new Date()): { state: GoalState; action: GoalAction } | undefined {
	if (state.status !== "pursuing") return undefined;
	return pauseFor(state, "you stopped the turn (Esc); /goal resume to continue", now);
}

export function resumeGoal(state: GoalState, now = new Date()): GoalState {
	const spent = state.status === "budget_limited" || state.iterations >= MAX_CONTINUATIONS;
	return { ...state, status: "pursuing", iterations: spent ? 0 : state.iterations, updatedAt: stamp(now.getTime()) };
}

export function answeredGoal(state: GoalState, now = new Date()): GoalState | undefined {
	return state.status === "waiting" ? resumeGoal(state, now) : undefined;
}

export function heldOutcome(pursued: GoalState, outcome: { state: GoalState; action: GoalAction }, moved: boolean): { state: GoalState; held: boolean } {
	const held = moved && (outcome.action.kind === "continue" || outcome.action.kind === "wait");
	return { state: held ? { ...outcome.state, status: "pursuing", iterations: pursued.iterations } : outcome.state, held };
}

export function pauseGoal(state: GoalState, now = new Date()): GoalState {
	return { ...state, status: "paused", updatedAt: stamp(now.getTime()) };
}

export function clearGoal(state: GoalState, now = new Date()): GoalState {
	return { ...state, status: "cleared", updatedAt: stamp(now.getTime()) };
}

export function evaluationApplies(current: GoalState | undefined, pursued: GoalState, aborted: boolean): boolean {
	if (aborted) return false;
	return !!current && current.status === "pursuing" && current.condition === pursued.condition;
}

export type GoalCommand =
	| { readonly do: "help" }
	| { readonly do: "show" }
	| { readonly do: "refuse"; readonly line: string }
	| { readonly do: "change"; readonly next: GoalState; readonly drop: boolean; readonly line: string };

export function goalCommand(goal: GoalState | undefined, args: string, now = new Date()): GoalCommand {
	const text = args.trim();
	const sub = /^(pause|resume|clear|help|start)$/.test(text) ? text : "";
	if (sub === "help") return { do: "help" };
	if (!text) return { do: "show" };
	if (sub === "start") return { do: "refuse", line: "usage: /goal start <prompt> — set a goal with /goal <condition>, then send the prompt to begin" };
	if (sub === "pause" || sub === "resume" || sub === "clear") {
		if (!goal) return { do: "refuse", line: "no active goal; set one with /goal <condition>" };
		if (sub === "clear") return { do: "change", next: clearGoal(goal, now), drop: true, line: "goal cleared" };
		if (sub === "resume" && goal.status === "achieved") return { do: "refuse", line: "this goal was achieved; set a new one with /goal <condition>" };
		return sub === "pause" ? { do: "change", next: pauseGoal(goal, now), drop: false, line: "goal paused" } : { do: "change", next: resumeGoal(goal, now), drop: false, line: "goal resumed" };
	}
	return { do: "change", next: newGoal(text, now), drop: true, line: `goal set: ${previewRedacted(text, 160)} — send a prompt to begin; evaluated after every turn, up to ${MAX_CONTINUATIONS} continuations` };
}
