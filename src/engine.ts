/**
 * The one engine that delivers a session's requests (src/requests.ts). `decideDrain` is pure: the
 * rows, what the conversation already holds, the jobs and the executor's view in, the actions out.
 * `drain` applies them through an executor: the window that holds the conversation
 * (src/window-executor.ts), or the background process for a closed one (src/host-runtime.ts). A
 * local row (what the person typed, a goal's continuation) is run by the window that produced it,
 * lease or not, for as long as that window is on the conversation.
 *
 * Delivery is at least once; the proof already in the conversation (the row's lane and id, which the
 * window that handed it over writes into the entry pi writes for it: `landed`, src/mark.ts) is what
 * makes a second delivery a no-op, and a row leaves the file only once that proof is in the file. A row that fails
 * waits out a backoff and blocks nothing behind it; at three failures it is a dead letter: an inbox
 * finding first, then an audit line, then the removal, so a crash in between loses no row.
 */
import { hashId, hex32, newId } from "./id.ts";
import * as fs from "node:fs";
import { isAnswerRow } from "./ask.ts";
import { findingId } from "./protocol.ts";
import type { Inbox } from "./inbox.ts";
import { type ConversationId, type Lane, type LaneId, parseLane } from "./lane.ts";
import { firstChars, redact } from "./redact.ts";
import { type LeaseHolder, type LeaseStore, type ProcessProbe, type SessionLease, holderAlive, systemProbe, windowRuns } from "./lease.ts";
import { withinProject } from "./paths.ts";
import { type ImageContent, type RequestMode, type RequestStore, type Row, imageRef, type UnclaimedRow, type ClaimedRow } from "./requests.ts";
import type { LockOptions } from "./lock.ts";
import { markOn, marksRow } from "./mark.ts";
/** Why pi no longer has a row it was handed and did not write (the window's `settleSlots`). */
export type Gone = "stopped" | "dropped" | "lost";
import { backoffFor, DEAD_AFTER_ATTEMPTS } from "./backoff.ts";
export { DEAD_AFTER_ATTEMPTS } from "./backoff.ts";
import { stamp } from "./schedule.ts";
import { INTERRUPTED, type RunEnd, type SettleCounts, type Settlement, runEnd, settle } from "./settle.ts";
import { type JobStore, type LoopJob, type RunRecord } from "./store.ts";
import { type TriggerStore, checkDecidedFinding } from "./triggers.ts";
import { errorText } from "./error-text.ts";

/** How much of a dead row's text the finding carries. */
export const DEAD_LETTER_CHARS = 400;

/**
 * The mode a source gets (design §6.2): the producer writes it, the executor recomputes it. Attended
 * rows run as the person's own turns; unattended ones under the row's declared tools and the guard;
 * `none` asks for no model call of its own (a chat busy with a turn is still woken to see it, as a
 * follow-up is: docs/design.md decision 9).
 */
export function modeOf(lane: Lane["kind"], kind: Row["kind"], source: Row["source"], wake?: Row["wake"]): RequestMode {
	if (kind !== "input") return "none";
	// A loop's lane and a check's lane are run by pi-loops in the background, whatever asked for the run.
	if (lane !== "conversation") return "unattended";
	if (source.startsWith("rule:")) return "none";
	if (source.startsWith("push:")) return wake === "turn" ? "unattended" : "none";
	if (source.startsWith("cron:")) return "unattended";
	// The row of a yes runs a turn in the background; the row that tells of a no asks for no model call.
	if (source === "answer") return wake === "turn" ? "unattended" : "none";
	return "attended";
}

/** A rule's result as the row its creating conversation gets: an `append` with no model call, its trace id the proof of delivery. */
export function ruleResultRow(sessionId: string, content: string, trigger: { traceId: string; sourceLabel: string; cwd?: string }, createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	const source = `rule:${trigger.sourceLabel}` as const;
	return { v: 3, id: trigger.traceId, lane: sessionId, kind: "input", source, mode: modeOf("conversation", "input", source, "append"), wake: "append", payload: { text: content, cwd: trigger.cwd ?? "" }, created_at: stamp(now), created_by: createdBy, attempts: 0 };
}

/**
 * The run id of a plain job's slot: `run-` plus 32 hex of a hash of `jobId|slot`, where the slot is
 * the due time the schedule owes, or the moment `/cron run` asked. Derived, not minted, so every
 * producer of one slot (a window's clock, the same clock after a crash between the row and the
 * stamps) writes the same id, and `appendIfAbsent` makes the second a no-op.
 */
export function plainRunId(jobId: string, slot: string): string {
	return hashId("run", `${jobId}|${slot}`);
}

/** The collapse key a plain job's rows share: while one is queued, a later slot is spent without a new row. */
export const plainCollapseKey = (jobId: string): `cron:${string}` => `cron:${jobId}`;

/** A row that runs loop `job` now, outside its schedule (`/cron run`, a replayed event): in its own lane, a turn of input. */
export function loopRunRow(job: Pick<LoopJob, "id" | "prompt" | "cwd" | "tools" | "builtinTools">, lane: LaneId, id: string, createdBy: Row["created_by"], now: number): UnclaimedRow {
	const source = `cron-run:${job.id}` as const;
	const base = plainJobRow({ ...job, sessionId: lane }, id, source, "", createdBy, now);
	return { ...base, lane, mode: modeOf("loop", "input", source, "turn") };
}

/**
 * A plain job's prompt as the row its conversation runs as a turn: the job's tools ride along, so
 * the turn is capped as the job declared. The turn runs on the conversation's model.
 * `source` is `cron:` for the clock and `cron-run:` for `/cron run` typed in the conversation.
 */
export function plainJobRow(job: Pick<LoopJob, "id" | "sessionId" | "prompt" | "cwd" | "tools" | "builtinTools">, id: string, source: `cron:${string}` | `cron-run:${string}`, note: string, createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	return {
		v: 3,
		id,
		lane: job.sessionId ?? "",
		kind: "input",
		source,
		mode: modeOf("conversation", "input", source, "turn"),
		wake: "turn",
		payload: { text: `[Trigger ${id}] ${job.prompt}${note}`, cwd: job.cwd, tools: job.tools, builtin_tools: job.builtinTools },
		collapse_key: plainCollapseKey(job.id),
		created_at: stamp(now),
		created_by: createdBy,
		attempts: 0,
	};
}

/** What every builder below takes from the session the row is addressed to. */
export interface RowAddress {
	sessionId: string;
	cwd: string;
	createdBy: Row["created_by"];
}

/**
 * The sources whose text must start with `[Trigger <id>] `, the proof of delivery an older version
 * reads by that prefix: the clock's prompt, `/cron run`, a rule's result, a push. A claim, a recipe
 * hand-off, `/new-trigger` and a goal's continuation carry it too since 0.24.3 (`prefixed`), as
 * words for the person and the model: this version knows no message by its prefix, since a window
 * hands every such row as a custom message that names it (src/window-executor.ts). Only the
 * person's own message goes in their words alone.
 */
export function carriesPrefix(source: Row["source"]): boolean {
	return source.startsWith("cron:") || source.startsWith("cron-run:") || source.startsWith("rule:") || source.startsWith("push:");
}

/** The words pi-loops wrote for a turn, after the row's `[Trigger <id>] `. */
function prefixed(id: string, prompt: string): string {
	return `[Trigger ${id}] ${prompt}`;
}

/** A turn row of one of a window's sources; `text` carries the prefix when `carriesPrefix(source)`. */
function turnRow(id: string, source: Row["source"], text: string, to: RowAddress, collapseKey: string | undefined, now: number): UnclaimedRow {
	return {
		v: 3,
		id,
		lane: to.sessionId,
		kind: "input",
		source,
		mode: modeOf("conversation", "input", source, "turn"),
		wake: "turn",
		payload: { text, cwd: to.cwd },
		...(collapseKey === undefined ? {} : { collapse_key: collapseKey }),
		created_at: stamp(now),
		created_by: to.createdBy,
		attempts: 0,
	};
}

/**
 * An MCP push a server delivers as `inject_and_run`: one turn in the window that has the server.
 * `prompt` already starts with `[Trigger <traceId>] ` (src/check-run.ts), so the trace id is
 * the row id and no second prefix is added. Pushes of one event kind collapse on the trigger's own
 * idempotency key, without the `mcp:<server>:` the key repeats from the source.
 */
export function pushRunRow(prompt: string, trigger: { traceId: string; idempotencyKey: string; source: { kind: "mcp"; serverName: string } | { kind: "local"; subkind: string } }, to: RowAddress, now = Date.now()): UnclaimedRow {
	const server = trigger.source.kind === "mcp" ? trigger.source.serverName : trigger.source.subkind;
	const ownPrefix = `mcp:${server}:`;
	const key = trigger.idempotencyKey.startsWith(ownPrefix) ? trigger.idempotencyKey.slice(ownPrefix.length) : trigger.idempotencyKey;
	return turnRow(trigger.traceId, `push:${server}`, prompt, to, `push:${server}:${key}`, now);
}

/**
 * The id of a goal's continuation: `goal-` plus 32 hex of a hash of the goal's condition, the
 * iteration the continuation is and the stamp of the decision that asked for it. Derived, so the
 * same continuation written twice is one row; the stamp keeps a goal set again with the same
 * condition from taking its predecessor's continuation, and its mark, for its own.
 */
export function goalRunId(goal: { condition: string; iterations: number; updatedAt: string }): string {
	return hashId("goal", `${goal.condition}|${goal.iterations}|${goal.updatedAt}`);
}

/** A `/goal` continuation as the row its session runs as a turn: attended, the person's own goal (design O3), in the evaluator's words. */
export function goalRow(prompt: string, goal: { condition: string; iterations: number; updatedAt: string }, to: RowAddress, now = Date.now()): UnclaimedRow {
	const id = goalRunId(goal);
	return turnRow(id, "goal", prefixed(id, prompt), to, "goal", now);
}

/** What a recipe hands to the chat: the tracker description `/recipe add` needs, or a merge conflict `/recipe update` left. */
export type RecipeHandOff = "tracker" | "merge";

/**
 * A recipe's hand-off to the chat: one queued at a time per recipe and per kind, so a merge conflict
 * is not swallowed by the tracker description still waiting, which says nothing about it.
 */
export function recipeRow(prompt: string, recipe: string, kind: RecipeHandOff, to: RowAddress, now = Date.now()): UnclaimedRow {
	const id = newId("recipe");
	return turnRow(id, `recipe:${recipe}`, prefixed(id, prompt), to, `recipe:${recipe}:${kind}`, now);
}

/** `/new-trigger <request>`: the turn that turns the request into a rule. Every one is its own. */
export function newTriggerRow(prompt: string, to: RowAddress, now = Date.now()): UnclaimedRow {
	const id = newId("nt");
	return turnRow(id, "new-trigger", prefixed(id, prompt), to, undefined, now);
}

/**
 * What the person typed into the browser page (design §5): a turn in their own words, with no
 * `[Trigger]` prefix, so the text itself is the proof of delivery (`landed`). The id is the page's
 * UUID for that send, so a retried send is one message. `created_by` is the page's web.mjs: the row
 * is sent only while that process lives (`decideDrain`), and offered by the next page otherwise.
 * The row names its images by digest; the bytes go beside the queue (`RequestStore.append`).
 */
export function personRow(id: string, text: string, images: ImageContent[] | undefined, to: RowAddress, now = Date.now()): UnclaimedRow {
	return {
		v: 3,
		id,
		lane: to.sessionId,
		kind: "input",
		source: "person",
		mode: modeOf("conversation", "input", "person", "turn"),
		wake: "turn",
		payload: { text, ...(images?.length ? { images: images.map(imageRef) } : {}), cwd: to.cwd },
		created_at: stamp(now),
		created_by: to.createdBy,
		attempts: 0,
	};
}

/**
 * What a produced row said that decides its cap, as a hex digest: a change to any of it in the file
 * is not the producer's. The text, the images (type and the digest of the bytes: a swapped image is
 * another message, and `RequestStore.images` refuses bytes that do not match the digest), the
 * declared tools. The page sends it with `/pi-loops ring <id> <fingerprint>` over pi's rpc stdin, a
 * channel no model tool can write to, so the window believes the row's attended mode only when the
 * row in the file still has this fingerprint (`ringProduced`).
 */
export function requestFingerprint(row: Row): string {
	const images = row.payload?.images?.map((image) => [image.mimeType, image.sha256]) ?? null;
	return hex32(JSON.stringify([row.kind, row.source, row.wake ?? null, row.payload?.text ?? "", images, row.payload?.tools ?? null, row.payload?.builtin_tools ?? null]));
}

/**
 * `/pi-loops ring <id> <fingerprint>`: the queued row with that id is recorded as produced by this
 * window (`produced`) only when the row now in the file has exactly that fingerprint. Returns whether
 * it was; a ring for a row that is gone, or that says something else now, records nothing.
 */
export function ringProduced(rows: readonly Row[], id: string, fingerprint: string, produced: (row: Row) => void): boolean {
	const row = rows.find((r) => r.id === id);
	if (!row || requestFingerprint(row) !== fingerprint) return false;
	produced(row);
	return true;
}

/**
 * `pi-loops abort` (`cli`), `/triggers abort` (`window`) or the page's Stop this run (`person`): stop
 * the turn `target` names, in whichever process holds the conversation. A row, so it outlives a
 * socket that does not answer; no payload, the target is the whole request. `{id}` names a row's
 * turn; `{current, started_before}` names the turn running when the stop was asked for, so a late one
 * never stops the next turn.
 */
export function stopRow(sessionId: string, target: NonNullable<Row["target"]>, source: Row["source"], createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	return { v: 3, id: newId("stop"), lane: sessionId, kind: "stop", source, mode: modeOf("conversation", "stop", source), target, created_at: stamp(now), created_by: createdBy, attempts: 0 };
}

/** Take a queued row out before it runs. One pi already holds is not cancelled: a stop aborts it as it starts. */
export function cancelRow(sessionId: string, target: { id: string }, source: Row["source"], createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	return { v: 3, id: newId("cancel"), lane: sessionId, kind: "cancel", source, mode: modeOf("conversation", "cancel", source), target, created_at: stamp(now), created_by: createdBy, attempts: 0 };
}

export type HeldTurnMatch = { kind: "turn"; sessionId: string; runId: string } | { kind: "ambiguous"; matches: string[] };

/**
 * The held turn `ref` names, a run id or a prefix of one: the conversation the background process
 * holds for it and the run's full id, read from the leases. A dead process's lease names no turn,
 * nor does one held for a write (`busy` is a promotion's, not a `run-` id). A prefix of more than
 * one turn names none: the matches, for the person to pick from.
 */
export function heldTurnFor(leases: readonly SessionLease[], ref: string, probe?: ProcessProbe): HeldTurnMatch | undefined {
	const turns = leases.flatMap((lease) => {
		const holder = lease.holder;
		const runId = holder?.busy?.runId;
		if (!holder || runId === undefined || !runId.startsWith("run-") || holder.kind !== "host" || !holderAlive(holder, probe)) return [];
		return [{ sessionId: lease.sessionId, runId }];
	});
	const exact = turns.find((t) => t.runId === ref);
	if (exact) return { kind: "turn", ...exact };
	const matches = turns.filter((t) => t.runId.startsWith(ref));
	if (matches.length === 1) return { kind: "turn", ...matches[0] };
	if (matches.length > 1) return { kind: "ambiguous", matches: matches.map((t) => t.runId).sort() };
	return undefined;
}

/** The sources a person types into the window itself: a recipe command, `/new-trigger`. */
function typedInWindow(source: Row["source"]): boolean {
	return source.startsWith("recipe:") || source === "new-trigger";
}

/**
 * The sources a person types themselves, in the window the row is for or in the browser page: among
 * the turn rows, these take the lane first, as the person's own message would. `/cron run` is typed
 * too, in the job's own words with the prefix the clock's prompt has.
 */
export function typedByPerson(source: Row["source"]): boolean {
	return source === "person" || source.startsWith("cron-run:") || typedInWindow(source);
}

/**
 * A row that runs in the process that produced it, whatever that process holds: what the person
 * typed into the window (`typedInWindow`) and a goal's continuation. Their turn belongs in the window
 * the person is looking at, and the goal's state is that window's; another executor runs one only
 * once its producer is gone. The background process never does: the one attended row it runs is a
 * plain job's `/cron run` row of a closed conversation, as that job's turn (src/background-executor.ts
 * `viewOf`). A `person` row is not local: its producer is the page's web.mjs, which runs nothing;
 * the holder runs it (design §5, O2).
 */
export function isLocal(row: Row): boolean {
	return row.kind === "input" && (typedInWindow(row.source) || row.source === "goal");
}

/** The process a row was written by, as `created_by` names it: the pid, and its start time when the writer had one. */
export interface Producer {
	pid: number;
	procStart?: string;
}

/** Whether `by` is the process `self`, started when `self` was: a reused pid is not the producer. */
export function sameProducer(by: Producer, self: Producer): boolean {
	return by.pid === self.pid && (by.procStart === undefined || self.procStart === undefined || by.procStart === self.procStart);
}

/**
 * The continuations `/goal clear` and a new `/goal` drop, since they belong to the condition being
 * replaced: every queued `goal` row of this instance, and every one whose producer is gone (a window
 * that quit mid-goal), which would otherwise be the new goal's first turn and, through the shared
 * collapse key, swallow its own continuations. A live other window's rows are its goal's, not ours.
 */
export function dropContinuations(store: RequestStore, sessionId: string, self: Producer, alive: (row: Row) => boolean): string[] {
	const stale = store.list(sessionId).filter((row) => row.kind === "input" && row.source === "goal" && (sameProducer(row.created_by, self) || !alive(row)));
	if (stale.length) store.remove(sessionId, stale.map((row) => row.id));
	return stale.map((row) => row.id);
}

/**
 * A window leaving a conversation (`/new`, `/resume`, quitting) with local rows of its own still
 * queued marks them left, so the holder runs them: the pid stays alive, bound elsewhere, and the
 * pid check alone would have them wait on it for as long as pi runs. A row whose proof is already in
 * this window's conversation ran here and is removed instead: a holder reads its own copy of the
 * conversation, which need not show what this window wrote, and would run it a second time.
 * Returns the ids marked.
 */
export function releaseLocalRows(store: RequestStore, sessionId: string, self: Producer, deliveredHere: (row: Row) => boolean, now = Date.now()): string[] {
	const mine = store.list(sessionId).filter((row) => isLocal(row) && row.created_by.left === undefined && sameProducer(row.created_by, self));
	const ran = mine.filter((row) => deliveredHere(row));
	if (ran.length) store.remove(sessionId, ran.map((row) => row.id));
	const left = mine.filter((row) => !deliveredHere(row));
	for (const row of left) store.update(sessionId, row.id, { created_by: { ...row.created_by, left: stamp(now) } });
	return left.map((row) => row.id);
}

/**
 * Queue `row` unless a row with its id, or with its collapse key, is already queued: collapse, never
 * replay (docs/design.md decision 6). A queued row whose proof `delivered` already finds in the
 * conversation is done, not queued: the goal's next continuation is written while the last one is
 * still in the file, waiting for the drain that removes it. Returns whether it was written.
 */
export function enqueue(store: RequestStore, row: UnclaimedRow, delivered: (row: Row) => boolean = () => false, lock?: LockOptions): boolean {
	return store.appendIfAbsent(row, { collapse: true, done: (queued) => delivered(queued) }, lock);
}

/** Where a producer's hand-over went, for the trigger audit: not written at all, in the chat already, or waiting in the file. */
export function handOverTarget(written: boolean, result: Pick<DrainResult, "delivered"> | undefined, id: string): "collapsed" | "chat" | "queued" {
	if (!written) return "collapsed";
	return result?.delivered.includes(id) ? "chat" : "queued";
}

export const queuedTriggeredTurn = (runId: string): string => `queued triggered turn (trace ${runId.slice(0, 8)}) after the current one`;

/**
 * What the window says when a turn row is queued while pi is busy: one line naming the row and its
 * source, so a prompt waiting in the file is as visible as one pi used to queue under the editor. A
 * push keeps the line it had; a goal continuation says nothing more than its own notice did. `name`
 * is the loop's label (`loopLabel`), when the caller has the job (the row names the job by id).
 */
export function waitingLine(source: Row["source"], id: string, name?: string): string | undefined {
	if (source.startsWith("push:")) return queuedTriggeredTurn(id);
	const job = jobOf(source);
	if (job !== undefined) return `queued: cron ${name ?? job} runs after the current turn`;
	if (source.startsWith("recipe:")) return `queued: recipe ${source.slice("recipe:".length)} runs after the current turn`;
	if (source === "new-trigger") return "queued: /new-trigger runs after the current turn";
	return undefined;
}

/** What a window's hand-over needs: its store, whether a row's proof is in its conversation, its executor's `produced`, and its drain. */
export interface HandOverDeps {
	store: RequestStore;
	delivered(row: Row): boolean;
	produced(row: Row): void;
	drain(): Promise<DrainResult | undefined>;
}

export interface HandOverOutcome {
	/** False: a row with its id or its collapse key was already queued. */
	written: boolean;
	result: DrainResult | undefined;
	/** The line to show when the row was written and waits. */
	line?: string;
}

/**
 * A prompt one of a window's sources has for the chat: queued as a row (collapsed when one with its
 * key is already there), then delivered now when pi is idle; otherwise it waits in the file for the
 * tick, the bell or `agent_settled`, and `line` says so once.
 */
export async function handOver(deps: HandOverDeps, row: UnclaimedRow): Promise<HandOverOutcome> {
	const written = enqueue(deps.store, row, deps.delivered);
	deps.produced(row);
	const result = await deps.drain();
	const waits = written && result !== undefined && !result.delivered.includes(row.id);
	return { written, result, line: waits ? waitingLine(row.source, row.id) : undefined };
}

/**
 * One drain for when a wait ends on its own (`DrainResult.retryAt`): a timer per session, replaced
 * and never stacked, so a terminal that holds a page's row drains it the moment the ring wait is
 * over instead of at the next tick. `delayMs` at or below zero drains on the next turn of the loop.
 */
export function armRetry(timers: Map<string, ReturnType<typeof setTimeout>>, sessionId: string, delayMs: number, fn: () => void): void {
	const old = timers.get(sessionId);
	if (old !== undefined) clearTimeout(old);
	const timer = setTimeout(() => {
		timers.delete(sessionId);
		fn();
	}, Math.max(0, delayMs));
	timer.unref?.();
	timers.set(sessionId, timer);
}

/**
 * One `run` at a time, and at most one more after it: a burst of calls while one runs is one rerun,
 * which reads what the running one read too early to see. The window's request watcher fires once
 * per rewrite of the file, and every removal is a rewrite, so thirty rows used to be ninety drains,
 * each a read of the file; nothing is lost by running fewer, since each drain reads the file afresh.
 * `run` must not reject: it reports its own errors, as the drains do.
 */
export function coalesced(run: () => Promise<unknown>): () => void {
	let running = false;
	let again = false;
	const go = (): void => {
		if (running) {
			again = true;
			return;
		}
		running = true;
		run()
			.then(() => {
				running = false;
				if (again) {
					again = false;
					go();
				}
			})
			.catch(() => undefined); // `run` reports its own errors; nothing is left to reject here
	};
	return go;
}

/** A file as a quiet mark reads it: its size and mtime, or undefined for one that is not there. */
export type FileMark = { size: number; mtimeMs: number } | undefined;

/**
 * What a closed conversation's queue was last found to need nothing for: the files the decision read
 * (the conversation, jobs.json) as they were, the rows as they were, and until when the decision
 * holds on its own (the earliest backoff that ends; Infinity when none does). While `stillQuiet`,
 * the conversation is not read again: a row the background process cannot run (an attended row)
 * used to cost a full parse of the conversation on every tick, for as long as it waited there. A
 * queue that holds a claim is never quiet: whether its run is still going is asked at every tick,
 * so a claim whose process died is closed and does not stay.
 */
export interface QuietMark {
	key: string;
	until: number;
}

export function quietMark(files: readonly FileMark[], rows: readonly Row[], now: number): QuietMark {
	const ends = rows.map((row) => (row.not_before === undefined ? NaN : Date.parse(row.not_before))).filter((at) => Number.isFinite(at) && at > now);
	return { key: JSON.stringify([files, rows]), until: ends.length ? Math.min(...ends) : Infinity };
}

export function stillQuiet(mark: QuietMark | undefined, files: readonly FileMark[], rows: readonly Row[], now: number): boolean {
	return !rows.some((row) => row.run) && mark !== undefined && now < mark.until && mark.key === JSON.stringify([files, rows]);
}

export type PromotionTarget = { to: "row"; sessionId: string } | { to: "inbox"; sessionId?: string };

/** What `promotionTarget` asks about the conversations a rule's result could go to; `promotionView` reads it off the leases. */
export interface PromotionView {
	/** A live window that delivers (src/lease.ts holderDelivers) holds it: the result lands in front of the person. */
	open(sessionId: string): boolean;
	/** pi-loops knows its file and the file is there: a row for it is appended by the background process. */
	known(sessionId: string): boolean;
	/** The conversations live windows hold in the rule's project, each with its holder's pid. */
	openInProject(): Array<{ sessionId: string; pid: number }>;
}

/**
 * Where a rule's result goes, decided the same way by a window and by the background process
 * (owner decision, 2026-11-02): the conversation that created the rule while a live window holds it;
 * else the conversation a live window holds in the rule's project, lowest pid first so every process
 * computes the same answer (0.22.8's cwd owner); else the creating conversation, closed, which the
 * background process appends to; else the inbox, marked for the creating conversation when there is
 * one. A rule with no creating conversation (imported, or made by a loop's run) starts at the
 * project's open window.
 */
export function promotionTarget(forSession: string | undefined, view: PromotionView): PromotionTarget {
	if (forSession !== undefined && view.open(forSession)) return { to: "row", sessionId: forSession };
	const window = view
		.openInProject()
		.sort((a, b) => a.pid - b.pid || a.sessionId.localeCompare(b.sessionId))[0];
	if (window) return { to: "row", sessionId: window.sessionId };
	if (forSession !== undefined && view.known(forSession)) return { to: "row", sessionId: forSession };
	return { to: "inbox", ...(forSession === undefined ? {} : { sessionId: forSession }) };
}

/**
 * The view `promotionTarget` decides on, read from the leases: a live `terminal` holder that delivers
 * is an open window; a lease whose `cwd` is `cwd` or inside it is in the rule's project. No `cwd`, no project: only the creating conversation can take it.
 */
export function promotionView(leases: Pick<LeaseStore, "read" | "list">, cwd: string | undefined, probe: ProcessProbe = systemProbe): PromotionView {
	const windowOf = (lease: SessionLease | undefined): LeaseHolder | undefined => {
		const holder = lease?.holder;
		return windowRuns(holder, probe) ? holder : undefined;
	};
	return {
		open: (id) => windowOf(leases.read(id)) !== undefined,
		known: (id) => {
			const file = leases.read(id)?.sessionFile;
			return !!file && fs.existsSync(file);
		},
		openInProject: () => {
			if (cwd === undefined) return [];
			return leases.list().flatMap((lease) => {
				const holder = windowOf(lease);
				return holder && lease.cwd && withinProject(cwd, lease.cwd) ? [{ sessionId: lease.sessionId, pid: holder.pid }] : [];
			});
		},
	};
}

/** What a row's proof of delivery is read from: the conversation, as `landed` asks it. */
export interface Proof {
	/** Whether an entry of the session the row writes into carries a mark that proves this row (src/mark.ts `marksRow`): this lane and id, and, for a message the window aborted, this `created_at`. False when that session has no file. */
	has(row: Pick<Row, "id" | "created_at">): boolean;
	/** The proof of a version before marks, for a row of a version 2 line only (`OlderRow`): its prefix, or its words after its hand-over stamp, in an entry with no mark. */
	older(row: OlderRow): boolean;
	/**
	 * Whether the held turn that claimed `row` wrote its prompt: `[Trigger <id>] ` at the start of a
	 * user message. The held turn writes its prompt with no extension of ours loaded, so it carries no
	 * mark; the milestone that gives a loop its lane gives that prompt its mark and deletes this.
	 */
	heldRunWrote(row: ClaimedRow): boolean;
	/**
	 * The end of the run that claimed `row`, as its run record states it: the newest record whose
	 * `runId` is `row.run.id` and whose `startedAt` is at or after `row.run.started_at`. Every writer
	 * of a record for a claim copies `startedAt` from the claim, so the record of a row's first run
	 * is older than the claim of its second, and does not close it. Whether the run is still going is
	 * the executor's question (`ExecutorView.claimLive`).
	 *
	 * A row with no claim: the newest record whose `runId` is `row.id`, written for this lane, and
	 * whose end spent the slot (it succeeded, it failed, or a person stopped it), for a row a run can
	 * claim (`claimable`); undefined for any other row, and the run log is then not read. A row's id
	 * is derived from what it asks for (a slot, a successor), so such a record is a run of the same
	 * request in the same lane, whenever the row in hand was appended: the clock appends a slot again
	 * after a crash between its row and its cursor (design T2). For a conversation the record must
	 * name it (`sessionId`): an archive imported as another conversation keeps its job's id, and a run
	 * in the first conversation answered nothing in the second. A loop's lane is named by its job, so
	 * its records are its lane's. A handed-back or interrupted record proves nothing.
	 */
	ran(row: Row): RunEnd | undefined;
}

/**
 * Whether `row`'s delivery is in the conversation: an entry carries a mark that proves it
 * (src/mark.ts `marksRow`): its lane and id, and, for a message the window aborted as it began, also
 * when it was queued, so that such a message does not prove a row of the same id queued later. One rule for every
 * row, whoever produced it and whatever its words. Two fenced rules beside it, each reached only by
 * the row's type: a claimed row's held turn (its prefix: `Proof.heldRunWrote`), and a row of a version
 * 2 line, which an older version may have delivered unmarked (`Proof.older`). No words prove a row
 * of this version.
 */
export function landed(row: Row, proof: Proof): boolean {
	if (proof.has(row)) return true;
	if (row.run) return proof.heldRunWrote(row);
	if (proof.ran(row) !== undefined) return true;
	const old = olderRow(row);
	return old !== undefined && proof.older(old);
}

/**
 * Whether a run can have claimed `row` under the row's own id: an input that starts a turn, run
 * unattended. Only such a row is ever claimed, so only for such a row can a record name it.
 */
export function claimable(row: Row): boolean {
	return row.kind === "input" && row.wake === "turn" && row.mode === "unattended";
}

/** The ends that spend a slot for good: the run ended (succeeded or failed), or a person stopped it. */
function spendsSlot(end: RunEnd): boolean {
	return end.how === "succeeded" || end.how === "failed" || end.how === "stopped";
}

declare const older: unique symbol;

/**
 * A row read from a version 2 line: one that an older version wrote (src/requests.ts sets `line`).
 * Only such a row can have been delivered by a version that writes no mark: 0.24.2 reads and writes
 * version 2 lines only. Only `olderRow` makes one.
 */
export type OlderRow = UnclaimedRow & { readonly line: 2; readonly [older]: true };

/** `row` as a row of a version 2 line, or undefined for any other row. */
export function olderRow(row: Row): OlderRow | undefined {
	return row.run === undefined && row.line === 2 ? (row as OlderRow) : undefined;
}

/**
 * The proof an older version gives `row`, over the entries that carry no mark: a message this
 * version wrote has a mark that names its own row, so it never proves an older one by its words. A
 * row of a `carriesPrefix` source: a message that starts with `[Trigger <id>] `. Any other row: a
 * user message whose text starts with the row's, written at or after its hand-over stamp.
 */
function olderProved(row: OlderRow, entries: readonly unknown[]): boolean {
	const unmarked = entries.filter((entry) => markOn(entry) === undefined);
	if (carriesPrefix(row.source)) return conversationHas(unmarked, row.id);
	return row.handed_at !== undefined && conversationPersonEntries(unmarked, row.payload?.text ?? "", row.handed_at) > 0;
}

/**
 * pi's notes on the images of a user message, appended to its text: `[Image: original …]` for one it
 * resized, `[Image omitted …]` for one it could not decode, `[Image converted …]` for a format it
 * changed. Stripped before a row with no text of its own is matched: such a row is proved only by a
 * message that says nothing else, not by any message that follows it.
 */
export function stripImageNotes(text: string): string {
	return text.replace(TRAILING_IMAGE_NOTES, "").trim();
}

/** The three notes pi writes (`utils/image-process.js`), and only at the end: a person's own `[Image: …]` stays theirs. */
const IMAGE_NOTE = String.raw`\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]|\[Image omitted: [^\]]*\]|\[Image converted from [^\]]* to [^\]]*\.\]`;
const TRAILING_IMAGE_NOTES = new RegExp(String.raw`(?:\s*(?:${IMAGE_NOTE}))+\s*$`);

/**
 * Whether a user message's text is a person row's: it starts with the row's text (pi appends its
 * image notes after it), or, for a row with no text, it has none of its own once those notes go.
 * The older version's proof only (`olderProved`).
 */
function personTextMatches(messageText: string, rowText: string): boolean {
	return rowText === "" ? stripImageNotes(messageText) === "" : messageText.startsWith(rowText);
}

const textOf = (content: unknown): string | undefined => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const first = content.find((part) => !!part && typeof part === "object" && (part as { type?: unknown }).type === "text");
	return first && typeof (first as { text?: unknown }).text === "string" ? (first as { text: string }).text : undefined;
};

/** The user messages among `entries` whose text starts with `text`, written at or after `since` (pi's `timestamp` on the entry). The older version's proof only. */
function conversationPersonEntries(entries: readonly unknown[], text: string, since: string): number {
	const floor = Date.parse(since);
	return entries.filter((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const value = entry as { type?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown } };
		if (value.type !== "message" || value.message?.role !== "user" || !personTextMatches(textOf(value.message.content) ?? "", text)) return false;
		const at = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : Number.NaN;
		return Number.isNaN(at) ? false : at >= floor;
	}).length;
}

/** Whether the process of the run that claimed `row` is still there, by the rule of a lease's holder (`holderAlive`). */
export function claimAlive(row: ClaimedRow, probe: ProcessProbe = systemProbe): boolean {
	return holderAlive({ pid: row.run.pid, procStart: row.run.procStart, acquiredAt: row.run.started_at }, probe);
}

/**
 * Whether an `ans-` row's claim is live, as the answer protocol reads it (`AnswerExecutor.live`): a
 * claim of this process only while its run is in this process's list, another process's by
 * `claimAlive`. A run of this process that left the list (its start or its closing threw) holds
 * nothing, so F1 to F3 count it and the lane goes on.
 */
export function answerClaimLive(row: ClaimedRow, self: { readonly pid: number; readonly procStart: string | undefined }, listed: (runId: string) => boolean, probe: ProcessProbe = systemProbe): boolean {
	if (row.run.pid === self.pid && row.run.procStart === self.procStart) return listed(row.run.id);
	return claimAlive(row, probe);
}

/** The one liveness of a claim that a loop lane's drain, its overlap pass and the clock read: `answerClaimLive` for an `ans-` row, `claimAlive` for any other. */
export function laneClaimLive(row: ClaimedRow, self: { readonly pid: number; readonly procStart: string | undefined }, listed: (runId: string) => boolean, probe: ProcessProbe = systemProbe): boolean {
	return isAnswerRow(row) ? answerClaimLive(row, self, listed, probe) : claimAlive(row, probe);
}

/**
 * The one builder of a `Proof`, for the rows of `lane`: the marks of that lane among the entries of
 * the session the rows write into (a fork copies entries with their marks, so a mark names its
 * lane), the two fenced rules, and `ran` over the run records. Who builds a proof says where its
 * records come from: pi-loops in the background and a window both pass the run log; a window writes
 * no record for a turn it runs. `runs` is read at most once, and only when a row a run can claim
 * (`claimable`) is asked about.
 */
export function proofOf(lane: LaneId, entries: () => readonly unknown[], runs: () => readonly RunRecord[]): Proof {
	// A drain asks about several rows: the run log is parsed once for this proof, and only when a row needs it.
	let records: readonly RunRecord[] | undefined;
	/** The end of the newest run that spent an unclaimed row's slot, or undefined while one may still claim it. */
	const spentEnd = (row: Row, lane: LaneId, read: () => readonly RunRecord[]): RunEnd | undefined => {
		if (!claimable(row)) return undefined;
		let spent: RunEnd | undefined;
		const conversation = parseLane(lane)?.kind === "conversation";
		for (const r of read()) if (r.runId === row.id && (!conversation || r.sessionId === lane)) { const end = runEnd(r); if (spendsSlot(end)) spent = end; } // the newest one that spent it
		return spent;
	};
	/** The end of the newest run of a claimed row's claim. */
	const claimEnd = (row: Row, read: () => readonly RunRecord[]): RunEnd | undefined => {
		const id = row.run!.id;
		const from = Date.parse(row.run!.started_at);
		let record: RunRecord | undefined;
		for (const r of read()) if (r.runId === id && Date.parse(r.startedAt) >= from) record = r; // the newest one of this claim
		return record && runEnd(record);
	};
	const read = (): readonly RunRecord[] => (records ??= runs());
	return {
		has: (row) =>
			entries().some((entry) => {
				const mark = markOn(entry);
				return mark !== undefined && marksRow(mark, lane, row);
			}),
		older: (row) => olderProved(row, entries()),
		heldRunWrote: (row) => conversationHas(entries(), row.id),
		ran: (row) => (row.run ? claimEnd(row, read) : spentEnd(row, lane, read)),
	};
}

/** Whether `[Trigger <id>] ` is in the conversation: a user message or a custom message that starts with it. */
export function conversationHas(entries: readonly unknown[], id: string): boolean {
	const prefix = `[Trigger ${id}] `;
	return entries.some((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const value = entry as { type?: unknown; message?: { role?: unknown; content?: unknown }; content?: unknown };
		if (value.type === "message" && value.message?.role === "user") return textOf(value.message.content)?.startsWith(prefix) ?? false;
		if (value.type === "custom_message") return textOf(value.content)?.startsWith(prefix) ?? false;
		return false;
	});
}

/**
 * A session file's entries, read and parsed only. `SessionManager.open` migrates an old file or
 * fills an empty one, which is a write, and a process without the lease must not write there.
 */
export function sessionFileEntries(file: string): unknown[] {
	let data: string;
	try {
		// Only a regular file: a read of a FIFO waits for a writer, and with it the tick, for ever.
		if (!fs.statSync(file).isFile()) return [];
		data = fs.readFileSync(file, "utf8");
	} catch {
		return []; // no file: nothing landed
	}
	return data.split("\n").flatMap((line) => {
		try {
			return line ? [JSON.parse(line)] : [];
		} catch {
			return []; // a torn line holds no entry
		}
	});
}

/**
 * The modes each executor runs (design §6.3): a window every one, since the person is there to be
 * asked; the background process no attended row, which waits for a window, except a plain job's
 * `/cron run` row, whose drain the background opens with the window's ceiling and its own `blocked`
 * (src/background-executor.ts `viewOf`). `decideDrain` asks the one of the view's kind after it has
 * recomputed the row's mode itself.
 */
export const CEILING: Record<ExecutorView["kind"], (mode: RequestMode) => boolean> = { window: () => true, held: (mode) => mode !== "attended" };

export interface ExecutorView {
	kind: "window" | "held";
	/**
	 * Why this executor leaves the row for later, its mode apart (that is `CEILING`, and the engine
	 * recomputes the mode itself); undefined when nothing of its own holds the row. `decideDrain` waits
	 * with this reason, which is computed each time and stored nowhere. A window: always undefined.
	 * pi-loops in the background: a turn of its own is writing the conversation, or the row is a turn
	 * row that this drain may not start (a rule's push waits for a window; a plain job's row starts
	 * at its job's tick, where its sub-agent slot is).
	 */
	blocked(row: UnclaimedRow): string | undefined;
	/**
	 * Whether the run that claimed the row is still going. The executor's question and not the
	 * proof's: an executor that runs rows knows its own runs. Until one does, both answer with the
	 * rule of a lease's holder (`holderAlive`) for the claim's process.
	 */
	claimLive(row: ClaimedRow): boolean;
	/** window: `ctx.isIdle()`; the background process writes into a conversation nobody has open. */
	idle: boolean;
	running?: { requestId?: string; startedAt: string };
	/** Handed to pi and not yet in the conversation: the derived claims. */
	inFlight: ReadonlySet<string>;
	/**
	 * When each person row in `inFlight` that went to an idle pi as a user message was handed over,
	 * for the ones pi has started no run since (`agent_start` clears them; an `input` or
	 * `message_start` seen meanwhile restarts the count). One still here while pi is idle
	 * `PERSON_SEND_GRACE_MS` later was refused: pi's `prompt()` throws before any run starts
	 * (compaction in progress, no model, no credentials), and an extension hears nothing of it.
	 */
	inFlightSince?: ReadonlyMap<string, number>;
	/**
	 * The turn rows in `inFlight` that went to an idle pi as a custom message and that no run has
	 * taken up. Each has the lane, as one in `inFlightSince` has, and no grace applies to it: pi
	 * starts a run for a custom message at once, or when its `agent_settled` handlers return, and
	 * refuses none in silence (probes S2, P17).
	 */
	unstarted?: ReadonlySet<string>;
	/**
	 * Rows pi was handed and no longer has, unwritten, with the reason (src/window-claim.ts
	 * `settleSlots`): a stop named it and it went (`stopped`: exit cancelled, never offered again); a
	 * stop in a terminal took it out of pi's queue (`dropped`); or a run ended with no stop and no entry
	 * carries its mark (`lost`: pi dropped it with no word, another handler took the mark off, or pi
	 * wrote a person's message in words the window could not take for the row's). A failure is counted
	 * for the last two: without the count, a prompt that is lost on every turn would run for ever.
	 */
	gone?: ReadonlyMap<string, Gone>;
	/**
	 * Whether this executor was rung for the row (`/pi-loops ring <id> <fingerprint>`) and the row
	 * still says what the ring said: its attended mode is believed. A fresh person row nobody rang for
	 * yet waits `PERSON_RING_WAIT_MS`, so the bell wins the race with the file watcher.
	 */
	believed?(row: Row): boolean;
	/** Whether the process that wrote the row is still there: a local row waits for it, a person row is sent only for it. */
	producerAlive(row: Row): boolean;
	/** This executor is the row's producer, bound to its session: the one that runs a local row while it lives, and the page's pi for a person row the page rang it for. */
	mine(row: Row): boolean;
	/**
	 * Whether the conversation's live holder, another process, delivers the person rows addressed to
	 * it (src/lease.ts holderDelivers); undefined when nobody else holds it. `false` makes this
	 * executor run the person rows it was rung for (`mine`) in that holder's place: a terminal standing
	 * aside, or a `pi -p` run, holds the lease and hands nothing over, and the page's message would
	 * otherwise wait for ever, where 0.22 answered it from the page's own pi.
	 */
	holderDelivers?: boolean;
}

/** Every way a row leaves its queue (docs/design.md; the request engine's exits). */
type Exit = "delivered" | "dead" | "cancelled" | "stale" | "refused" | "job-removed" | "stopped" | "parked";

/**
 * The audit line's `state` for each exit, and the one place the strings are written: `pi-loops
 * abort` and the simulation read them. `delivered` writes `done`, and only for a stop or a cancel:
 * a delivered input's record is its session file.
 */
const AUDIT_STATE = {
	delivered: "done",
	dead: "dead",
	cancelled: "cancelled",
	stale: "stale",
	refused: "refused",
	"job-removed": "job-removed",
	stopped: "stopped",
	parked: "parked",
} as const satisfies Record<Exit, string>;

/**
 * What a drain does with a row. The engine takes a row out of its queue by `exit`, or by `close`
 * with an exit, and in no other way. A row with a claim (`ClaimedRow`) is never handed to pi, and leaves or
 * loses its claim only through `close`.
 */
export type Action =
	| { do: "append"; row: UnclaimedRow; wakeAgent: boolean }
	| { do: "turn"; row: UnclaimedRow }
	| { do: "abort"; stop: UnclaimedRow }
	| { do: "abortWhenStarted"; stop: UnclaimedRow; target: string }
	| { do: "exit"; row: UnclaimedRow; exit: Exclude<Exit, "dead" | "stopped"> }
	/** The dead letter. It cannot be written without its reason, which the finding's text carries. */
	| { do: "exit"; row: UnclaimedRow; exit: "dead"; why: string }
	/**
	 * pi did not write the row it was handed. An attempt is counted; at `DEAD_AFTER_ATTEMPTS` a pi-loops
	 * row is a dead letter. `retry` says when it is offered again: `never` for a person row (the page
	 * takes it back: a retry that did land would answer one prompt twice), `backoff` for a hand-over
	 * pi refused, `now` for one pi dropped (Esc), which the hold after a stop already paces.
	 */
	| { do: "fail"; row: UnclaimedRow; why: string; retry: "never" | "backoff" | "now" }
	/**
	 * The process that ran a claimed row is gone: its run is closed (`closeRun`). What the row gets
	 * is decided there, once, from the run's record: it leaves as `delivered` or as `stopped`, it
	 * stays owed with its claim cleared, or it fails with an attempt.
	 */
	| { do: "close"; row: ClaimedRow }
	/** `until`: when the wait ends on its own (the ring wait), for a drain to be scheduled then. */
	| { do: "wait"; row: Row; why: string; until?: number };

/** What the caller knows about the drain it asks for: a tick is the one drain that may judge a hand-over pi never answered. */
export interface DrainOptions {
	tick?: boolean;
}

/**
 * How long a turn row handed to an idle pi may go without a run starting before it counts as
 * refused. pi emits `agent_start` before its first provider call, so a slow first token is not
 * this, and compaction is not idle (`isIdle` is false while it runs), so a run that compacts first
 * is not either. The count restarts at every `input` and `message_start` pi emits meanwhile, and
 * what is left to cover is pi's pre-run phase after its `input` event: the other extensions' input
 * handlers and the credential check, which can go to the network, none of which pi reports. Five
 * seconds covered `before_agent_start` handlers alone, and a tick landing after a slow credential
 * check failed a send pi then ran. The name stays: src/web/page.js reads it for its follow-up ring.
 */
export const PERSON_SEND_GRACE_MS = 10_000;
/** Why a person's message failed when pi started no turn for it: the page puts pi's own reason in its place. */
export const NO_TURN_WHY = "pi did not start a turn for it";

/**
 * How long a person row nobody rang for waits before it is handed over capped: the page appends
 * then rings, and the file watcher fires on the append, so a drain can see the row before the bell
 * that vouches for it. Past this, a row stays capped (a terminal answering a page's row, owner
 * decision O2; a line written by hand), and the window asks before a dangerous command.
 */
export const PERSON_RING_WAIT_MS = 2_000;

/**
 * Whether applying `actions` writes anything: a row handed over, removed or buried. A drain that
 * only waits leaves the file, the conversation and the lease as they were, so a holder that must
 * take a lease to drain can see from this alone that there is nothing to take it for.
 */
export function changesSomething(actions: readonly Action[]): boolean {
	return actions.some((a) => a.do === "append" || a.do === "turn" || a.do === "exit" || a.do === "close" || a.do === "fail");
}

/**
 * The input rows of a session in the order the engine offers them, which is the order the page
 * lists them: file order, except that among the turn rows what the person typed takes the lane
 * before what the clock or a server queued, as their own message would; `append` rows keep their
 * place, so a result queued before the claim lands before it.
 */
export function queueOrder(rows: readonly Row[]): Row[] {
	const turns = rows.filter((row) => row.kind === "input" && row.wake === "turn");
	const turnOrder = [...turns.filter((row) => typedByPerson(row.source)), ...turns.filter((row) => !typedByPerson(row.source))];
	return rows.filter((row) => row.kind === "input").map((row) => (row.wake === "turn" ? turnOrder.shift()! : row));
}

export interface JobsView {
	exists(id: string): boolean;
	/** Whether the job is enabled: the clock's row of a disabled job waits, as the clock itself does. */
	enabled(id: string): boolean;
	/** Whether the session has a goal being pursued: a `goal` row without one is stale. */
	goalActive(sessionId: string): boolean;
	/** Why every job's row waits now, or undefined when none does: the upgrade's pause (src/upgrade-hold.ts), or in the background a newer copy that takes over (src/handover.ts). */
	paused?(): string | undefined;
}

/** The job a row names: the clock's slot (`cron:`), `/cron run` (`cron-run:`), or a loop's follow-up (`wake:`). The one reading of a row's source as a job. */
export const jobOf = (source: string): string | undefined => {
	for (const prefix of ["cron:", "cron-run:", "wake:"]) if (source.startsWith(prefix)) return source.slice(prefix.length);
	return undefined;
};

/**
 * The run id `/cron` and `cron_list` print as `running <id>`: the job's marker (a loop, or what an
 * earlier version left on a plain job), else the claim of the job's row in its conversation's
 * queue. Not a question of liveness: a claim whose process is gone prints until the next drain
 * closes it, as a stale marker prints until the next tick clears it.
 */
export function runningRun(job: { readonly id: string; readonly status: { readonly run?: { readonly runId: string } } }, rows: readonly Row[]): string | undefined {
	return job.status.run?.runId ?? jobClaim(job.id, rows)?.run.id;
}

/** The row of a plain job that a run has claimed, among its conversation's `rows`: the turn that is going for it. */
export function jobClaim(jobId: string, rows: readonly Row[]): ClaimedRow | undefined {
	return rows.find((r): r is ClaimedRow => r.run !== undefined && jobOf(r.source) === jobId);
}

/**
 * The held turns that are going for `jobs`: for each plain job with no marker, the claim on its
 * row, when the process that made it lives. What a window lists as runs of the machine that have
 * no marker in the store.
 */
export function heldTurns(jobs: readonly { readonly id: string; readonly stateful: boolean; readonly sessionId?: string; readonly status: { readonly run?: unknown } }[], rowsOf: (sessionId: string) => readonly Row[], alive: (row: ClaimedRow) => boolean = claimAlive): Array<{ jobId: string; run: ClaimedRow["run"] }> {
	return jobs.flatMap((job) => {
		if (job.stateful || !job.sessionId || job.status.run) return [];
		const claimed = jobClaim(job.id, rowsOf(job.sessionId));
		return claimed && alive(claimed) ? [{ jobId: job.id, run: claimed.run }] : [];
	});
}

/** Whether a row of the job is queued in its conversation's lane, claimed or not: the question of the one-shot rule. */
export function jobQueued(jobId: string, rows: readonly Row[]): boolean {
	return rows.some((r) => r.kind === "input" && r.collapse_key === plainCollapseKey(jobId));
}

/** A plain job's prompt waiting in its conversation's queue, as `/cron` and `cron_list` report it. */
export interface QueuedPrompt {
	/** The row's `created_at`: when the prompt was queued. */
	since: string;
	/** Why it waits, when the row itself says: the backoff after a failed hand-over. */
	reason?: string;
}

/**
 * The oldest queued row of a plain job among its conversation's `rows` (`cron:` from the clock,
 * `cron-run:` from `/cron run`), or undefined when none of the job's is queued. The row a held turn
 * is running stays in the file while it runs and is not queued: its claim (`runningRun`) names
 * it, and the listing already shows that. The reason is read from the row alone, so a listing costs
 * one file read per conversation and no executor view.
 */
export function queuedPrompt(job: { readonly id: string; readonly status: { readonly run?: { readonly runId: string } } }, rows: readonly Row[], now: number): QueuedPrompt | undefined {
	// Only a row the engine would run for this job: its own prefix, its source's mode, not dead. A row
	// written into the file under a job's name is not that job's prompt, and the listing must not say so.
	const row = rows.find((r) => r.kind === "input" && jobOf(r.source) === job.id && !r.run && r.id !== job.status.run?.runId && r.payload?.text.startsWith(`[Trigger ${r.id}] `) && modeOf("conversation", r.kind, r.source, r.wake) === r.mode && r.attempts < DEAD_AFTER_ATTEMPTS);
	if (!row) return undefined;
	// Stamps from the file are re-written from what they parse to, never echoed: they reach a terminal and the model.
	const created = Date.parse(row.created_at);
	const since = Number.isFinite(created) ? stamp(created) : "?";
	const until = row.not_before === undefined ? NaN : Date.parse(row.not_before);
	if (!Number.isFinite(until) || until <= now) return { since };
	// The error is ours (`redact`ed when written), so the listing may say why the row backs off.
	return { since, reason: `${row.last_error ? `${row.last_error}; ` : ""}backing off until ${stamp(until)}` };
}

/** `ms` as the largest whole unit a wait is read in: `12s`, `3m`, `2h`, `5d`; `?` for a stamp that did not parse. */
export function formatWait(ms: number): string {
	if (!Number.isFinite(ms)) return "?";
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86_400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86_400)}d`;
}

/**
 * Whether `row` holds its lane: a turn handed to an idle pi that no run has taken up, whatever else the
 * row waits for (its job disabled, a backoff), since pi has the prompt already; not one that leaves in
 * this drain (`own`, the row's actions, holds an exit or a fail). An idle pi gets one prompt of ours at a time.
 */
function holdsLane(row: Row, view: ExecutorView, own: readonly Action[]): boolean {
	return row.wake === "turn" && (view.inFlightSince?.has(row.id) === true || view.unstarted?.has(row.id) === true) && !own.some((a) => a.do === "exit" || a.do === "fail");
}

/**
 * Why an `ans-` row waits in every drain: `decideDrain` never hands it to pi, counts no attempt on
 * it and never closes it. The answer lanes run it, and its claim holds the lane while its run goes.
 */
export const ANSWER_ROW_WAITS = "an answer: it runs outside this drain";

/**
 * Why a row that 0.24.2 queued for a claim (source `inbox:<finding>`) waits in every drain. A claim
 * is an answer now (src/answers.ts), and each start removes such rows (`convertClaimRows` in
 * src/convert-v2.ts, K1 and K2). One can still be in a queue between two starts: a 0.24.2 process
 * that still runs can write one, and a start that stopped between K2's two writes leaves the row
 * beside a finding that is new again. Such a row is nobody's turn: no executor hands it to pi,
 * counts an attempt on it or lets it hold the lane, so the claim never runs beside a new answer to
 * its finding. A person can still take it out of the queue, and the next start converts it.
 */
export const OLD_CLAIM_WAITS = "a claim queued before the upgrade: it waits for the conversion";

/** Whether `row` is a claim that 0.24.2 queued. Its source is in no `RequestSource` of this version. */
export function isOldClaim(row: Row): boolean {
	return row.kind === "input" && (row.source as string).startsWith("inbox:");
}

/**
 * Pure. `lane` is the kind of the lane the rows are in. Stops and cancels first, idle or busy; then
 * every input is classified with no regard to whether the lane is free; then the lane is taken, from
 * all the rows; then the rows that could start are started, in order. So where a row sorts does not
 * decide whether a turn is handed over beside one that has the lane. A row with a claim (`row.run`)
 * is decided before any other rule: its run is still going and has the lane, or its run is closed
 * and the row leaves, stays owed, or fails. For the others, oldest first, one lane: a row in
 * backoff, waiting for a server, handed over, above this executor's ceiling or held back by it is
 * skipped and blocks nothing; one whose mode is not its source's is refused and removed.
 * `append` rows land at once while idle, with no turn; during a turn they go as a follow-up, which
 * wakes the agent when it ends (docs/design.md decision 9). A `turn` row is handed over only while
 * pi is idle and the lane is free, one per drain. Among the turn rows, what the person typed takes
 * the lane before what the clock or a server queued, as their own message would; `append` rows keep
 * their place, so a result queued before the claim lands before it. A local row (`isLocal`) is run by its
 * producer while that process lives; every other executor skips it, judges nothing about it and
 * counts no attempt.
 */
export function decideDrain(lane: Lane["kind"], rows: readonly Row[], proof: Proof, jobs: JobsView, view: ExecutorView, now: number, opts: DrainOptions = {}): Action[] {
	const actions: Action[] = [];
	// What a stop or a cancel can take out of the queue: an input no run has claimed.
	// An `ans-` row is not one: a cancel of an answer is the answer protocol's, so it finds no target here.
	const queued = new Map(rows.flatMap((row) => (row.kind === "input" && !row.run && !isAnswerRow(row) ? [[row.id, row] as const] : [])));
	const inputs = queueOrder(rows);
	const cancelled = new Set<string>();
	// What a stop or a cancel comes to against the rows still queued: abort the running turn, abort
	// pi's held prompt when it starts, or take the row out. True when one of those landed.
	const settleStopCancel = (row: Row): boolean => {
		let done = false;
		const target = row.target;
		if (target && "id" in target) {
			// pi holds the row and has not begun it: behind a running turn, or kept after a stop. The
			// page's "clear queue" writes this cancel and then empties pi, which tells no extension
			// (issue 259). The row leaves now, and the window aborts a turn if pi writes it after all.
			// An `append` row's message starts no turn of its own to abort: one pi still holds (the
			// page's ✕ on that row, which leaves pi as it is) lands as it would have landed before this cancel.
			const cancelHeld = (stopRow: UnclaimedRow): void => {
				cancelled.add(target.id);
				actions.push({ do: "abortWhenStarted", stop: stopRow, target: target.id });
				actions.push({ do: "exit", row: queued.get(target.id)!, exit: "cancelled" });
			};
			const cancelQueued = (): void => {
				cancelled.add(target.id);
				actions.push({ do: "exit", row: queued.get(target.id)!, exit: "cancelled" });
			};
			// Where the target is: running now, held by pi and not begun, or still only a row.
			const runningTarget = view.running?.requestId === target.id;
			const heldTarget = view.inFlight.has(target.id);
			const queuedTarget = queued.has(target.id) && !cancelled.has(target.id);
			if (row.kind === "stop" && runningTarget) {
				actions.push({ do: "abort", stop: row });
				done = true;
			} else if (row.kind === "stop" && heldTarget) {
				// pi holds it (the idle-check race): removing the row would not keep pi from running it.
				actions.push({ do: "abortWhenStarted", stop: row, target: target.id });
				done = true;
			} else if (row.kind === "cancel" && heldTarget && !runningTarget && queuedTarget) {
				cancelHeld(row);
				done = true;
			} else if (queuedTarget && !heldTarget) {
				cancelQueued();
				done = true;
			}
		} else if (target && row.kind === "stop" && view.running && Date.parse(view.running.startedAt) < Date.parse(target.started_before)) {
			// As times: each stamp carries its writer's offset, and two offsets do not order as strings.
			actions.push({ do: "abort", stop: row });
			done = true;
		}
		return done;
	};
	for (const row of rows) {
		if (row.kind === "input") continue;
		// A stop or a cancel of a row another live window produced is that window's: only its pi
		// holds that row, so it decides (drainOnce, `ours`), as it runs the row.
		const target = row.target;
		const named = target && "id" in target ? queued.get(target.id) : undefined;
		if (named && isLocal(named) && !view.mine(named) && view.producerAlive(named)) continue;
		const done = settleStopCancel(row);
		actions.push({ do: "exit", row, exit: done ? "delivered" : "stale" });
	}

	/** What one input row comes to: its actions, whether it has the lane, and the row itself when it would land or start now. */
	type Sorted = { actions: Action[]; holding: boolean; ready?: UnclaimedRow };
	const settled = (...own: Action[]): Sorted => ({ actions: own, holding: false });

	/** A row a run has claimed: its run is going, or it is closed and the row gets what the run came to (`closeRun`). */
	const claimed = (row: ClaimedRow): Sorted => (view.claimLive(row) ? { actions: [{ do: "wait", row, why: "running" }], holding: true } : settled({ do: "close", row }));

	const unclaimed = (row: UnclaimedRow): Sorted => {
		const actions: Action[] = [];
		const done = (): Sorted => ({ actions, holding: holdsLane(row, view, actions) });
		const wait = (why: string, until?: number) => actions.push({ do: "wait", row, why, ...(until === undefined ? {} : { until }) });
		const gone = view.gone?.get(row.id);
		// A row that leaves while pi holds its prompt and has not begun it (its job removed, its goal
		// cleared): the window aborts the prompt if pi writes it after all, as for a cancel.
		const leaveHeld = (): void => {
			if (view.inFlight.has(row.id) && view.running?.requestId !== row.id) actions.push({ do: "abortWhenStarted", stop: row, target: row.id });
		};
		// Delivered or cancelled at the gate: nothing below applies to a row that is already over.
		const exitedAtGate = (): Sorted | undefined => {
			if (landed(row, proof)) {
				actions.push({ do: "exit", row, exit: "delivered" });
				return done();
			}
			if (gone === "stopped") {
				actions.push({ do: "exit", row, exit: "cancelled" });
				return done();
			}
			return undefined;
		};
		// The upgrade's pause (src/upgrade-hold.ts), and in the background a hand-over to a newer copy
		// (src/handover.ts): every row that no person is there for waits, in every lane and from every
		// caller (a tick, a bell, a watcher, the control channel), until it ends. A person's message
		// goes, and so does what runs in the window they look at (`isLocal`: a command they typed
		// there, their goal's continuation). `/cron run` waits.
		const pausedWait = (): Sorted | undefined => {
			const paused = row.source !== "person" && !isLocal(row) ? jobs.paused?.() : undefined;
			if (paused === undefined) return undefined;
			wait(paused);
			return done();
		};
		// Judged on a tick only: the drain that handed the row over, and the one `agent_settled` runs
		// (pi defers a prompt sent while it emits that event until after the handler), both come
		// before pi has had its chance. A bell from outside pi's event cycle (the page's ring) counts.
		const refusedFailure = (): Sorted | undefined => {
			const since = view.inFlightSince?.get(row.id);
			const refused = opts.tick && since !== undefined && view.idle && now - since >= PERSON_SEND_GRACE_MS;
			if (row.source === "person") {
				// pi refused it (see `inFlightSince`): the row keeps its error for the page to take back, and
				// is never handed over again, since retrying would answer one prompt twice if it did land.
				if (row.last_error !== undefined) {
					wait(`pi refused it: ${row.last_error}`);
					return done();
				}
				if (refused) {
					actions.push({ do: "fail", row, why: NO_TURN_WHY, retry: "never" });
					return done();
				}
			} else if (refused) {
				// A pi-loops row is proved by its mark, so offering it again is safe; one refusal must not
				// hold the slot for ever, nor the job's later slots, which collapse onto a queued row.
				actions.push({ do: "fail", row, why: NO_TURN_WHY, retry: "backoff" });
				return done();
			}
			return undefined;
		};
		// What pi no longer has (`ExecutorView.gone`). A person row a stop took out is offered again
		// uncounted, as the message they queued would have gone; one lost after a run that wrote no
		// mark for it goes back to the page, once. Every other row counts an attempt.
		const droppedFailure = (): Sorted | undefined => {
			if (gone === "lost") {
				actions.push({ do: "fail", row, why: "pi dropped it before it was written", retry: row.source === "person" ? "never" : "backoff" });
				return done();
			}
			if (row.source !== "person" && gone === "dropped") {
				actions.push({ do: "fail", row, why: "pi dropped it before it was written", retry: "now" });
				// The attempt that buries it: nothing below may hand it over as well.
				if (row.attempts + 1 >= DEAD_AFTER_ATTEMPTS) return done();
			}
			return undefined;
		};
		// Rows that can never run: out of attempts, nothing to say, no proof prefix, or a mode line
		// edited wider than its source allows (the audit says so).
		const deadExit = (): Sorted | undefined => {
			if (row.attempts >= DEAD_AFTER_ATTEMPTS) {
				actions.push({ do: "exit", row, exit: "dead", why: `failed ${row.attempts} times${row.last_error ? `: ${row.last_error}` : ""}` });
				return done();
			}
			// A person's message may be an image alone; everything else is text.
			if (!row.payload?.text && !(row.source === "person" && row.payload?.images?.length)) {
				actions.push({ do: "exit", row, exit: "dead", why: "an input row without text" });
				return done();
			}
			// The prefix is the proof of delivery an older version and a held turn read (`olderProved`,
			// `Proof.heldRunWrote`): a row of such a source without it would be written again by either,
			// with nothing to tell that it landed.
			if (carriesPrefix(row.source) && !row.payload?.text.startsWith(`[Trigger ${row.id}] `)) {
				actions.push({ do: "exit", row, exit: "dead", why: "an input row without its [Trigger <id>] prefix" });
				return done();
			}
			// The producer wrote the mode; the executor runs the row under the one its source gets, and
			// nothing else. A line edited in the file, or written by another version, cannot widen what
			// the turn may do: it is refused, and the audit says so.
			if (modeOf(lane, row.kind, row.source, row.wake) !== row.mode) {
				actions.push({ do: "exit", row, exit: "refused" });
				return done();
			}
			return undefined;
		};
		// The jobs are read from a file that can be damaged (empty, written by a newer pi-loops): that
		// costs the rows that name a job, and nothing else in the queue.
		const jobGate = (): Sorted | undefined => {
			const jobId = jobOf(row.source);
			if (jobId === undefined) return undefined;
			let job: { exists: boolean; enabled: boolean };
			try {
				const exists = jobs.exists(jobId);
				job = { exists, enabled: exists && jobs.enabled(jobId) };
			} catch (err: any) {
				wait(`cannot read the jobs: ${redact(errorText(err))}`);
				return done();
			}
			if (!job.exists) {
				leaveHeld();
				actions.push({ do: "exit", row, exit: "job-removed" });
				return done();
			}
			// The clock's prompt and a loop's follow-up wait with its clock; `/cron run` was asked for, and
			// `/cron run` itself refuses a job that is disabled when it is typed.
			if (!job.enabled && !row.source.startsWith("cron-run:")) {
				wait("its job is disabled");
				return done();
			}
			return undefined;
		};
		// Every reason the row waits where it is, in the order the lane reads them.
		const waitGate = (): Sorted | undefined => {
			if (isLocal(row) && !view.mine(row) && view.producerAlive(row)) {
				wait("runs in the window that produced it");
				return done();
			}
			// Judged by the executor that runs the row: the goal is that process's state.
			if (row.source === "goal" && !jobs.goalActive(row.lane)) {
				leaveHeld();
				actions.push({ do: "exit", row, exit: "stale" });
				return done();
			}
			if (!CEILING[view.kind](row.mode)) {
				wait(`${row.mode} rows wait for a window`);
				return done();
			}
			const blocked = view.blocked(row);
			if (blocked !== undefined) {
				wait(blocked);
				return done();
			}
			if (row.not_before !== undefined && Date.parse(row.not_before) > now) {
				wait(`backing off until ${row.not_before}`);
				return done();
			}
			if (view.inFlight.has(row.id)) {
				// A turn handed to an idle pi that no run has taken up yet has the lane: an idle pi gets one
				// prompt of ours at a time, from every source. Once a run takes it, or pi keeps it after a
				// stop, the lane is free: the next turn row starts the run that writes it behind.
				wait("handed to pi, not yet in the conversation");
				return done();
			}
			// A person's message is sent only for the page that wrote it (design §5); every other row
			// outlives its producer, and a local one is the holder's to run once the producer is gone.
			if (row.source === "person" && !view.producerAlive(row)) {
				wait("its producer is gone");
				return done();
			}
			if (row.source === "person" && view.believed && !view.believed(row) && now - Date.parse(row.created_at) < PERSON_RING_WAIT_MS) {
				wait("waiting for the page's ring", Date.parse(row.created_at) + PERSON_RING_WAIT_MS);
				return done();
			}
			return undefined;
		};
		return exitedAtGate() ?? pausedWait() ?? refusedFailure() ?? droppedFailure() ?? deadExit() ?? jobGate() ?? waitGate() ?? { actions, holding: false, ready: row };
	};

	/** An `ans-` row, before every other rule: it waits, and a live claim on it holds the lane. */
	const answer = (row: Row): Sorted => ({ actions: [{ do: "wait", row, why: ANSWER_ROW_WAITS }], holding: row.run !== undefined && view.claimLive(row) });

	/** A claim that 0.24.2 queued: it waits for the conversion and holds nothing. */
	const oldClaim = (row: Row): Sorted => ({ actions: [{ do: "wait", row, why: OLD_CLAIM_WAITS }], holding: false });
	// What one input row is: an answer waits, a 0.24.2 claim waits for the conversion, a claimed row
	// follows its run, and the rest the gates decide.
	const sortRow = (row: (typeof inputs)[number]): Sorted =>
		isAnswerRow(row) ? answer(row) : isOldClaim(row) ? oldClaim(row) : row.run ? claimed(row) : unclaimed(row);
	const sorted = inputs.filter((row) => !cancelled.has(row.id)).map(sortRow);
	// The lane is taken from all the rows, before any of them is started.
	const taken = sorted.some((s) => s.holding);
	let busy = !view.idle;
	// What pi is to abort as it starts goes first: a prompt handed over in this drain must not go to
	// pi while the window still counts a prompt pi will abort as one it is owed.
	for (const { actions: own } of sorted) actions.push(...own.filter((a) => a.do === "abortWhenStarted"));
	// The lane's rows in order: what holds it makes it busy, one turn starts while pi is free, and the
	// rest appends or waits.
	const placeReady = (): void => {
		for (const { actions: own, holding, ready } of sorted) {
			actions.push(...own.filter((a) => a.do !== "abortWhenStarted"));
			if (holding) busy = true;
			if (!ready) continue;
			if (ready.wake !== "turn") {
				actions.push({ do: "append", row: ready, wakeAgent: busy });
				continue;
			}
			if (busy || taken) {
				actions.push({ do: "wait", row: ready, why: "pi is busy" });
				continue;
			}
			busy = true;
			actions.push({ do: "turn", row: ready });
		}
	};
	placeReady();
	return actions;
}

/**
 * What a hand-over came to. `lease-lost`: the window could not write the hold on its lease (another
 * process holds the conversation now), and sent nothing. The drain stops there and counts no attempt
 * and no delivery, as it does when `holds()` turns false between two rows.
 */
export type TurnSent = "sent" | "lease-lost" | "no-slot";

export interface Executor {
	close?(row: ClaimedRow, now: number): Promise<{ end: RunEnd; outcome: "removed" | "waiting" | "failed" | "dead" }>;
	/** Read from disk each call: the conversation can be taken while a drain runs. A non-holder still drains the local rows it produced (`ExecutorView.mine`). */
	holds(lane: LaneId): boolean;
	view(lane: LaneId): ExecutorView;
	/** What a row of the lane is proved by: the session it writes into, and the run records. */
	proof(lane: LaneId): Proof;
	/** Hand a turn row to pi; `now` is when, for `ExecutorView.inFlightSince`. A row with a claim cannot be handed over. A promise when the hand-over has work to wait for first (a window resizes a row's images). */
	turn(row: UnclaimedRow, now: number): TurnSent | Promise<TurnSent>;
	append(row: UnclaimedRow, wakeAgent: boolean): TurnSent;
	/** Stop the turn running now. */
	abort(): void;
	/** Stop the turn of row `id`, handed to pi and not started yet, as it starts. */
	abortWhenStarted(id: string): void;
	/** pi refused row `id` (a `fail` action): it is no longer in flight. */
	refused(id: string): void;
}

/** Where the engine records what it did: the jobs it checks rows against, the inbox for dead letters, the audit, and what the closing of a run writes. */
export interface EngineSinks {
	jobs: JobsView;
	/** A dead letter is filed once, under an id derived from its row's; a rule's result keeps `appendOnce`. */
	inbox: Pick<Inbox, "appendOnce" | "fileOnce">;
	audit: Pick<TriggerStore, "appendAudit" | "listAudit">;
	/** jobs.json and the run log, for the closing of a run: its record when none is there, and the job's patch. A window gives these too: it closes the claim of a background process that is gone. */
	ledger: Pick<JobStore, "load" | "disable" | "appendRun">;
	/** The job's counts in the run log, read after the closing's record is in it (src/job-status.ts `jobCounts`). */
	counts(jobId: string): SettleCounts;
	/** This process, as the `created_by` of a row the closing writes. */
	self(): Row["created_by"];
}

export interface DrainResult {
	/** Handed to the executor this drain. */
	delivered: string[];
	/** Taken out of the file: done, cancelled, stale, or a removed job's. */
	removed: string[];
	failed: string[];
	dead: string[];
	waiting: string[];
	/** The earliest moment a wait above ends on its own (the ring wait): worth a drain then, not at the next tick. */
	retryAt?: number;
}

const stripPrefix = (text: string) => text.replace(/^\[Trigger [^\]]+\]\s*/, "");

/** A prompt that never reached its conversation, as its inbox finding reads: why first, then the prompt. */
export function deadLetterText(why: string, prompt: string): string {
	return `could not be delivered (${why}): ${prompt}`;
}

/** The parts of a dead letter's text, or undefined for any other finding: the engine's mark decides, never the text. */
export function deadLetterParts(entry: { text: string; undelivered?: true }, text = entry.text): { why: string; prompt: string } | undefined {
	if (!entry.undelivered) return undefined;
	const m = /^could not be delivered \((.*?)\): ([\s\S]*)$/.exec(text);
	return m ? { why: m[1], prompt: m[2] } : undefined;
}

/**
 * The dead letter: the finding first, then the audit line, then the removal. A crash after the
 * finding repeats this on the next drain, which files nothing more (the finding's id is fixed) and
 * loses nothing; the reverse order lost the row.
 */
async function deadLetter(store: RequestStore, sinks: EngineSinks, row: Row, why: string): Promise<void> {
	// A finding names the conversation it is for; a lane of another kind is no conversation.
	const session = parseLane(row.lane)?.kind === "conversation" ? { session_id: row.lane } : {};
	const text = stripPrefix(row.payload?.text ?? "");
	const cwd = row.payload?.cwd ?? "";
	// A rule's result keeps the finding it always had in the inbox (`trigger:<label>`): the
	// since-you-looked count and `/inbox open` tell results from runs by that source. Any other row
	// was meant to run in the conversation, so its finding says why it did not, before a claim reruns it.
	const rule = row.source.startsWith("rule:") ? row.source.slice("rule:".length) : undefined;
	// The check that produced a rule's result decided its finding already (src/check-run.ts:
	// filed it, or skipped a repeat), so its dead letter files nothing; a result no check decided is
	// filed once by its run (Inbox.appendOnce).
	if (rule !== undefined) {
		if (!checkDecidedFinding(sinks.audit, row.id)) await sinks.inbox.appendOnce({ source: `trigger:${rule}`, run_id: row.id, job_id: rule, cwd, text: text || `rule result ${row.id}`, ...session, lane: row.lane }, { run_id: row.id, source: `trigger:${rule}` });
	}
	// Filed once: a crash between the finding and the removal repeats this at the next drain, and files nothing.
	else await sinks.inbox.fileOnce({ source: row.source, run_id: row.id, cwd, text: deadLetterText(why, firstChars(text, DEAD_LETTER_CHARS) || `${row.kind} request ${row.id}`), ...session, lane: row.lane, undelivered: true }, findingId(`dead | ${row.lane} | ${row.id}`));
	sinks.audit.appendAudit({ cwd, type: "request", traceId: row.id, state: "dead", sourceLabel: row.source, eventLabel: row.lane, summary: text, details: { session_id: row.lane, kind: row.kind, attempts: row.attempts, last_error: row.last_error, reason: why } });
	store.remove(row.lane, [row.id]);
}

/**
 * One more failure of `row`: at `DEAD_AFTER_ATTEMPTS` a pi-loops row is a dead letter; a person row
 * never is (design §5), it keeps its error for the page. Otherwise the count, the error and, when
 * the retry backs off, when it may go again are written on the row, and the audit says `failed`.
 * A row that fails has no run: a claim is cleared in the same write, so the attempt is counted once.
 */
async function failRow(store: RequestStore, sinks: EngineSinks, row: Row, why: string, retry: "never" | "backoff" | "now", now: number): Promise<"failed" | "dead"> {
	const attempts = row.attempts + 1;
	if (row.source !== "person" && attempts >= DEAD_AFTER_ATTEMPTS) {
		await deadLetter(store, sinks, { ...row, attempts, last_error: why }, `failed ${attempts} times: ${why}`);
		return "dead";
	}
	store.update(row.lane, row.id, { attempts, last_error: why, ...(retry === "backoff" ? { not_before: stamp(now + backoffFor(attempts)) } : {}), ...(row.run ? { run: undefined } : {}) });
	sinks.audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "failed", sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, attempts, error: why } });
	return "failed";
}

/** The one way a row leaves its queue, the dead letter apart: its audit line, then the removal. */
function leaveRow(store: RequestStore, sinks: EngineSinks, row: Row, exit: Exclude<Exit, "dead">): void {
	// A delivered input row's record is the session file; everything else ends in the audit.
	if (exit !== "delivered" || row.kind !== "input") sinks.audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: AUDIT_STATE[exit], sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, kind: row.kind } });
	store.remove(row.lane, [row.id]);
}

/** The leave/owed part of every fate: its outcome, or undefined for the fates that count an attempt. */
function leaveOrOwed(store: RequestStore, sinks: EngineSinks, row: ClaimedRow, fate: { do: string; exit?: "delivered" | "stopped" | "parked" }): "removed" | "waiting" | undefined {
	if (fate.do === "leave") {
		leaveRow(store, sinks, row, fate.exit ?? "stopped");
		return "removed";
	}
	if (fate.do === "owed") {
		store.update(row.lane, row.id, { run: undefined });
		return "waiting";
	}
	return undefined;
}

export async function applyFate(store: RequestStore, sinks: EngineSinks, row: ClaimedRow, fate: { do: "leave"; exit: "delivered" | "stopped" | "parked" } | { do: "owed" } | { do: "retry"; attempts: number; why: string; wait?: false } | { do: "dead"; attempts: number; why: string }, now: number): Promise<"removed" | "waiting" | "failed" | "dead"> {
	if (fate.do === "leave" || fate.do === "owed") return leaveOrOwed(store, sinks, row, fate)!;
	if (fate.do === "dead") {
		await deadLetter(store, sinks, { ...row, attempts: fate.attempts, last_error: fate.why }, `failed ${fate.attempts} times: ${fate.why}`);
		return "dead";
	}
	store.update(row.lane, row.id, { attempts: fate.attempts, last_error: fate.why, not_before: fate.wait === false ? undefined : stamp(now + backoffFor(fate.attempts)), run: undefined });
	sinks.audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "failed", sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, attempts: fate.attempts, error: fate.why } });
	return "failed";
}

/**
 * The id of the row that asks again after `rowId`. Derived, so a closing that runs twice appends
 * one successor, and a successor that ran meanwhile is found by its prefix and leaves without a
 * second answer.
 */
const successorId = (jobId: string, rowId: string): string => plainRunId(jobId, `after ${rowId}`);

/** What a closing came to: what `settle` decided, the end it read, the job as written, and where the row's id belongs in a `DrainResult`. */
export interface Closed {
	settlement: Settlement;
	end: RunEnd;
	job?: LoopJob;
	outcome: "removed" | "waiting" | "failed" | "dead";
}

/** The interrupted record a run that never wrote one gets, exactly as the ledger shows one. */
function interruptedOf(row: ClaimedRow, jobId: string | undefined, named: { id: string; name?: string; cwd: string } | undefined, now: number): RunRecord {
	return { runId: row.run.id, jobId: jobId ?? (parseLane(row.lane)?.kind === "check" ? row.lane : ""), ...(named?.name ? { jobName: named.name } : {}), stateful: false, cwd: row.payload?.cwd ?? named?.cwd ?? "", pid: row.run.pid, startedAt: row.run.started_at, finishedAt: stamp(now), ok: false, error: INTERRUPTED, findings: 0, droppedFindings: 0, stateUpdated: false, interrupted: true };
}

/** The end a closed run came to: its own when it wrote one, else an interrupted record written now. */
function endOfClosedRun(sinks: EngineSinks, row: ClaimedRow, proof: Proof, jobId: string | undefined, now: number, record?: RunRecord): Closed["end"] {
	const end = proof.ran(row);
	if (end) return end;
	const named = jobId === undefined ? undefined : sinks.ledger.load().find((j) => j.id === jobId);
	const written: RunRecord = record ?? interruptedOf(row, jobId, named, now);
	sinks.ledger.appendRun(written);
	return runEnd(written);
}

/** What the row's fate does to the stores: leave, owe or fail it, and the outcome that is. */
async function applyRowFate(store: RequestStore, sinks: EngineSinks, row: ClaimedRow, fate: Closed["settlement"]["row"], now: number): Promise<Closed["outcome"]> {
	if (fate.do === "leave" || fate.do === "owed") return leaveOrOwed(store, sinks, row, fate)!;
	return await failRow(store, sinks, row, fate.why, "backoff", now);
}

/**
 * The closing of the run that claimed `row`: the one function that takes a claim off a row. Two
 * callers: a drain, for a `close` action (the claim's process is gone, and the caller holds the
 * lane), and the process that ran the run, when it ends there, with or without the lease: the
 * closing writes the run log, `jobs.json` and the queue file, and never the conversation. It has
 * no parameter for how the run ended: it reads that from the run log through `proof`, or from the
 * record it appends, so the row cannot be changed before a record exists. `record` is the record
 * of a run that ended in this process; a drain passes none. The closing is the one writer of a
 * record for a claim.
 *
 * The writes, in order. Each is safe to repeat, and a process that stops after any of them leaves
 * the row with its claim, so the next drain starts again at the first:
 *   1. the record, when none belongs to the claim: `record`, else one that says `interrupted`;
 *   2. the job turned off, when `settle` says so (a repeat keeps the first reason);
 *   3. the successor row, under an id derived from this row's;
 *   4. the row, last: it leaves, or its claim is cleared, with or without an attempt.
 */
export async function closeRun(store: RequestStore, sinks: EngineSinks, row: ClaimedRow, proof: Proof, now: number, record?: RunRecord): Promise<Closed> {
	const jobId = jobOf(row.source);
	const closed = endOfClosedRun(sinks, row, proof, jobId, now, record);
	// Whether the prompt is in the conversation. A run that ended spends its slot either way (the
	// table of `settle`); a run that did not end is delivered only when its prompt is there.
	// A check lane's run counts as written once claimed: its sub-agent may already have acted (posted,
	// deployed, fired a fire-once rule), so a run its process lost is recorded and never asked again, as
	// main lost such a push rather than run it twice.
	const written = parseLane(row.lane)?.kind === "check" || landed(row, proof);
	const named = jobId === undefined ? undefined : sinks.ledger.load().find((j) => j.id === jobId);
	const settlement = settle(named, closed, written, jobId === undefined ? { streak: 0, interrupted: 0 } : sinks.counts(jobId));
	const job = named && settlement.disable ? (await sinks.ledger.disable(named.id, settlement.disable)) ?? named : named;
	const fate = settlement.row;
	if (job && fate.do === "leave" && fate.exit === "delivered" && fate.successor) store.appendIfAbsent(plainJobRow(job, successorId(job.id, row.id), `cron:${job.id}`, "", sinks.self(), now));
	const outcome = await applyRowFate(store, sinks, row, fate, now);
	return { settlement, end: closed, job, outcome };
}

/**
 * Deliver what is queued for `sessionId` through `executor`: every row if it holds the conversation,
 * else only the local rows it produced itself. Read the rows, decide, then apply each action, asking
 * `holds()` again before each one.
 */
export function drain(sessionId: string, store: RequestStore, executor: Executor, now: number, sinks: EngineSinks, opts: DrainOptions = {}): Promise<DrainResult> {
	// One drain of a session at a time in this process: the tick, the bell and a promotion each start
	// one, and two that overlap would hand a row over, or write a dead letter, twice.
	const key = `${store.dir}\0${sessionId}`;
	// `now` is the caller's clock when it asked; the drain may wait behind another, and awaits dead
	// letters of its own. `asked` lets a stamp be written at the moment it is written, in the
	// caller's clock: a message the person typed in the meantime must not prove a row stamped before it.
	const asked = Date.now();
	const next = (draining.get(key) ?? Promise.resolve()).then(() => drainOnce(sessionId, store, executor, now, sinks, opts, asked));
	const settled = next.catch(() => undefined);
	draining.set(key, settled);
	settled
		.then(() => {
			if (draining.get(key) === settled) draining.delete(key);
		})
		.catch(() => undefined); // a map delete cannot reject
	return next;
}
const draining = new Map<string, Promise<unknown>>();

async function drainOnce(sessionId: string, store: RequestStore, executor: Executor, now: number, sinks: EngineSinks, opts: DrainOptions, asked = Date.now()): Promise<DrainResult> {
	/** The caller's clock, read now: `now` plus what has passed since the drain was asked for. */
	const moment = () => now + (Date.now() - asked);
	const out: DrainResult = { delivered: [], removed: [], failed: [], dead: [], waiting: [] };
	const view = executor.view(sessionId);
	// A window that does not hold the conversation (a viewer, one standing aside, a `pi -p` run)
	// still runs what the person typed into it and its own goal's continuations; and the browser
	// page's rows it was rung for, when the holder will not deliver them (`ExecutorView.holderDelivers`).
	const { rows, may } = drainScope(sessionId, store, executor, view);
	const lane = parseLane(sessionId);
	if (!rows.length || !lane) return out;
	const actions = decideDrain(lane.kind, rows, executor.proof(sessionId), sinks.jobs, view, now, opts);
	const failed = async (row: Row, why: string, retry: "never" | "backoff" | "now"): Promise<void> => {
		out.failed.push(row.id);
		if ((await failRow(store, sinks, row, why, retry, now)) === "dead") out.dead.push(row.id);
	};
	const leave = (row: Row, exit: Exclude<Exit, "dead">): void => {
		leaveRow(store, sinks, row, exit);
		out.removed.push(row.id);
	};
	await applyDrainActions(actions, sessionId, store, executor, now, sinks, out, may, moment, failed, leave);
	return out;
}

/** The row an action names, where it names one. */
function actionRow(action: Action): Row | undefined {
	if ("row" in action) return action.row;
	if ("stop" in action) return action.stop;
	return undefined;
}

/** The drain's actions applied in order, the hold asked again before each one: the conversation can be taken while this drains. */
async function applyDrainActions(actions: Action[], sessionId: string, store: RequestStore, executor: Executor, now: number, sinks: EngineSinks, out: DrainResult, may: (row?: Row) => boolean, moment: () => number, failed: (row: Row, why: string, retry: "never" | "backoff" | "now") => Promise<void>, leave: (row: Row, exit: Exclude<Exit, "dead">) => void): Promise<void> {
	apply: for (const action of actions) {
		// Before each one, not once: the conversation can be taken while this drains.
		if (!may(actionRow(action))) break;
		switch (action.do) {
			case "wait":
				out.waiting.push(action.row.id);
				if (action.until !== undefined && (out.retryAt === undefined || action.until < out.retryAt)) out.retryAt = action.until;
				break;
			case "exit":
				await drainExit(action, store, sinks, out, leave);
				break;
			case "close":
				await drainClose(action, store, sinks, executor, sessionId, now, out);
				break;
			case "abort":
				executor.abort();
				break;
			case "abortWhenStarted":
				executor.abortWhenStarted(action.target);
				break;
			case "fail":
				await failed(action.row, action.why, action.retry);
				executor.refused(action.row.id);
				break;
			case "append":
			case "turn": {
				if ((await drainHandOver(action, sessionId, store, executor, out, now, moment, failed)) === "stop") break apply;
				break;
			}
		}
	}
}

/** What this drain may touch: everything when the window holds the conversation; otherwise only its own rows — a window that does not hold (a viewer, one standing aside, a `pi -p` run) still runs what the person typed into it and its own goal's continuations, and the browser page's rows it was rung for when the holder will not deliver them. A stop or a cancel that names one of those rows is this window's too: only its pi holds that row, so only it can take it out (the page's "clear queue" writes a cancel for each input row). */
function drainScope(sessionId: string, store: RequestStore, executor: Executor, view: ExecutorView): { rows: Row[]; may: (row?: Row) => boolean } {
	const own = (row: Row) => view.mine(row) && (isLocal(row) || (row.source === "person" && view.holderDelivers === false));
	const listed = store.list(sessionId);
	const ownIds = new Set(listed.filter(own).map((row) => row.id));
	const ours = (row: Row) => own(row) || ((row.kind === "stop" || row.kind === "cancel") && !!row.target && "id" in row.target && ownIds.has(row.target.id));
	const may = (row?: Row) => executor.holds(sessionId) || (!!row && ours(row));
	return { rows: may() ? listed : listed.filter(ours), may };
}

/** A row leaving the file: dead-lettered when dead, left otherwise. */
async function drainExit(action: Extract<Action, { do: "exit" }>, store: RequestStore, sinks: EngineSinks, out: DrainResult, leave: (row: Row, exit: Exclude<Exit, "dead">) => void): Promise<void> {
	if (action.exit === "dead") {
		await deadLetter(store, sinks, action.row, action.why);
		out.dead.push(action.row.id);
		return;
	}
	leave(action.row, action.exit);
}

/** A claimed row closed: its outcome counted, a dead one failed first. */
async function drainClose(action: Extract<Action, { do: "close" }>, store: RequestStore, sinks: EngineSinks, executor: Executor, sessionId: string, now: number, out: DrainResult): Promise<void> {
	const closed = executor.close
		? await executor.close(action.row, now)
		: await closeRun(store, sinks, action.row, executor.proof(sessionId), now);
	if (closed.outcome === "dead") out.failed.push(action.row.id);
	out[closed.outcome].push(action.row.id);
}

/** One row handed to pi: stamped first under the lock, appended or turned, its delivery counted — or the drain told to stop when the hold or the slots went. Drains overlap (the tick, the bell, a promotion), so the row is asked of the executor again at the moment of handing it over. */
async function drainHandOver(action: Extract<Action, { do: "append" | "turn" }>, sessionId: string, store: RequestStore, executor: Executor, out: DrainResult, now: number, moment: () => number, failed: (row: Row, why: string, retry: "never" | "backoff" | "now") => Promise<void>): Promise<"stop" | undefined> {
	const row = action.row;
	const current = executor.view(sessionId);
	if (current.inFlight.has(row.id) || landed(row, executor.proof(sessionId)) || current.blocked(row) !== undefined) return undefined;
	try {
		// The stamp first, under the lock: what the page shows of a hand-over, and the start of a
		// version 2 row's text proof. A crash between the two leaves a stamped row with no message,
		// handed over again with a new stamp. A stamp that found no row hands nothing over: the row left the file since this drain
		// read it (cancelled, or taken back by the page and sent over rpc), and a turn now would
		// answer it a second time.
		if (action.do === "turn" && !carriesPrefix(row.source) && !store.update(sessionId, row.id, { handed_at: stamp(moment()) })) return undefined;
		const handed = action.do === "append" ? executor.append(row, action.wakeAgent) : executor.turn(row, now);
		// Awaited only when there is something to wait for: a hand-over that is done at once leaves no gap for pi's events.
		const sent = typeof handed === "string" ? handed : await handed;
		// The hold found another holder: nothing was sent, and nothing more of this drain is ours.
		if (sent === "lease-lost") return "stop";
		if (sent === "no-slot") { out.waiting.push(row.id); return "stop"; }
	} catch (err: any) {
		// One attempt, not two: the row is read again, and a row that has a claim now is not
		// failed here. Its closing counts the attempt, once.
		const queued = store.list(sessionId).find((r) => r.id === row.id);
		if (queued && !queued.run) await failed(queued, redact(errorText(err)), "backoff");
		return undefined;
	}
	out.delivered.push(row.id);
	// Written into the conversation already (an idle window, the background process): gone now.
	// Otherwise pi holds it as a follow-up and the next drain finds it in the file, or not.
	// A row that a run has claimed leaves through its closing only.
	if (landed(row, executor.proof(sessionId)) && store.removeIf(sessionId, row.id, (r) => !r.run).outcome === "removed") out.removed.push(row.id);
	return undefined;
}

/**
 * Every row of a session that can never take them (its file is gone): a pi-loops input becomes a
 * dead letter, in the same order as a failed row (the finding, the audit line, the removal). A stop
 * or a cancel has nothing to tell anyone, and a person's message never goes to the inbox (design
 * §5: the page is where it is answered or given back), so those are audited `stale` and removed,
 * with no finding.
 */
export async function bury(sessionId: ConversationId, store: RequestStore, sinks: EngineSinks, why: string): Promise<string[]> {
	const ids: string[] = [];
	for (const row of store.list(sessionId)) {
		// Left for the answer protocol's deleted-conversation case: the finding, not this row, holds the answer.
		if (isAnswerRow(row)) continue;
		if (row.kind === "input" && row.source !== "person" && row.source !== "answer") await deadLetter(store, sinks, row, why);
		else {
			sinks.audit.appendAudit({ cwd: "", type: "request", traceId: row.id, state: AUDIT_STATE.stale, sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, kind: row.kind, reason: why } });
			store.remove(sessionId, [row.id]);
		}
		ids.push(row.id);
	}
	return ids;
}
