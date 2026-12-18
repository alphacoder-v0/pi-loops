import { TURN_TYPE } from "./mark.ts";
import { previewRedacted } from "./redact.ts";
import { stamp } from "./schedule.ts";
/**
 * `/goal`: a stop condition the agent is held to.
 *
 * Everything pi-loops otherwise schedules is time- or event-driven. A goal is the one mechanism
 * that asks "am I done yet" — after every settled turn an evaluator (a model call with no tools and
 * only a bounded transcript) judges the user's condition. `{ok:false}` sends the agent back to work
 * with what is missing, up to a continuation budget; `{ok:true}` stops; an evaluator that itself
 * fails pauses rather than looping — an evaluator that cannot answer must not become a machine
 * that keeps paying for turns.
 */

/** Each state change is appended to the session, so `--resume` finds it. */
export const GOAL_ENTRY = "goal_state";
/** How many times the agent may be sent back to work before the goal pauses itself. */
export const MAX_CONTINUATIONS = 8;
/** How much of the transcript the evaluator is shown. */
export const TRANSCRIPT_CHAR_LIMIT = 40_000;

export type GoalStatus = "pursuing" | "waiting" | "paused" | "achieved" | "budget_limited" | "cleared";

export interface GoalState {
	condition: string;
	status: GoalStatus;
	iterations: number;
	lastReason?: string;
	updatedAt: string;
}

/** A cleared or achieved goal no longer holds the session. */
export function goalActive(state: GoalState): boolean {
	return state.status === "pursuing" || state.status === "waiting" || state.status === "paused" || state.status === "budget_limited";
}

/**
 * Whether a queued continuation still has a goal to run for: only a pursued one. A paused goal (Esc,
 * an evaluator that could not answer, the budget) keeps its condition but not the continuation it
 * was about to run; `/goal resume` judges the next turn afresh.
 */
export function goalPursued(state: GoalState | undefined): boolean {
	return state?.status === "pursuing";
}

export interface EvaluatorDecision {
	ok: boolean;
	/** The agent stopped to ask a person: sending it back would only spend the budget. */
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

/** The newest state in a session's entries, or undefined when the goal was cleared or never set. */
export function latestGoal(entries: Array<{ type?: string; customType?: string; data?: unknown }>): GoalState | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const goal = readGoalEntry(entries[i]);
		if (goal) return goal.status === "cleared" ? undefined : goal;
	}
	return undefined;
}

/**
 * The transcript the evaluator sees: `role: text` per message, truncated from the front so the most
 * recent evidence always survives the cap.
 */
export function transcriptFromMessages(messages: Array<{ role?: string; content?: unknown }>, limit = TRANSCRIPT_CHAR_LIMIT): string {
	const lines: string[] = [];
	for (const m of messages) {
		const role = typeof m?.role === "string" ? m.role : "unknown";
		const text = renderContent(m?.content);
		if (text) lines.push(`${role}: ${text}`);
	}
	const joined = lines.join("\n");
	// Characters, not UTF-16 code units: one emoji is two units, so counting units cut an emoji-heavy
	// transcript to about half of the 40 000 docs/goal.md promises and could land between the halves
	// of one character. `tailChars` is the character-correct tail already used a few lines below.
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

/** The evaluator's system and user prompts, joined: pi-loops has one prompt channel. */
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

/** Parsing a decision: bare JSON, or the first `{`…`}` in the reply. An empty reason is an error. */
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

/** What the agent is sent back to work with. */
export function continuationPrompt(condition: string, reason: string): string {
	return `The current /goal is not satisfied yet.\n\nGoal condition:\n${condition}\n\nGoal evaluator says what is missing or blocking completion:\n${reason}\n\nContinue working toward the goal. Do not claim completion until the transcript contains explicit evidence that satisfies the condition. If only a person can unblock it, ask them and stop.`;
}

/** What a terminal says when the goal starts to wait (design 6.5). A question keeps its own mark: no "?." */
export function goalWaitingLine(reason: string): string {
	const said = previewRedacted(reason, 200);
	return `[goal] ${said}${/[.?!…]$/.test(said) ? "" : "."} Answer here and the goal goes on.`;
}

/**
 * What a terminal says when the goal pauses. The way back is appended only when the reason does not
 * already name it: the continuation limit's does (`resume with /goal resume`), and an Esc pause's does —
 * appending it there doubled the instruction in two phrasings. An evaluator failure's does not.
 */
export function goalPauseLine(reason: string): string {
	const said = previewRedacted(reason, 200);
	return `[goal] paused: ${said}${/\/goal resume/.test(said) ? "" : " — /goal resume to continue"}`;
}

export type GoalAction = { kind: "stop" } | { kind: "continue"; prompt: string } | { kind: "pause"; reason: string } | { kind: "wait"; reason: string };

/**
 * What a decision does to the state, and what happens next. A goal that waits on a person sends
 * nobody back to work, so it costs no continuation: the person's next input resumes it (`answeredGoal`).
 */
export function applyDecision(state: GoalState, decision: EvaluatorDecision, now = new Date()): { state: GoalState; action: GoalAction } {
	if (decision.needsPerson) return { state: { ...state, status: "waiting", lastReason: decision.reason, updatedAt: stamp(now.getTime()) }, action: { kind: "wait", reason: `waiting on you: ${decision.reason}` } };
	const next: GoalState = { ...state, iterations: state.iterations + 1, lastReason: decision.reason, updatedAt: stamp(now.getTime()) };
	if (decision.ok) return { state: { ...next, status: "achieved" }, action: { kind: "stop" } };
	if (next.iterations >= MAX_CONTINUATIONS) {
		return { state: { ...next, status: "budget_limited" }, action: { kind: "pause", reason: `goal continuation limit reached (${MAX_CONTINUATIONS}); resume with /goal resume` } };
	}
	return { state: next, action: { kind: "continue", prompt: continuationPrompt(next.condition, decision.reason) } };
}

/**
 * Whether the session has moved off the point the goal was judged at, so a continuation would be
 * delivered as a follow-up on somebody else's turn. The evaluator reads for up to two minutes and
 * the session takes input the whole time: a question typed meanwhile would be answered under the
 * goal's continuation prompt instead of its own.
 *
 * `entries` is the current branch root-first (pi's `sessionManager.getBranch()`), `at` the leaf id
 * captured before the evaluation started. A moved leaf is not enough on its own: run cards, panel
 * snapshots and the goal's own state entries all append there and mean nothing here — only a user
 * message or a pi-loops turn the goal did not send. The goal's own previous continuation is never
 * one of them; the turn that carried it had settled before this evaluation began, so it is already
 * behind `at`.
 */
export function branchMovedSince(entries: Array<{ id: string; type: string; customType?: string; message?: { role?: string } }>, at: string | null): boolean {
	if (at === null) return false; // nothing to compare against (an empty session): behave as before
	const from = entries.findIndex((e) => e.id === at);
	// Rewound, forked or edited: the branch the goal was judged on is not the one we are on.
	if (from < 0) return true;
	return entries.slice(from + 1).some((e) => (e.type === "message" && e.message?.role === "user") || (e.type === "custom_message" && e.customType === TURN_TYPE));
}

/** One generation of a row: its id and when it was queued (src/mark.ts). */
type RowGeneration = { id: string; created_at: string };

/**
 * Whether a continuation is still on its way: a `goal` row queued for the session, or handed to pi
 * and not yet in the conversation. While one is, a settled turn is not judged again: the evaluator
 * charged `iterations` when it asked for that continuation, and the drain delivers it instead. Once
 * the continuation is in the conversation the turn it started is the next one to judge, so a row
 * whose generation `delivered` already holds does not count.
 */
export function continuationPending(queued: ReadonlyArray<RowGeneration & { source: string }>, inFlight: Iterable<RowGeneration>, delivered: (row: RowGeneration) => boolean): boolean {
	if (queued.some((row) => row.source === "goal" && !delivered(row))) return true;
	for (const row of inFlight) if (row.id.startsWith("goal-") && !delivered(row)) return true;
	return false;
}

/**
 * What `agent_settled` does, in order: judge the turn (`evaluate`, which hands over a continuation
 * and says whether it did) unless a continuation is already on its way, in which case the drain
 * delivers that one instead; then drain, unless the evaluator just handed a continuation over, since
 * pi may not report itself busy with it yet and a second turn row would be queued behind it.
 */
export async function settledTurn(queued: ReadonlyArray<RowGeneration & { source: string }>, inFlight: Iterable<RowGeneration>, delivered: (row: RowGeneration) => boolean, evaluate: () => Promise<boolean>, drain: () => Promise<unknown>): Promise<{ pending: boolean; continued: boolean }> {
	const pending = continuationPending(queued, inFlight, delivered);
	const continued = !pending && (await evaluate());
	if (!continued) await drain();
	return { pending, continued };
}

/**
 * Judge the settled turn, and judge again for as long as another turn settled while the evaluator
 * ran (`skippedMeanwhile`, which takes the mark). Such a turn found the evaluator busy and was not
 * judged by anyone, so a continuation held for it ("re-evaluated when this turn settles") waited
 * for the person to type again. Not after a continuation went out, which settles into a judgement
 * of its own, and not while pi is busy, since that turn will settle and be judged itself.
 */
export async function judgeCaughtUp(evaluate: () => Promise<boolean>, skippedMeanwhile: () => boolean, idle: () => boolean): Promise<boolean> {
	let continued = await evaluate();
	while (!continued && skippedMeanwhile() && idle()) continued = await evaluate();
	return continued;
}

/** An evaluator that could not decide never loops the agent: it pauses and says why. */
export function pauseFor(state: GoalState, reason: string, now = new Date()): { state: GoalState; action: GoalAction } {
	return { state: { ...state, status: "paused", lastReason: reason, updatedAt: stamp(now.getTime()) }, action: { kind: "pause", reason } };
}

/**
 * Esc on a turn is a person saying stop. The goal it was pursuing pauses — appended to the session,
 * so a `--resume` finds it paused — until `/goal resume`. Without this the turn was merely not
 * judged, and the next message the person sent brought the evaluator back to send them to work.
 * Only a pursued goal changes; a paused, achieved or budget-limited one has nothing to stop.
 */
export function abortedTurn(state: GoalState, now = new Date()): { state: GoalState; action: GoalAction } | undefined {
	if (state.status !== "pursuing") return undefined;
	return pauseFor(state, "you stopped the turn (Esc); /goal resume to continue", now);
}

/**
 * `/goal resume`: pursuing again, and with the allowance started again when it is spent. Spent is
 * the count, not the status: a budget-limited goal that was paused and then resumed is `paused`
 * by then, and keeping its count sent the next "not satisfied" straight back to the limit, so the
 * person had to resume twice (docs/goal.md: resume after a budget limit starts the allowance again).
 */
export function resumeGoal(state: GoalState, now = new Date()): GoalState {
	const spent = state.status === "budget_limited" || state.iterations >= MAX_CONTINUATIONS;
	return { ...state, status: "pursuing", iterations: spent ? 0 : state.iterations, updatedAt: stamp(now.getTime()) };
}

/**
 * A person's input in this conversation (src/window-claim.ts `personInput`) is the answer a waiting
 * goal waits for: it is pursued again, and the turn that input starts is judged when it settles.
 * Any other status is left alone: a paused or budget-limited goal still needs `/goal resume`.
 */
export function answeredGoal(state: GoalState, now = new Date()): GoalState | undefined {
	return state.status === "waiting" ? resumeGoal(state, now) : undefined;
}

/**
 * What an evaluation writes, given whether the session moved on while it ran (`moved`,
 * `branchMovedSince`). A continuation or a wait belongs to the point the evaluation started from: when
 * the session moved, neither applies, the goal stays pursued at its old count, and the turn now running
 * settles into another evaluation. A wait is held too, since what moved the session can be the
 * person's answer.
 */
export function heldOutcome(pursued: GoalState, outcome: { state: GoalState; action: GoalAction }, moved: boolean): { state: GoalState; held: boolean } {
	const held = moved && (outcome.action.kind === "continue" || outcome.action.kind === "wait");
	return { state: held ? { ...outcome.state, status: "pursuing", iterations: pursued.iterations } : outcome.state, held };
}

/** `/goal pause`, from any status, `waiting` included. */
export function pauseGoal(state: GoalState, now = new Date()): GoalState {
	return { ...state, status: "paused", updatedAt: stamp(now.getTime()) };
}

/** `/goal clear`, from any status, `waiting` included. */
export function clearGoal(state: GoalState, now = new Date()): GoalState {
	return { ...state, status: "cleared", updatedAt: stamp(now.getTime()) };
}

/**
 * Whether an evaluation that just came back may write its verdict over `current`. Not if it was
 * aborted: every abort is a `/goal` command or Esc, and each has already written the goal the person
 * asked for. Checking only "still pursuing, same condition" let a `/goal resume`, or the same
 * `/goal <condition>` typed again, be paused as "goal evaluator cancelled" by the evaluation it had
 * just stopped. Nor if the goal was paused, cleared or replaced while it ran.
 */
export function evaluationApplies(current: GoalState | undefined, pursued: GoalState, aborted: boolean): boolean {
	if (aborted) return false;
	return !!current && current.status === "pursuing" && current.condition === pursued.condition;
}

/**
 * What `/goal <text>` does. Each arm is guarded by arity: anything longer than the bare word is a
 * condition, so `/goal clear all the type errors` sets that goal and does not wipe the live one.
 * `change` is a write of the goal: the window stops an evaluation in flight and forgets a turn it
 * skipped (it was decided about the goal as it was), drops queued continuations when `drop` says so,
 * persists `next` and says `line`.
 */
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
		// Resuming with the allowance spent starts it again (resumeGoal).
		return sub === "pause" ? { do: "change", next: pauseGoal(goal, now), drop: false, line: "goal paused" } : { do: "change", next: resumeGoal(goal, now), drop: false, line: "goal resumed" };
	}
	// The old goal's evaluation is about a condition the person just replaced.
	return { do: "change", next: newGoal(text, now), drop: true, line: `goal set: ${previewRedacted(text, 160)} — send a prompt to begin; evaluated after every turn, up to ${MAX_CONTINUATIONS} continuations` };
}
