import { findingId } from "../../src/protocol.ts";
import { type InboxEntry } from "../../src/inbox.ts";
import type { Row } from "../../src/requests.ts";
import { type Conversation, type Copy, type Removal, type World, answered, countsFor, everyProcess, failedHandOvers, held, label, who } from "./world.ts";

const DEAD_AT = 3;

export interface Violation {
	invariant: string;
	message: string;
}

interface Memory {
	queued: Map<string, string>;
	spent: Map<string, { dead: number; audited: number }>;
	exited: Set<string>;
	findings: FindingMemory;
	released: Set<Copy>;
}

export interface Coverage {
	exits: Record<string, number>;
	handOvers: number;
	turnsBesideATurn: number;
	decisions: number;
	markLess: number;
	cappedCalls: number;
}

type Queues = ReadonlyMap<string, Row[]>;
type Invariant = (world: World, memory: Memory, queues: Queues, coverage: Coverage, end: boolean) => string[];

const keyOf = (sessionId: string, id: string): string => `${sessionId} ${id}`;
const conversationOf = (world: World, sessionId: string): Conversation => world.conversations.find((c) => c.id === sessionId)!;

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
		else if (gone.findings > 0 && gone.dead > spent.dead) gone.exit = "dead";
		else if (gone.audited.length > spent.audited) gone.exit = gone.audited[0];
		memory.spent.set(key, { dead: gone.dead, audited: gone.audited.length });
		if (gone.exit === undefined) {
			out.push(`${name} left the queue of ${row.lane} with nothing to account for it: pi wrote no message for it, no finding carries its id, no audit line names it`);
			continue;
		}
		memory.exited.add(key);
		for (const copy of world.copies) if (copy.sessionId === row.lane && copy.rowId === row.id) memory.released.add(copy);
		coverage.exits[gone.exit] = (coverage.exits[gone.exit] ?? 0) + 1;
		const why = notItsExit(world, gone, gone.exit);
		if (why) out.push(`${name} left the queue of ${row.lane} as ${gone.exit}, but ${why}`);
	}
	const now = new Map<string, string>();
	for (const [sessionId, rows] of queues) for (const row of rows) now.set(keyOf(sessionId, row.id), label(world, row.id));
	for (const [key, name] of memory.queued) if (!now.has(key) && !removed.has(key)) out.push(`${name} is gone from its queue (${key.split(" ")[0]}) and nothing removed it`);
	memory.queued = now;
	return out;
}

function notItsExit(world: World, gone: Removal, exit: string): string | undefined {
	const { row } = gone;
	const input = row.kind === "input";
	switch (exit) {
		case "delivered":
			return world.tampered.has(row.id) ? "its mode was widened in the file: such a row is refused, never run" : undefined;
		case "dead":
			return input && row.source !== "person" ? undefined : "only a pi-loops input becomes a dead letter";
		case "done":
			return input ? "an input is done only by its proof in the conversation" : undefined;
		case "cancelled":
			if (gone.heldByRemover) return "the pi of the process that removed it holds its turn and will run it";
			return input && world.targeted.has(row.id) ? undefined : "no stop and no cancel named it";
		case "job-removed":
			return row.source.startsWith("cron:") && !world.jobs.get(row.source.slice("cron:".length))?.exists ? undefined : "its job is there";
		case "refused":
			return world.tampered.has(row.id) ? undefined : "its mode is the one its source gets";
		case "stale":
			if (!input) return undefined;
			if (row.source === "goal" && !conversationOf(world, row.lane).goalActive) return undefined;
			if (row.source === "person" && gone.buried) return undefined;
			return "it is an input its conversation is still owed";
		default:
			return `the audit knows no exit called ${exit}`;
	}
}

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

function markOnItsOwnMessage(world: World): string[] {
	return world.copies.filter((copy) => copy.state === "written" && copy.markedAs !== undefined && countsFor(world, copy) !== copy.markedAs).map((copy) => `pi wrote ${label(world, copy.rowId)} into ${copy.sessionId}, and its entry carries the mark of ${label(world, copy.markedAs!)}, which has other words`);
}

function noTurnBesideAnUnstartedTurn(world: World): string[] {
	return world.facts.handOvers.filter((h) => h.wake === "turn" && h.pendingTurnsHeld > 0).map((h) => `${who(h.process)} handed the turn ${label(world, h.row.id)} to an idle pi that still held a prompt of ours it had not started`);
}

function capIsTheRows(world: World, _memory: Memory, _queues: Queues, coverage: Coverage): string[] {
	const out: string[] = [];
	coverage.cappedCalls += world.facts.toolCalls.length;
	for (const call of world.facts.toolCalls) {
		const row = `${label(world, call.copy.rowId)}${call.after ? `, after ${call.after} behind it,` : ""}`;
		const cap = call.decidedWith;
		const mode = call.vouched && !call.copy.source.startsWith("cron:") ? "attended" : "unattended";
		if (cap?.kind !== "row") out.push(`a tool call in the turn ${row} started in ${who(call.process)} was decided with ${cap ? "the person's cap" : "no cap"}`);
		else if (cap.id !== call.copy.rowId) out.push(`a tool call in the turn ${row} started in ${who(call.process)} was decided with the cap of ${label(world, cap.id)}`);
		else if (cap.mode !== mode) out.push(`a tool call in the turn ${row} started in ${who(call.process)} was decided as ${cap.mode}, and the row is ${mode} there`);
	}
	return out;
}

function customKeepsItsMark(world: World): string[] {
	return world.facts.written.filter((copy) => copy.custom && copy.markedAs !== copy.rowId).map((copy) => `pi wrote ${label(world, copy.rowId)} into ${copy.sessionId} as a custom message, and its entry carries ${copy.markedAs === undefined ? "no mark" : `the mark of ${label(world, copy.markedAs)}`}`);
}

function abortedProvesNoLaterRow(world: World): string[] {
	const out: string[] = [];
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

export type Standing = "new" | "dismissed" | `claimed:${"pending" | "started" | "done" | "unfinished" | "not_run" | "unreadable" | "cli" | "0.24.2" | "none"}`;

export function standingOf(entry: InboxEntry): Standing {
	if (entry.status !== "claimed") return entry.status;
	const state = entry.answer?.state;
	if (state !== undefined) return `claimed:${state}`;
	return entry.answered_by === "cli" ? "claimed:cli" : entry.answered_by === undefined ? "claimed:0.24.2" : "claimed:none";
}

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

const NEWS: Partial<Record<Standing, "outcome" | "not-run">> = { "claimed:unfinished": "outcome", "claimed:not_run": "not-run" };
const newsId = (id: string, what: "outcome" | "not-run"): string => findingId(`${id} | ${what}`);

export interface FindingMemory {
	last: Map<string, InboxEntry>;
	seen: Set<string>;
}
export const findingMemory = (): FindingMemory => ({ last: new Map(), seen: new Set() });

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

export function remember(memory: FindingMemory, entry: InboxEntry): void {
	memory.last.set(entry.id, entry);
	memory.seen.add(entry.id);
}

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

function stopsAndCancelsWork(world: World, memory: Memory): string[] {
	const out: string[] = [];
	for (const { row, named, removerPi: pi } of world.facts.removals) {
		const target = row.target;
		if (row.kind === "input" || !target) continue;
		if (named?.queued && !named.inFlight && "id" in target && !clearedOutOfPi(world, row.lane, target.id)) out.push(`${label(world, row.id)} left the queue, and ${label(world, target.id)}, which it named, is still queued with no pi holding its turn`);
		if (row.kind !== "stop" || !pi?.running || pi.aborted) continue;
		const unplaced = "id" in target && world.copies.some((copy) => copy.rowId === target.id && copy.markLess);
		const runs = "id" in target ? pi.turnOf === target.id && !unplaced : pi.startedAt !== undefined && pi.startedAt < Date.parse(target.started_before);
		if (runs) out.push(`${label(world, row.id)} named the turn pi was running, and pi was not asked to abort it`);
	}
	const swapped = (copy: Copy): boolean => world.copies.some((other) => other !== copy && other.sessionId === copy.sessionId && other.text === copy.text && !other.stopNamed && (other.state === "held" || other.abortedAtStart));
	for (const copy of world.facts.written) {
		if (copy.stopNamed && copy.wake === "turn" && !copy.fromTheEditor && !copy.provedByText && copy.gaveUp !== "stop" && !copy.abortedAtStart && !swapped(copy)) out.push(`pi began the turn ${label(world, copy.rowId)}, which a stop had named while pi held it unstarted, and was not asked to abort it`);
	}
	for (const copy of world.copies) {
		if (!copy.stopNamed || copy.state !== "dropped" || copy.gaveUp || memory.released.has(copy) || !world.facts.drained.includes(copy.process)) continue;
		out.push(`${label(world, copy.rowId)} is still queued after ${who(copy.process)} drained: a stop named it, pi dropped it, and it was to leave as cancelled`);
	}
	return out;
}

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

const clearedOutOfPi = (world: World, sessionId: string, id: string): boolean => world.cleared.some((copy) => copy.sessionId === sessionId && copy.rowId === id);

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

function writesAreBounded(world: World): string[] {
	const out: string[] = [];
	const counted = (copy: Copy): boolean => copy.state === "written" && !copy.fromTheEditor && !copy.gaveUp;
	for (const first of new Set(world.facts.written.filter(counted))) {
		const times = world.copies.filter((copy) => counted(copy) && copy.rowId === first.rowId && copy.sessionId === first.sessionId && copy.process === first.process).length;
		if (times > DEAD_AT) out.push(`the pi of ${who(first.process)} wrote ${label(world, first.rowId)} ${times} times: a row that failed ${DEAD_AT} times is a dead letter`);
	}
	return out;
}

function typedStaysInTheEditor(world: World): string[] {
	const out: string[] = [];
	for (const proc of everyProcess(world)) {
		if (!proc.alive) continue;
		for (const words of proc.pi.editor.typed) if (!proc.pi.editor.text.includes(words)) out.push(`the person typed "${words}" into the editor of ${who(proc)} and did not send it, and it is no longer there`);
	}
	return out;
}

type Excuse = "stop" | "lease" | "editor" | "a mark less";
const ACCEPTED: readonly Excuse[] = ["a mark less"];

const excuseOf = (copy: Copy): Excuse | undefined => (copy.fromTheEditor ? "editor" : copy.gaveUp === "lease" ? "lease" : copy.markLess ? "a mark less" : copy.gaveUp === "stop" ? "stop" : undefined);

function writtenTooOften(world: World, excused: readonly Excuse[], coverage?: Coverage): string[] {
	const out: string[] = [];
	const rows = new Map(world.facts.written.map((copy) => [keyOf(copy.sessionId, countsFor(world, copy)), { sessionId: copy.sessionId, rowId: countsFor(world, copy) }]));
	for (const [key, { sessionId, rowId }] of rows) {
		const written = world.copies.filter((copy) => answered(copy) && keyOf(copy.sessionId, countsFor(world, copy)) === key);
		const late = written.filter((copy) => excused.includes(excuseOf(copy)!));
		if (written.length > 1 + late.length) out.push(`pi wrote ${label(world, rowId)} into ${sessionId} ${written.length} times (${written.map((copy) => `${who(copy.process)}${copy.fromTheEditor ? ", sent by the person from the editor" : copy.gaveUp ? `, given up: ${copy.gaveUp}` : ""}`).join("; ")})`);
		if (coverage) coverage.markLess += world.facts.written.filter((copy) => copy.markLess && keyOf(copy.sessionId, copy.rowId) === key).length;
	}
	return out;
}

function deliveredOnce(world: World, _memory: Memory, _queues: Queues, coverage: Coverage): string[] {
	const out = writtenTooOften(world, [...ACCEPTED, ...Object.values(KNOWN_SECOND_DELIVERIES)], coverage);
	for (const h of world.facts.handOvers) {
		if (h.written) out.push(`${label(world, h.row.id)} was handed over after pi had written it`);
		if (h.row.source === "person" && h.row.last_error !== undefined) out.push(`${label(world, h.row.id)}, a person's message pi refused (${h.row.last_error}), was handed over again`);
	}
	return out;
}

const KNOWN_SECOND_DELIVERIES: Readonly<Record<string, Excuse>> = {
	"a row is delivered once when the lease moves while pi holds its turn unstarted": "lease",
	"a row is delivered once after a stop in the page's pi": "stop",
	"a row is delivered once when the person sends what a stop put into the editor": "editor",
};

const stoppedRanFromTheEditor = (world: World): string[] => world.facts.written.filter((copy) => copy.fromTheEditor && copy.stopNamed).map((copy) => `${label(world, copy.rowId)}, which a stop had named, ran when the person sent the editor's text`);

const handedOverAfterTheEditor = (world: World): string[] => world.facts.handOvers.filter((h) => h.sentFromTheEditor && !h.written).map((h) => `${label(world, h.row.id)} was handed over after the person had sent it from the editor`);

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

export function createChecker(world: World, enforce?: string): { check(end?: boolean): { violation?: Violation; known: Violation[] }; coverage: Coverage } {
	const memory: Memory = { queued: new Map(), spent: new Map(), exited: new Set(), findings: findingMemory(), released: new Set() };
	const coverage: Coverage = { exits: {}, handOvers: 0, turnsBesideATurn: 0, decisions: 0, markLess: 0, cappedCalls: 0 };
	return {
		coverage,
		check(end = false) {
			const queues = new Map(world.conversations.map((c) => [c.id, world.store.list(c.id)]));
			let violation: Violation | undefined;
			const known: Violation[] = [];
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
