/**
 * What must hold after every step of a schedule, each as a named function that returns what it
 * found broken. They read the queue files, the inbox, the audit, the conversation and what the
 * simulated pi was handed and wrote (world.ts); none of them asks `decideDrain` what it would do.
 * The rules they hold the engine to are written here as the design states them (three failures make
 * a dead letter; which exit a row may take), so a change to the engine's own constants is a change
 * these checks see.
 */
import { findingId } from "../../src/protocol.ts";
import { type InboxEntry } from "../../src/inbox.ts";
import type { Row } from "../../src/requests.ts";
import { type Conversation, type Copy, type Removal, type World, answered, countsFor, everyProcess, failedHandOvers, held, label, who } from "./world.ts";

/** Failures of one row before it is a dead letter (docs/design.md), stated apart from the engine's constant on purpose. */
const DEAD_AT = 3;

export interface Violation {
	invariant: string;
	message: string;
}

/** What the checks remember from one step to the next. */
interface Memory {
	/** The rows in the queues after the last step: `<conversation> <id>` to the row's name. */
	queued: Map<string, string>;
	/** The findings and audit lines already counted for an earlier exit of the same row id. */
	spent: Map<string, { dead: number; audited: number }>;
	/** Rows that left by a named exit at least once. */
	exited: Set<string>;
	/** Each finding as it was last read (I7). */
	findings: FindingMemory;
	/** Hand-overs of a row that has left its queue since: what a stop asked of them is over. */
	released: Set<Copy>;
}

/** How often each exit was taken and how many rows were handed over, for the test's summary: a schedule that exercises nothing proves nothing. */
export interface Coverage {
	exits: Record<string, number>;
	handOvers: number;
	/** Turns handed to a pi that still held another turn unwritten: one it kept after a stop, or one past the grace (see `oneTurnFromTheHolder`). */
	turnsBesideATurn: number;
	decisions: number;
	/** The person's own page messages pi wrote with no mark, in words another extension changed (`Copy.markLess`): the row goes back to the page, the design's one cost of not knowing. */
	markLess: number;
	/** Tool calls asked about in turns that a turn row's custom message started: the cap check proves nothing without them. */
	cappedCalls: number;
}

type Queues = ReadonlyMap<string, Row[]>;
/** `end`: the schedule is over, the restart that ends it included. */
type Invariant = (world: World, memory: Memory, queues: Queues, coverage: Coverage, end: boolean) => string[];

const keyOf = (sessionId: string, id: string): string => `${sessionId} ${id}`;
const conversationOf = (world: World, sessionId: string): Conversation => world.conversations.find((c) => c.id === sessionId)!;

/**
 * I2. A row leaves its queue only by a named exit, and the trace of that exit is there before the
 * row goes: delivered (pi wrote the row), dead (a finding carries its id, and a `dead` audit line), or
 * cancelled, stale, refused, job-removed, done (an audit line). Each exit is also one the row could
 * take: only a stop or a cancel is `done`; `stale` is theirs too, a goal's continuation's once the
 * goal is over, and a person's message's when its conversation is gone; `cancelled` needs a stop or
 * a cancel that named the row, and a turn pi does not hold already (a stop aborts that one as it
 * starts); `job-removed` a job that is gone; `refused` a mode that is not the source's, and such a
 * row is never delivered.
 *
 * `delivered` needs a message pi wrote that counts for that row (world.ts `deliveredBy`, `countsFor`).
 */
function namedExit(world: World, memory: Memory, queues: Queues, coverage: Coverage): string[] {
	const out: string[] = [];
	const removed = new Set<string>();
	for (const gone of world.facts.removals) {
		const { row } = gone;
		const key = keyOf(row.lane, row.id);
		const name = label(world, row.id);
		removed.add(key);
		const spent = memory.spent.get(key) ?? { dead: 0, audited: 0 };
		if (gone.delivered) gone.exit = "delivered";
		// A dead letter: a finding carries the row's id, and the audit has a `dead` line this exit wrote.
		// The finding is filed once for a row id (`Inbox.fileOnce`), so a row that is queued again
		// under the same id and dies again has the one finding and a second line.
		else if (gone.findings > 0 && gone.dead > spent.dead) gone.exit = "dead";
		else if (gone.audited.length > spent.audited) gone.exit = gone.audited[0];
		memory.spent.set(key, { dead: gone.dead, audited: gone.audited.length });
		if (gone.exit === undefined) {
			out.push(`${name} left the queue of ${row.lane} with nothing to account for it: pi wrote no message for it, no finding carries its id, no audit line names it`);
			continue;
		}
		accountExit(world, memory, coverage, gone, row, key);
		const why = notItsExit(world, gone, gone.exit);
		if (why) out.push(`${name} left the queue of ${row.lane} as ${gone.exit}, but ${why}`);
	}
	goneUnremoved(world, memory, queues, removed, out);
	memory.queued = queuedNow(world, queues);
	return out;
}

/** The row's exit is accounted: its key is exited, its copies released, its coverage counted. */
function accountExit(world: World, memory: Memory, coverage: Coverage, gone: Removal, row: Removal["row"], key: string): void {
	memory.exited.add(key);
	for (const copy of world.copies) if (copy.sessionId === row.lane && copy.rowId === row.id) memory.released.add(copy);
	coverage.exits[gone.exit!] = (coverage.exits[gone.exit!] ?? 0) + 1;
}

/** The rows in their queues now, by key. */
function queuedNow(world: World, queues: Queues): Map<string, string> {
	const now = new Map<string, string>();
	for (const [sessionId, rows] of queues) for (const row of rows) now.set(keyOf(sessionId, row.id), label(world, row.id));
	return now;
}

/** A row that was queued and neither is nor was removed is gone with nothing to account for it. */
function goneUnremoved(world: World, memory: Memory, queues: Queues, removed: Set<string>, out: string[]): void {
	const now = queuedNow(world, queues);
	for (const [key, name] of memory.queued) if (!now.has(key) && !removed.has(key)) out.push(`${name} is gone from its queue (${key.split(" ")[0]}) and nothing removed it`);
}

/** Why `exit` is not one `gone.row` could take, or undefined when it is: one check per exit the audit writes. */
const NOT_EXIT: ReadonlyMap<string, (world: World, gone: Removal, input: boolean) => string | undefined> = new Map([
	["delivered", (world, gone) => (world.tampered.has(gone.row.id) ? "its mode was widened in the file: such a row is refused, never run" : undefined)],
	["dead", (_world, gone, input) => (input && gone.row.source !== "person" ? undefined : "only a pi-loops input becomes a dead letter")],
	["done", (_world, _gone, input) => (input ? "an input is done only by its proof in the conversation" : undefined)],
	["cancelled", (world, gone, input) => {
		if (gone.heldByRemover) return "the pi of the process that removed it holds its turn and will run it";
		return input && world.targeted.has(gone.row.id) ? undefined : "no stop and no cancel named it";
	}],
	["job-removed", (world, gone) => (gone.row.source.startsWith("cron:") && !world.jobs.get(gone.row.source.slice("cron:".length))?.exists ? undefined : "its job is there")],
	["refused", (world, gone) => (world.tampered.has(gone.row.id) ? undefined : "its mode is the one its source gets")],
	["stale", (world, gone, input) => {
		if (!input) return undefined;
		if (gone.row.source === "goal" && !conversationOf(world, gone.row.lane).goalActive) return undefined;
		if (gone.row.source === "person" && gone.buried) return undefined;
		return "it is an input its conversation is still owed";
	}],
]);

function notItsExit(world: World, gone: Removal, exit: string): string | undefined {
	const input = gone.row.kind === "input";
	const check = NOT_EXIT.get(exit);
	if (!check) return `the audit knows no exit called ${exit}`;
	return check(world, gone, input);
}

/**
 * I3. Only the holder hands a row over, except a row the process produced itself (what a person
 * typed into that window, its goal's continuation: design O2), which nobody else hands over while
 * that window lives. And one turn at a time: never to a pi that runs a turn, never two in one drain.
 *
 * "At most one turn in flight" would be stronger than the engine: a turn the page's pi kept after
 * a stop leaves pi idle, and the next turn row is what starts the run that writes it. A later drain
 * hands pi a second turn beside it. That is counted (`Coverage.turnsBesideATurn`), not failed.
 */
function oneTurnFromTheHolder(world: World, _memory: Memory, _queues: Queues, coverage: Coverage): string[] {
	const out: string[] = [];
	const turnsOf = new Map<number, number>();
	for (const h of world.facts.handOvers) {
		const name = label(world, h.row.id);
		coverage.handOvers++;
		const own = h.row.created_by.pid === h.process.pid;
		if (!h.holds && !own) out.push(`${who(h.process)} handed ${name} over, and it neither holds the conversation nor produced the row`);
		if (h.producerRunsIt && !own) out.push(`${who(h.process)} handed ${name} over, a row of a window that is alive and runs it itself`);
		if (h.wake !== "turn") continue;
		turnsOf.set(h.drain, (turnsOf.get(h.drain) ?? 0) + 1);
		if (h.piRunning) out.push(`${who(h.process)} handed the turn ${name} to a pi that was running a turn`);
		if (h.turnsHeld > h.textTurnsHeld) coverage.turnsBesideATurn++;
	}
	for (const turns of turnsOf.values()) if (turns > 1) out.push(`one drain handed ${turns} turns to pi`);
	return out;
}

/**
 * The mark of a row is on its own row's message, or on one with the very same words, and on nothing
 * else: a mark on another row's message would remove the wrong row.
 */
function markOnItsOwnMessage(world: World): string[] {
	return world.copies.filter((copy) => copy.state === "written" && copy.markedAs !== undefined && countsFor(world, copy) !== copy.markedAs).map((copy) => `pi wrote ${label(world, copy.rowId)} into ${copy.sessionId}, and its entry carries the mark of ${label(world, copy.markedAs!)}, which has other words`);
}

/**
 * I3: an idle pi gets one prompt of ours at a time, from every source (src/engine.ts: a turn handed
 * to an idle pi that no run has taken up has the lane). Not counted: a prompt a stop or a cancel
 * named (pi will abort it as it starts), and a person's user message past the grace (a tick may call
 * it refused). A custom message has the lane until its run starts, however long that takes, for as
 * long as its row is in the queue.
 */
function noTurnBesideAnUnstartedTurn(world: World): string[] {
	return world.facts.handOvers.filter((h) => h.wake === "turn" && h.pendingTurnsHeld > 0).map((h) => `${who(h.process)} handed the turn ${label(world, h.row.id)} to an idle pi that still held a prompt of ours it had not started`);
}

/**
 * A tool call in a turn that a turn row's custom message started is decided with that row's cap, in
 * every world: the row's id, and the mode its source gets, attended only where the window was vouched
 * for the row. Never the person's, and never no cap at all, whatever another extension did to the
 * user messages around it. The same holds for a call after another extension's user message that pi
 * wrote behind that turn, when the person sent nothing between the two.
 */
function capIsTheRows(world: World, _memory: Memory, _queues: Queues, coverage: Coverage): string[] {
	const out: string[] = [];
	coverage.cappedCalls += world.facts.toolCalls.length;
	for (const call of world.facts.toolCalls) {
		const row = `${label(world, call.copy.rowId)}${call.after ? `, after ${call.after} behind it,` : ""}`;
		const cap = call.decidedWith;
		// The clock's prompt is unattended wherever it runs; any other turn row is attended only in the window that vouches for it.
		const mode = call.vouched && !call.copy.source.startsWith("cron:") ? "attended" : "unattended";
		if (cap?.kind !== "row") out.push(`a tool call in the turn ${row} started in ${who(call.process)} was decided with ${cap ? "the person's cap" : "no cap"}`);
		else if (cap.id !== call.copy.rowId) out.push(`a tool call in the turn ${row} started in ${who(call.process)} was decided with the cap of ${label(world, cap.id)}`);
		else if (cap.mode !== mode) out.push(`a tool call in the turn ${row} started in ${who(call.process)} was decided as ${cap.mode}, and the row is ${mode} there`);
	}
	return out;
}

/** A custom message of ours is written with the mark of its own row, in every world: no extension sees it to change it. */
function customKeepsItsMark(world: World): string[] {
	return world.facts.written.filter((copy) => copy.custom && copy.markedAs !== copy.rowId).map((copy) => `pi wrote ${label(world, copy.rowId)} into ${copy.sessionId} as a custom message, and its entry carries ${copy.markedAs === undefined ? "no mark" : `the mark of ${label(world, copy.markedAs)}`}`);
}

/**
 * A message the window aborted as pi began it answered nothing (`answered`). It may prove the row it
 * was handed for, so that the row is not offered again, and nothing else: not a row of the same id
 * queued after it (the clock's slot queued again after a stop, a goal's continuation with the same id).
 */
function abortedProvesNoLaterRow(world: World): string[] {
	const out: string[] = [];
	// What earlier removals of the same row id left in the audit: an exit that adds a line or a dead
	// letter of its own (a job removed, a cancel) is that exit, not a delivery, whatever pi wrote for the id before.
	const before = new Map<string, { audited: number; dead: number }>();
	for (const gone of world.facts.removals) {
		const key = keyOf(gone.row.lane, gone.row.id);
		const was = before.get(key) ?? { audited: 0, dead: 0 };
		before.set(key, { audited: gone.audited.length, dead: gone.dead });
		if (!gone.delivered || gone.row.kind !== "input" || gone.audited.length > was.audited || gone.dead > was.dead) continue;
		if (world.copies.some((copy) => copy.sessionId === gone.row.lane && copy.state === "written" && countsFor(world, copy) === gone.row.id && (answered(copy) || copy.handedAt >= Date.parse(gone.row.created_at)))) continue;
		out.push(`${label(world, gone.row.id)} left the queue of ${gone.row.lane} as delivered, proved only by a message the window aborted for an earlier row of the same id`);
	}
	return out;
}

/**
 * I6, the part that holds at every step: a row pi was handed and has not written is still in its
 * queue file (or left it by a named exit, as a cancel from the holder can make it), so killing the
 * process loses nothing the files do not say; and a row is in its queue when it is handed over.
 * The other part is done, not argued: every schedule ends with every process killed and started
 * again (schedule.ts, `AFTER_RESTART`).
 */
function heldIsStillOwed(world: World, memory: Memory): string[] {
	const out: string[] = world.facts.handOvers.filter((h) => !h.queued).map((h) => `${who(h.process)} handed ${label(world, h.row.id)} over, and the row is not in its queue`);
	for (const proc of everyProcess(world)) {
		for (const copy of held(proc)) {
			const key = keyOf(copy.sessionId, copy.rowId);
			if (!memory.queued.has(key) && !memory.exited.has(key)) out.push(`${who(proc)}'s pi holds ${label(world, copy.rowId)} unwritten, and the row is in no queue and left by no exit: only that process's memory knows it`);
		}
	}
	return out;
}

/**
 * Where a finding stands, as I7 reads it: its status and, once it is claimed, the state of its answer,
 * or who claimed it when it has none (`cli`: a yes from the command line; `0.24.2`: a claim an older
 * version wrote, with no surface named; `none`: a claim from a person's surface with no answer).
 */
export type Standing = "new" | "dismissed" | `claimed:${"pending" | "started" | "done" | "unfinished" | "not_run" | "unreadable" | "cli" | "0.24.2" | "none"}`;

export function standingOf(entry: InboxEntry): Standing {
	if (entry.status !== "claimed") return entry.status;
	const state = entry.answer?.state;
	if (state !== undefined) return `claimed:${state}`;
	return entry.answered_by === "cli" ? "claimed:cli" : entry.answered_by === undefined ? "claimed:0.24.2" : "claimed:none";
}

/**
 * The arrows of the answer protocol, stated here and not imported from src/ask.ts. A person decides a
 * `new` finding once (a yes that queues, a yes with nowhere to run, a yes from the command line, a
 * no). An answer goes `pending` to `started` or `not_run`, `started` to `done` or `unfinished`. A
 * finding goes back to `new` only by a cancel of a `pending` answer (V1) or by the conversion of an
 * older version's claim (K2): never from `started` or a final state.
 */
const ARROWS: Readonly<Record<Standing, readonly Standing[]>> = {
	new: ["dismissed", "claimed:pending", "claimed:not_run", "claimed:cli"],
	"claimed:pending": ["claimed:started", "claimed:not_run", "new"],
	"claimed:started": ["claimed:done", "claimed:unfinished"],
	"claimed:0.24.2": ["new"],
	dismissed: [],
	"claimed:done": [],
	"claimed:unfinished": [],
	"claimed:not_run": [],
	"claimed:unreadable": [],
	"claimed:cli": [],
	"claimed:none": [],
};

/** Every standing a finding may reach from `from` in one step of a schedule, which can make several moves. */
function reachable(from: Standing): Set<Standing> {
	const out = new Set<Standing>();
	const next = [...ARROWS[from]];
	while (next.length) {
		const to = next.pop()!;
		if (out.has(to)) continue;
		out.add(to);
		next.push(...ARROWS[to]);
	}
	return out;
}

/** The news a final state stands beside, written in the same rewrite: an unfinished answer's outcome, a yes that was not run. A done answer has none. */
const NEWS: Partial<Record<Standing, "outcome" | "not-run">> = { "claimed:unfinished": "outcome", "claimed:not_run": "not-run" };
const newsId = (id: string, what: "outcome" | "not-run"): string => findingId(`${id} | ${what}`);

/** What I7 remembers of the inbox: each finding as it was last read, and every id it ever read. */
export interface FindingMemory {
	last: Map<string, InboxEntry>;
	seen: Set<string>;
}
export const findingMemory = (): FindingMemory => ({ last: new Map(), seen: new Set() });

/**
 * I7, over one read of the inbox. A finding moves only along `ARROWS`, so it is decided once per
 * answer. A final state stands beside its news, in every read, and never beside the news of another
 * final state. Each id is in the inbox once. `exempt` names findings a hand edit changed: the step
 * that edited one tells the memory (`remember`), and none of these checks reads it. Returns what is
 * broken, and the findings the inbox no longer holds, as they were last read: whether one may go is
 * the caller's (only a rotation of the inbox takes one away).
 */
export function decidedOnceOver(memory: FindingMemory, entries: readonly InboxEntry[], exempt: (id: string) => boolean = () => false): { broken: string[]; gone: InboxEntry[] } {
	const broken: string[] = [];
	const ids = new Set<string>();
	for (const entry of entries) {
		if (ids.has(entry.id)) broken.push(`the inbox holds ${entry.id} twice`);
		ids.add(entry.id);
		memory.seen.add(entry.id);
	}
	for (const entry of entries) {
		const was = memory.last.get(entry.id);
		memory.last.set(entry.id, entry);
		if (exempt(entry.id)) continue;
		const now = standingOf(entry);
		if (was !== undefined && standingOf(was) !== now && !reachable(standingOf(was)).has(now)) broken.push(`${entry.id} went from ${standingOf(was)} to ${now}`);
		for (const what of ["outcome", "not-run"] as const) {
			const filed = memory.seen.has(newsId(entry.id, what));
			if (NEWS[now] === what && !filed) broken.push(`${entry.id} is ${now} and its news ${what} was never filed`);
			if (NEWS[now] !== what && filed && now !== "new" && now !== "dismissed") broken.push(`${entry.id} is ${now} beside the news ${what} of another state`);
		}
	}
	const gone = [...memory.last.values()].filter((entry) => !ids.has(entry.id));
	for (const entry of gone) memory.last.delete(entry.id);
	return { broken, gone };
}

/** A finding a hand edit changed: I7 takes it as it is now, with no arrow to check. */
export function remember(memory: FindingMemory, entry: InboxEntry): void {
	memory.last.set(entry.id, entry);
	memory.seen.add(entry.id);
}

/**
 * I7. A finding is decided once per answer (`decidedOnceOver`), and no finding leaves the inbox: this
 * world never rotates it. Two decisions at once on a `new` finding give one `ok`.
 */
function decidedOnce(world: World, memory: Memory, queues: Queues, coverage: Coverage): string[] {
	const { broken: out, gone } = decidedOnceOver(memory.findings, world.inbox.list());
	for (const entry of gone) out.push(`${entry.id} is gone from the inbox`);
	for (const decided of world.facts.decided) {
		coverage.decisions++;
		const expected = decided.was === "new" ? 1 : 0;
		if (decided.ok !== expected) out.push(`two decisions at once on a ${decided.was} finding gave ${decided.ok} ok, not ${expected}`);
	}
	return out;
}

/**
 * A stop and a cancel do what they name. When one leaves the queue, the row it named is not left
 * queued and undelivered, unless a pi was handed that row's turn already: then a cancel does
 * nothing, and a stop has the turn aborted as it starts. A stop that named the turn pi is running
 * (by its row, or as "the turn running now" when that turn began before the stop was asked for)
 * has asked pi to abort it. Afterwards the named turn, when pi begins it, is aborted there; and one
 * pi dropped instead (Esc) leaves as cancelled at that window's next drain, never offered again.
 *
 * Which turn pi runs or begins is asked for a custom message only, which names its row: the window
 * knows the person's own page message by its words, which two rows can share. And a turn pi kept
 * queued behind an aborted turn is left out (the page's pi does that): pi still holds it, and runs it later.
 */
function removalsAbortTheirTurn(world: World): string[] {
	const out: string[] = [];
	for (const { row, named, removerPi: pi } of world.facts.removals) {
		const left = removalLeavesQueue(world, row, named);
		if (left) out.push(left);
		const missed = stopMissedAbort(world, row, pi);
		if (missed) out.push(missed);
	}
	return out;
}

/** A turn a stop named while pi held it unstarted never begins without an abort. */
function stopNamedTurnsDoNotRun(world: World): string[] {
	const out: string[] = [];
	// Two hand-overs of one row with the same words (the row queued again after a cancel took it out)
	// cannot be told apart: the stop holds when the other one, still held or written since, is the one aborted.
	const swapped = (copy: Copy): boolean => world.copies.some((other) => other !== copy && other.sessionId === copy.sessionId && other.text === copy.text && !other.stopNamed && (other.state === "held" || other.abortedAtStart));
	for (const copy of world.facts.written) {
		// What the person sent from the editor is their own message: that a stopped prompt can be in it is the editor's defect (`stoppedRanFromTheEditor`).
		if (copy.stopNamed && copy.wake === "turn" && !copy.fromTheEditor && !copy.provedByText && copy.gaveUp !== "stop" && !copy.abortedAtStart && !swapped(copy)) out.push(`pi began the turn ${label(world, copy.rowId)}, which a stop had named while pi held it unstarted, and was not asked to abort it`);
	}
	return out;
}

/** A copy pi dropped after a stop named it leaves as cancelled at that window's next drain. */
function droppedLeaveAsCancelled(world: World, memory: Memory): string[] {
	const out: string[] = [];
	for (const copy of world.copies) {
		if (!copy.stopNamed || copy.state !== "dropped" || copy.gaveUp || memory.released.has(copy) || !world.facts.drained.includes(copy.process)) continue;
		out.push(`${label(world, copy.rowId)} is still queued after ${who(copy.process)} drained: a stop named it, pi dropped it, and it was to leave as cancelled`);
	}
	return out;
}

/** The removal's row is gone while a row it named stays queued with no pi holding its turn. */
function removalLeavesQueue(world: World, row: World["facts"]["removals"][number]["row"], named: World["facts"]["removals"][number]["named"]): string | undefined {
	const target = row.target;
	if (row.kind === "input" || !target) return undefined;
	// A row the page cleared out of pi's queue has a check of its own (`clearedDoesNotComeBack`).
	if (!(named?.queued && !named.inFlight && "id" in target && !clearedOutOfPi(world, row.lane, target.id))) return undefined;
	return `${label(world, row.id)} left the queue, and ${label(world, target.id)}, which it named, is still queued with no pi holding its turn`;
}

/** A stop that names the turn pi is running reaches it as an abort. */
function stopMissedAbort(world: World, row: World["facts"]["removals"][number]["row"], pi: World["facts"]["removals"][number]["removerPi"]): string | undefined {
	const target = row.target;
	if (row.kind === "input" || !target) return undefined;
	if (row.kind !== "stop" || !pi?.running || pi.aborted) return undefined;
	// A run the window could not place (`Copy.markLess`) is not known as the row's: a stop that names the row by its id cannot reach it.
	const unplaced = "id" in target && world.copies.some((copy) => copy.rowId === target.id && copy.markLess);
	const runs = "id" in target ? pi.turnOf === target.id && !unplaced : pi.startedAt !== undefined && pi.startedAt < Date.parse(target.started_before);
	if (!runs) return undefined;
	return `${label(world, row.id)} named the turn pi was running, and pi was not asked to abort it`;
}

/** A stop or cancel that names a turn pi runs is asked to abort it; a queued name leaves with its pi. */
function stopsAndCancelsWork(world: World, memory: Memory): string[] {
	return [...removalsAbortTheirTurn(world), ...stopNamedTurnsDoNotRun(world), ...droppedLeaveAsCancelled(world, memory)];
}

/**
 * I8. `attempts` counts failed hand-overs and nothing else: a hand-over that threw, one pi dropped
 * or refused, a turn pi left unstarted past the grace. A row that failed is not handed over again
 * before its backoff ends. A queued row never carries three; a row is a dead letter for failing
 * only at the third, unless it could never be delivered (written without its prefix) or its
 * conversation is gone. That the dead letter is written before the row is
 * removed is I2: the finding is looked for at the instant of the removal.
 */
function attemptsCountFailures(world: World, _memory: Memory, queues: Queues): string[] {
	const out: string[] = [];
	for (const rows of queues.values()) {
		for (const row of rows) {
			const failures = failedHandOvers(world, row.id);
			if (row.attempts > failures) out.push(`${label(world, row.id)} counts ${row.attempts} attempts after ${failures} failed hand-overs`);
			if (row.attempts >= DEAD_AT && row.source !== "person") out.push(`${label(world, row.id)} is still queued with ${row.attempts} attempts: a row is dead at ${DEAD_AT}`);
		}
	}
	for (const h of world.facts.handOvers) {
		if (h.row.not_before !== undefined && Date.parse(h.row.not_before) > world.clock) out.push(`${label(world, h.row.id)} was handed over before its backoff ended (${h.row.not_before})`);
	}
	for (const gone of world.facts.removals) {
		if (gone.exit !== "dead" || gone.buried || world.malformed.has(gone.row.id) || gone.failures >= DEAD_AT) continue;
		out.push(`${label(world, gone.row.id)} became a dead letter after ${gone.failures} failed hand-overs: a row is dead at ${DEAD_AT}`);
	}
	return out;
}

/** Whether the page cleared row `id` of `sessionId` out of pi's queue (`clearQueue`). */
const clearedOutOfPi = (world: World, sessionId: string, id: string): boolean => world.cleared.some((copy) => copy.sessionId === sessionId && copy.rowId === id);

/**
 * The page's "clear queue" reaches what pi had queued. Its cancel names the row, and pi lets go of
 * the prompt at the same moment. So when that cancel leaves the queue, the row is not left queued,
 * and the row is not handed over again: the person cleared it.
 */
function clearedDoesNotComeBack(world: World): string[] {
	const out: string[] = [];
	for (const { row, named } of world.facts.removals) {
		const target = row.target;
		if (row.kind !== "cancel" || !target || !("id" in target) || !clearedOutOfPi(world, row.lane, target.id)) continue;
		if (named?.queued && !named.inFlight) out.push(`${label(world, row.id)} left the queue, and ${label(world, target.id)}, which the page cleared out of pi's queue with it, is still queued`);
	}
	for (const h of world.facts.handOvers) {
		if (world.cleared.some((copy) => copy.sessionId === h.process.conversation.id && copy.rowId === h.row.id && !world.clearedLeft.has(copy))) out.push(`${label(world, h.row.id)} was handed over again after the page had cleared it out of pi's queue`);
	}
	return out;
}

/**
 * The count of failed hand-overs is what bounds how often a prompt of ours runs (src/engine.ts:
 * "without the count, a prompt an extension rewrites on every turn would run for ever"). So one
 * process's pi writes one pi-loops row at most `DEAD_AT` times, in a rewriting world as in any
 * other, a person's row included. Left out: a hand-over the engine had given up (a late send, which
 * the checks on second deliveries hold), and what the person sent from the editor.
 */
function writesAreBounded(world: World): string[] {
	const out: string[] = [];
	const counted = (copy: Copy): boolean => copy.state === "written" && !copy.fromTheEditor && !copy.gaveUp;
	for (const first of new Set(world.facts.written.filter(counted))) {
		const times = world.copies.filter((copy) => counted(copy) && copy.rowId === first.rowId && copy.sessionId === first.sessionId && copy.process === first.process).length;
		if (times > DEAD_AT) out.push(`the pi of ${who(first.process)} wrote ${label(world, first.rowId)} ${times} times: a row that failed ${DEAD_AT} times is a dead letter`);
	}
	return out;
}

/**
 * What the person typed into a terminal's editor and has not sent is still in it: a stop puts
 * nothing of ours there (a terminal hands no user message), so the window never touches the editor.
 */
function typedStaysInTheEditor(world: World): string[] {
	const out: string[] = [];
	for (const proc of everyProcess(world)) {
		if (!proc.alive) continue;
		for (const words of proc.pi.editor.typed) if (!proc.pi.editor.text.includes(words)) out.push(`the person typed "${words}" into the editor of ${who(proc)} and did not send it, and it is no longer there`);
	}
	return out;
}

/** Why a message pi wrote may be a second delivery of its row. */
type Excuse = "stop" | "lease" | "editor" | "a mark less";
/** The one the design accepts (see `deliveredOnce`); each of the others has a check of its own (`KNOWN_SECOND_DELIVERIES`). */
const ACCEPTED: readonly Excuse[] = ["a mark less"];

/**
 * A person's message pi refused is never offered again, and no grace judges a custom message
 * refused, so nothing excuses a second delivery after a refusal. The editor and a lost lease first:
 * either alone delivers a second time. Then a mark the person's own page message did not get.
 */
const excuseOf = (copy: Copy): Excuse | undefined => (copy.fromTheEditor ? "editor" : copy.gaveUp === "lease" ? "lease" : copy.markLess ? "a mark less" : copy.gaveUp === "stop" ? "stop" : undefined);

/** The rows pi wrote in this step that are now written more often than once plus their excused late sends. */
function writtenTooOften(world: World, excused: readonly Excuse[], coverage?: Coverage): string[] {
	const out: string[] = [];
	// A message counts for the row whose mark it carries, when that row has the very same words (`countsFor`).
	const rows = new Map(world.facts.written.map((copy) => [keyOf(copy.sessionId, countsFor(world, copy)), { sessionId: copy.sessionId, rowId: countsFor(world, copy) }]));
	for (const [key, { sessionId, rowId }] of rows) {
		const written = world.copies.filter((copy) => answered(copy) && keyOf(copy.sessionId, countsFor(world, copy)) === key);
		const late = written.filter((copy) => excused.includes(excuseOf(copy)!));
		if (written.length > 1 + late.length) out.push(`pi wrote ${label(world, rowId)} into ${sessionId} ${written.length} times (${written.map((copy) => `${who(copy.process)}${copy.fromTheEditor ? ", sent by the person from the editor" : copy.gaveUp ? `, given up: ${copy.gaveUp}` : ""}`).join("; ")})`);
		if (coverage) coverage.markLess += world.facts.written.filter((copy) => copy.markLess && keyOf(copy.sessionId, copy.rowId) === key).length;
	}
	return out;
}

/**
 * Delivered once per proof. A row is never handed over once pi has written it, and a person's
 * message pi refused is never handed over again (docs/design.md decision 23: "A person row gets
 * `last_error` and is never handed over again"). Pi writes a row once. A turn row's custom message
 * is never judged refused, so none is offered again while pi may still send the first. The design
 * accepts one second delivery: the person's own page message that pi wrote in words another
 * extension changed has no mark (`Copy.markLess`), so it goes back to the page when its run
 * settles, and a holder that starts after its process died before that hands it over again. The
 * classes of second delivery an older engine had are excused here and checked one by one, each by
 * a check of its own (`KNOWN_SECOND_DELIVERIES`), so a failure names its class.
 *
 * The brief expected two deliveries "when a crash fell between pi's write and the removal". The
 * simulation finds one: the proof is in the conversation and the next process removes the row by
 * it. That says little about the real engine, because here every process sees a write at once; a
 * second real pi reads its own copy of the conversation, which need not show what the first wrote.
 */
function deliveredOnce(world: World, _memory: Memory, _queues: Queues, coverage: Coverage): string[] {
	const out = writtenTooOften(world, [...ACCEPTED, ...Object.values(KNOWN_SECOND_DELIVERIES)], coverage);
	for (const h of world.facts.handOvers) {
		if (h.written) out.push(`${label(world, h.row.id)} was handed over after pi had written it`);
		if (h.row.source === "person" && h.row.last_error !== undefined) out.push(`${label(world, h.row.id)}, a person's message pi refused (${h.row.last_error}), was handed over again`);
	}
	return out;
}

/** The second deliveries an older engine made that the design does not accept, by the name of the check that fails on each. */
const KNOWN_SECOND_DELIVERIES: Readonly<Record<string, Excuse>> = {
	"a row is delivered once when the lease moves while pi holds its turn unstarted": "lease",
	"a row is delivered once after a stop in the page's pi": "stop",
	"a row is delivered once when the person sends what a stop put into the editor": "editor",
};

/** A third face of the editor's defect: a prompt that a stop named, dropped into the editor by Esc, runs when the person sends the editor. */
const stoppedRanFromTheEditor = (world: World): string[] => world.facts.written.filter((copy) => copy.fromTheEditor && copy.stopNamed).map((copy) => `${label(world, copy.rowId)}, which a stop had named, ran when the person sent the editor's text`);

/** The other half of the editor's defect: a row handed over again after the person sent its text from the editor. */
const handedOverAfterTheEditor = (world: World): string[] => world.facts.handOvers.filter((h) => h.sentFromTheEditor && !h.written).map((h) => `${label(world, h.row.id)} was handed over after the person had sent it from the editor`);

/**
 * A check today's engine fails, by name: the defect of src/ the simulation found, which this change
 * does not fix, and a seed that showed it when it was found. Such a check does not fail a schedule
 * (unless `createChecker` is told to enforce it); what it finds is reported beside, and
 * test/sim.test.ts shows it under `todo` on the first seed of its run that breaks it, or on this one.
 */
export const KNOWN: Readonly<Record<string, { defect: string; seed: number }>> = {};

export const INVARIANTS: ReadonlyArray<readonly [string, Invariant]> = [
	["I2 a row leaves its queue only by a named exit", namedExit],
	["I3 one turn at a time, handed over by the holder", oneTurnFromTheHolder],
	["I3 no turn beside a turn an idle pi holds unstarted", noTurnBesideAnUnstartedTurn],
	["a mark is on its own row's message", markOnItsOwnMessage],
	["a tool call in a turn a pi-loops custom message started is decided with that row's cap", capIsTheRows],
	["a pi-loops custom message keeps its mark", customKeepsItsMark],
	["an aborted message proves no row of the same id queued after it", abortedProvesNoLaterRow],
	["I6 what pi holds unwritten is still owed on disk", heldIsStillOwed],
	["I7 a finding is decided once per answer", decidedOnce],
	["a stop and a cancel do what they name", stopsAndCancelsWork],
	["what the person typed stays in the editor until they send it", typedStaysInTheEditor],
	["a prompt of ours is written by one pi at most three times", writesAreBounded],
	["a row the page cleared out of pi's queue does not come back", clearedDoesNotComeBack],
	["I8 attempts count failed hand-overs, a backoff is waited out, and three failures make a dead letter", attemptsCountFailures],
	["a row is delivered once per proof", deliveredOnce],
	...Object.entries(KNOWN_SECOND_DELIVERIES).map(([name, excuse]): [string, Invariant] => [name, (world) => [...writtenTooOften(world, [...ACCEPTED, ...Object.values(KNOWN_SECOND_DELIVERIES).filter((other) => other !== excuse)]), ...(excuse === "editor" ? [...handedOverAfterTheEditor(world), ...stoppedRanFromTheEditor(world)] : [])]]),
];

/**
 * The checks for one world. `check()` after every step returns the first thing broken, or
 * undefined, and beside it what the `KNOWN` checks found; `enforce` names one of those to treat
 * as any other check. `check(true)` is the last one, when the schedule is over.
 */
export function createChecker(world: World, enforce?: string): { check(end?: boolean): { violation?: Violation; known: Violation[] }; coverage: Coverage } {
	const memory: Memory = { queued: new Map(), spent: new Map(), exited: new Set(), findings: findingMemory(), released: new Set() };
	const coverage: Coverage = { exits: {}, handOvers: 0, turnsBesideATurn: 0, decisions: 0, markLess: 0, cappedCalls: 0 };
	return {
		coverage,
		check(end = false) {
			const queues = new Map(world.conversations.map((c) => [c.id, world.store.list(c.id)]));
			let violation: Violation | undefined;
			const known: Violation[] = [];
			// Every check runs even after one failed: each also updates what it remembers.
			for (const [invariant, holds] of INVARIANTS) {
				const broken = holds(world, memory, queues, coverage, end);
				if (!broken.length) continue;
				if (invariant in KNOWN && invariant !== enforce) known.push({ invariant, message: broken.join("; ") });
				else violation ??= { invariant, message: broken.join("; ") };
			}
			return { violation, known };
		},
	};
}
