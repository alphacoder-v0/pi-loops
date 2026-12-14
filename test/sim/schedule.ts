/**
 * A schedule: the list of things that happen to a world, drawn from one seed, and the code that
 * makes each of them happen. A step is a kind and three numbers, read against the world as it is
 * when the step runs ("the second live process", "the third queued row"), so the list is a function
 * of the seed alone, and a step can be taken out of it without changing what the others mean. That
 * is what lets a failing schedule be cut down to the steps that matter.
 */
import { personAnswers } from "../../src/answers.ts";
import { type DrainResult, cancelRow, conversationHas, enqueue, goalRow, personRow, plainJobRow, plainRunId, requestFingerprint, ringProduced, ruleResultRow, stopRow } from "../../src/engine.ts";
import type { Row } from "../../src/requests.ts";
import { stamp } from "../../src/schedule.ts";
import { type Violation, createChecker, type Coverage } from "./invariants.ts";
import { pick, prng, weighted } from "./prng.ts";
import { type Conversation, type Fault, PAGE_PID, type Mode, type PiMove, type Process, type Timers, type World, advance, atOnce, buryAs, clearQueue, createWorld, drainAs, everyProcess, held, kill, label, leaseMayMove, live, moveLease, noFacts, piMove, piMoves, start, who } from "./world.ts";

type Kind = "produce" | "drain" | "pi" | "clock" | "process" | "lease" | "setting" | "inbox" | "delete";

export interface Step {
	kind: Kind;
	a: number;
	b: number;
	c: number;
}

export interface Plan {
	seed: number;
	/** One conversation or two; for each, whether its second process is a viewer window or the background process, whether it runs from the start, and the mode of each window's pi. */
	seconds: Array<{ kind: Process["kind"]; running: boolean; modes: [Mode, Mode] }>;
	steps: Step[];
	/** The numbers the restart that ends the schedule draws its crashes from. */
	closing: number[];
	/** Whether a message pi writes takes a millisecond (test/sim/world.ts, `World.ticks`). */
	ticks: boolean;
	/** Whether another extension rewrites every user message (`World.rewrites`): one world in four. */
	rewrites: boolean;
}

const WEIGHTS: ReadonlyArray<readonly [Kind, number]> = [["produce", 25], ["drain", 30], ["pi", 20], ["clock", 9], ["process", 6], ["inbox", 5], ["lease", 2], ["setting", 2], ["delete", 1]];
/** A hand-over that is over at once, the ring wait, the grace after a hand-over, and the three backoffs (src/engine.ts). */
const WAITS_MS = [300, 2_000, 10_000, 60_000, 5 * 60_000, 30 * 60_000];
/** Longer than any wait the engine has: after this, nothing is held back by the clock. */
const PAST_EVERY_WAIT_MS = 31 * 60_000;
const CWD = "/p";
const PAGE = { pid: PAGE_PID, instance: "page", version: "sim" };
/** `pi-loops abort` and its like: a process that wrote its row and is gone. */
const CLI = { pid: 1, instance: "cli", version: "sim" };

export function plan(seed: number, steps: number): Plan {
	const next = prng(seed);
	const kinds = Array.from({ length: 1 + (next() % 2) }, () => ({ kind: pick<Process["kind"]>(["window", "background"], next()), running: next() % 2 === 0 }));
	const drawn = Array.from({ length: steps }, () => ({ kind: weighted(WEIGHTS, next()), a: next(), b: next(), c: next() }));
	const closing = Array.from({ length: 6 }, next);
	// Two windows on one conversation are the page's pi and a terminal, either of them first: the one pair between which the lease moves while both live.
	const modes = (): [Mode, Mode] => (next() % 2 === 0 ? ["rpc", "tui"] : ["tui", "rpc"]);
	const seconds = kinds.map((second) => ({ ...second, modes: modes() }));
	// Drawn last, so that a seed's steps are the ones it always had.
	return { seed, seconds, steps: drawn, closing, ticks: next() % 2 === 0, rewrites: next() % 4 === 0 };
}

const signedBy = (proc: Process | undefined): Row["created_by"] => (proc ? { pid: proc.pid, instance: proc.name, version: "sim" } : CLI);

/** A person's word over the world's inbox, from `proc` or a shell. The world has no loop, so a yes has no lane and runs nothing. */
const answersOf = (world: World, proc: Process | undefined) => personAnswers({ inbox: world.inbox, requests: world.store, jobs: { load: () => [] }, audit: world.audit, sessionFile: () => undefined, self: () => signedBy(proc), now: () => world.clock, log: () => undefined });
const seconds = (ms: number): string => (ms < 1_000 ? `${ms} ms` : ms < 60_000 ? `${ms / 1_000} s` : `${ms / 60_000} min`);
const names = (world: World, ids: readonly string[]): string => ids.map((id) => label(world, id)).join(", ");

function outcome(world: World, out: DrainResult | undefined): string {
	if (!out) return "the process died in it";
	const parts = [out.delivered.length ? `handed over ${names(world, out.delivered)}` : "", out.removed.length ? `removed ${names(world, out.removed)}` : "", out.failed.length ? `failed ${names(world, out.failed)}` : "", out.dead.length ? `dead ${names(world, out.dead)}` : "", out.waiting.length ? `${out.waiting.length} waiting` : ""];
	return parts.filter(Boolean).join("; ") || "nothing to do";
}

/** A row that arrives having failed already, in a life before the schedule: its attempts are counted as that history. */
function arrives(row: Row, c: number): Row {
	const before = (c >>> 8) % 6 === 0 ? 1 + ((c >>> 12) % 2) : 0;
	return before ? { ...row, attempts: before } : row;
}

/** A producer appends one row to `conversation`'s queue. */
function produce(world: World, conversation: Conversation, b: number, c: number): string {
	const at = world.clock;
	const n = ++world.made;
	const processes = live(conversation);
	const windows = processes.filter((p) => p.window);
	const queued = () => world.store.list(conversation.id).filter((row) => row.kind === "input");
	const to = conversation.id;
	const history = (row: Row): string => {
		if (!row.attempts) return "";
		world.threw.set(row.id, (world.threw.get(row.id) ?? 0) + row.attempts);
		return `, which failed ${row.attempts} times before`;
	};
	/** The clock's production: a slot's row, derived so the same slot written again is the same row. */
	const produceClock = (): string => {
		// The clock: a slot's id is derived, so the same slot written again is the same row.
		const job = pick(["j1", "j1", "j2"], c);
		const key = `${to}/${job}`;
		const slot = (c >>> 4) % 4 === 0 && world.lastSlot.has(key) ? world.lastSlot.get(key)! : n;
		world.lastSlot.set(key, slot);
		const id = plainRunId(job, `${to}:${slot}`);
		const name = `${job}#${slot}`;
		world.labels.set(id, name);
		const row = arrives(plainJobRow({ id: job, sessionId: to, prompt: `run ${job}, slot ${slot} of ${to}.`, cwd: CWD }, id, `cron:${job}`, "", signedBy(processes.length ? pick(processes, c >>> 16) : undefined), at), c);
		const written = enqueue(world.store, row, (queued) => conversationHas(conversation.entries, queued));
		return `the clock queues ${name} for ${to}${written ? history(row) : ": already queued, or collapsed onto a queued slot"}`;
	};

	/** A rule's result, whole or flawed. */
	const produceRule = (): string => {
		const id = `rule-${n}`;
		const flaw = pick(["", "", "", "", "", " without its prefix", " with its mode widened"], c);
		world.labels.set(id, `rule#${n}`);
		let row = ruleResultRow(to, `${flaw === " without its prefix" ? "" : `[Trigger ${id}] `}rule result ${n}.`, { traceId: id, sourceLabel: "r1", cwd: CWD }, signedBy(processes.length ? pick(processes, c >>> 16) : undefined), at);
		if (flaw === " without its prefix") world.malformed.add(id);
		else if (flaw === " with its mode widened") {
			row = { ...row, mode: "unattended" };
			world.tampered.add(id);
		} else row = arrives(row, c);
		world.store.append(row);
		return `a rule's result rule#${n} is queued for ${to}${flaw}${history(row)}`;
	};

	/** A window pursues its goal another step. */
	const produceGoal = (): string => {
		if (!windows.length) return `${to}: no window pursues a goal`;
		const window = pick(windows, c);
		const row = goalRow(`goal: go on, step ${n}.`, { condition: "until it is done", iterations: n, updatedAt: stamp(at) }, { sessionId: to, cwd: CWD, createdBy: signedBy(window) }, at);
		world.labels.set(row.id, `goal#${n}`);
		const written = enqueue(world.store, row, (queued) => window.window!.delivered(queued));
		window.window!.produced(row);
		return `${who(window)} queues its goal's continuation goal#${n}${written ? "" : ": collapsed onto the one queued"}`;
	};

	/** The person says something, perhaps in the words of the message before it. */
	const producePerson = (): string => {
		const id = `person-${n}`;
		world.labels.set(id, `person#${n}`);
		// One message in four says what the last one said: the stamp of its hand-over is all that tells the two apart.
		const again = (c >>> 6) % 4 === 0 ? world.lastWords.get(to) : undefined;
		const row = personRow(id, again ?? `the person says ${n}.`, undefined, { sessionId: to, cwd: CWD, createdBy: PAGE }, at);
		world.lastWords.set(to, row.payload!.text);
		world.store.append(row);
		const rung = c % 2 === 0 && windows.length ? (conversation.holder && windows.includes(conversation.holder) ? conversation.holder : pick(windows, c >>> 4)) : undefined;
		if (rung) ringProduced(world.store.list(to), id, requestFingerprint(row), (queued) => rung.window!.produced(queued));
		return `the page queues person#${n} for ${to}${again ? " in the words of the message before it" : ""}${rung ? `, and rings ${rung.name}` : ", and no ring comes"}`;
	};

	/** A stop for a row or the turn running now. */
	const produceStop = (): string => {
		const id = `stop-${n}`;
		world.labels.set(id, `stop#${n}`);
		// A stop is for something that runs or is about to: half of those that name a row name one pi already holds.
		const inputs = queued();
		const handed = inputs.filter((row) => everyProcess(world).some((p) => held(p).some((copy) => copy.rowId === row.id)));
		const target: NonNullable<Row["target"]> = c % 3 === 0 || !inputs.length ? { current: true, started_before: stamp(at) } : { id: pick(handed.length && (c >>> 2) % 2 === 0 ? handed : inputs, c >>> 3).id };
		if ("id" in target) world.targeted.add(target.id);
		world.store.append({ ...stopRow(to, target, "cli", CLI, at), id });
		return `stop#${n} is queued for ${to}, naming ${"id" in target ? label(world, target.id) : "the turn running now"}`;
	};

	/** A cancel of one row, or the page's clear of the whole queue. */
	const produceCancel = (): string => {
		// One cancel in eight is the page's "clear queue", where the page's pi is on the conversation: every input row, and pi's own queue.
		if (b % 12 === 11 && c % 4 === 0) {
			let k = 0;
			const cancels = clearQueue(world, conversation, (target) => {
				const id = `cancel-${n}.${++k}`;
				world.labels.set(id, `cancel#${n}.${k}`);
				world.targeted.add(target);
				world.store.append({ ...cancelRow(to, { id: target }, "person", PAGE, at), id });
				return id;
			});
			if (cancels) return `the page clears the queue of ${to}: ${cancels.length} cancels, and pi lets go of what it had queued`;
		}
		const id = `cancel-${n}`;
		world.labels.set(id, `cancel#${n}`);
		const inputs = queued();
		const target = inputs.length && c % 5 !== 0 ? pick(inputs, c >>> 3).id : "a-row-that-is-not-there";
		world.targeted.add(target);
		world.store.append({ ...cancelRow(to, { id: target }, "cli", CLI, at), id });
		return `cancel#${n} is queued for ${to}, naming ${label(world, target)}`;
	};

	/** The productions of the schedule simulation, each to the closure that makes it. */
	const PRODUCE_HANDLERS = new Map<number, () => string>([
		[0, produceClock], [1, produceClock], [2, produceClock],
		[3, produceRule], [4, produceRule],
		[5, produceGoal],
		[6, producePerson], [7, producePerson], [8, producePerson],
		[9, produceStop],
	]);

	const playProduce = PRODUCE_HANDLERS.get(b % 12) ?? produceCancel;
	return playProduce();
}

/**
 * A loop's run files a finding, or two people decide one finding at once. A claim is a person's yes
 * (src/answers.ts): made in a window, it marks the finding under the inbox lock once the finding is
 * found new, and queues nothing in the conversation, since an answer runs in its lane in the
 * background. A dismiss is a no from a shell.
 */
async function inbox(world: World, b: number, c: number): Promise<string> {
	const n = ++world.made;
	const findings = world.inbox.list();
	if (b % 3 === 0 || !findings.length) {
		await world.inbox.append({ source: "cron:loop", run_id: `loop-${n}`, cwd: CWD, text: `finding ${n}` });
		return `a loop files a finding (number ${findings.length + 1} in the inbox)`;
	}
	const index = c % findings.length;
	const entry = findings[index];
	const windows = everyProcess(world).filter((p) => p.alive && p.window);
	const says: string[] = [];
	const acts = [0, 1].map((i) => {
		const proc = (b >>> (3 + i)) % 2 === 0 || !windows.length ? undefined : pick(windows, c >>> (4 + 8 * i));
		if (!proc) {
			says.push("a dismiss");
			return async () => (await answersOf(world, undefined).say(entry.id, "no", { by: "cli" })).said !== "nothing";
		}
		says.push(`a claim in ${who(proc)}`);
		return async () => (await answersOf(world, proc).say(entry.id, "yes", { by: "terminal", session: proc.conversation.id })).said !== "nothing";
	});
	const ok = (await atOnce(world, acts)).filter(Boolean).length;
	world.facts.decided.push({ was: entry.status, ok });
	return `finding ${index + 1} (${entry.status}) gets ${says[0]} and ${says[1]} at once: ${ok} ok`;
}

/**
 * How many writes a process makes before it dies, from one number: any count up to eleven, which is
 * past a third dead letter of one drain, the low counts more often, since most drains write little.
 */
const writesBeforeACrash = (n: number): number => (n >>> 4) % (2 + (n % 11));

/** What goes wrong in a drain, drawn from one number: in four drains of ten, nothing. */
function faultOf(c: number): { fault: Fault; says: string } {
	const nth = 1 + ((c >>> 4) % 3);
	// A crash can fall before any write of the drain; between any two of its rows the lease can leave, or another window's pi can write.
	if (c % 10 === 0) return { fault: { crashAfter: writesBeforeACrash(c >>> 4) }, says: `, and may die before write ${1 + writesBeforeACrash(c >>> 4)}` };
	if (c % 10 === 1) return { fault: { leaseLeavesAfter: nth }, says: `, and may lose the lease after row ${nth}` };
	if (c % 10 === 2) return { fault: { handOverThrows: true }, says: ", and pi throws at every hand-over" };
	if (c % 10 <= 5) return { fault: { othersWriteBefore: nth }, says: `, and another window's pi may write before row ${nth}` };
	return { fault: {}, says: "" };
}

/** One drain by `process`, said in a line. The background process first takes a conversation nobody alive holds, as it does for a closed one. */
async function drains(world: World, proc: Process, tick: boolean, fault: Fault = {}, says = ""): Promise<string> {
	const conversation = proc.conversation;
	if (proc.kind === "background" && leaseMayMove(conversation, proc) && !conversation.holder?.alive) moveLease(conversation, proc);
	const out = await drainAs(world, proc, tick, fault);
	return `${who(proc)}${conversation.holder === proc ? " (holder)" : ""} drains${tick ? " on a tick" : ""}${says}: ${outcome(world, out)}`;
}

/** A process starts in slot `index` of `conversation`. */
function open(world: World, conversation: Conversation, index: number): string {
	const proc = start(world, conversation, index % conversation.slots.length);
	return `${who(proc)} starts${conversation.holder === proc ? " and takes the lease" : ", without the lease"}`;
}

const PI_SAYS: Record<PiMove, string> = { start: "starts the turn it was handed", write: "writes the turn's message", settle: "settles", esc: "is stopped and settles", refuse: "refuses what it was handed, silently", type: "runs a message the person typed", enter: "runs what the person sent from the editor, where a stop had put it", typeBehind: "is sent a message by the person while its turn runs", otherSends: "is sent a message by another extension", otherRejected: "refuses a message another extension sent with no deliverAs while its turn runs", steer: "is steered by the person, who pressed Enter while its turn runs" };

/** Make `step` happen in `world`, and say what happened in one line. */
/** One clock step of the schedule simulation: time passes. */
async function applyClock(world: World, b: number): Promise<string> {
	const ms = pick(WAITS_MS, b);
	advance(world, ms);
	return `the clock advances ${seconds(ms)}`;
}

/** One drain step of the schedule simulation: a process of the conversation drains its queue. */
async function applyDrain(world: World, conversation: Conversation, b: number, c: number): Promise<string> {
	const { fault, says } = faultOf(c);
	if (conversation.deleted) {
		const buried = await buryAs(world, conversation, fault.crashAfter);
		return `pi-loops buries the queue of ${conversation.id}${fault.crashAfter !== undefined ? says : ""}: ${buried ? `${buried.length} rows` : "the process died in it"}`;
	}
	const processes = live(conversation);
	if (!processes.length) return open(world, conversation, b);
	// The holder twice as often as the other: a viewer's drain finds only its own rows.
	return drains(world, pick(conversation.holder?.alive ? [conversation.holder, ...processes] : processes, b), (c >>> 8) % 2 === 0, fault, says);
}

/** One pi step of the schedule simulation: pi in a window makes its move. */
async function applyPi(world: World, conversation: Conversation, b: number, c: number): Promise<string> {
	const windows = live(conversation).filter((p) => p.window);
	if (!windows.length) return conversation.deleted ? `${conversation.id} is gone: no pi runs` : open(world, conversation, 0);
	const proc = pick(windows, b);
	const moves = piMoves(proc);
	// An idle pi with nothing handed to it: the person types one time in three, and otherwise
	// the window's tick comes round, or pi would run the person's turns most of the time.
	if (moves.length === 1 && moves[0] === "type" && c % 3 !== 0) return drains(world, proc, true);
	const move = pick(moves, c);
	if (move === "type" && proc.pi.editor.text !== "") {
		piMove(world, proc, move);
		return `${who(proc)}: the person types words of their own into the editor, behind what a stop put there, and does not send them`;
	}
	piMove(world, proc, move);
	return `${who(proc)}: pi ${move === "esc" ? (proc.mode === "tui" ? "is stopped with Esc and settles; what it had queued is in the editor" : "is stopped with the page's Stop and settles; it keeps what it had queued") : PI_SAYS[move]}`;
}

/** One process step of the schedule simulation: a process dies, or one starts on a slot. */
async function applyProcess(world: World, conversation: Conversation, b: number, c: number): Promise<string> {
	if (c % 16 === 0) {
		for (const proc of everyProcess(world)) if (proc.alive) kill(world, proc);
		return "every process dies";
	}
	if (conversation.deleted) return `${conversation.id} is gone: nothing starts on it`;
	const chosen = conversation.slots[b % 2];
	if (chosen.process?.alive && (c >>> 4) % 2 === 0) {
		kill(world, chosen.process);
		return `${who(chosen.process)} dies`;
	}
	const index = chosen.process?.alive ? conversation.slots.findIndex((slot) => !slot.process?.alive) : b % 2;
	if (index < 0) return `${conversation.id}: both processes live on`;
	return open(world, conversation, index);
}

/** One lease step of the schedule simulation: the lease moves and the taker drains. */
async function applyLease(world: World, conversation: Conversation, b: number, c: number): Promise<string> {
	const processes = live(conversation);
	const taker = processes.length ? pick(processes, b) : undefined;
	if (!taker || !leaseMayMove(conversation, taker)) return `${conversation.id}: the lease stays where it is`;
	moveLease(conversation, taker);
	// A process that takes a conversation drains it at once, while the one it took it from may still be at work.
	const { fault, says } = faultOf(c);
	return `the lease of ${conversation.id} goes to ${taker.name}; ${await drains(world, taker, true, fault, says)}`;
}

/** One setting step of the schedule simulation: a job or goal flips. */
function applySetting(world: World, conversation: Conversation, b: number): string {
	if (b % 4 === 0) {
		world.jobs.get("j2")!.exists = false;
		return "job j2 is removed";
	}
	if (b % 4 === 1) {
		const job = world.jobs.get("j1")!;
		job.enabled = !job.enabled;
		return `job j1 is ${job.enabled ? "enabled" : "disabled"}`;
	}
	conversation.goalActive = !conversation.goalActive;
	return `the goal of ${conversation.id} is ${conversation.goalActive ? "set" : "cleared"}`;
}

/** One delete step of the schedule simulation: the file goes and its queue is buried. */
async function applyDelete(world: World, conversation: Conversation, c: number): Promise<string> {
	if (conversation.deleted || c % 3 !== 0) return `${conversation.id}: its file stays`;
	for (const proc of live(conversation)) kill(world, proc);
	conversation.deleted = true;
	const buried = await buryAs(world, conversation, (c >>> 4) % 4 === 0 ? writesBeforeACrash(c >>> 6) : undefined);
	return `the file of ${conversation.id} is deleted and its processes end; pi-loops buries its queue: ${buried ? `${buried.length} rows` : "the process died in it"}`;
}

export async function apply(world: World, step: Step): Promise<string> {
	const conversation = pick(world.conversations, step.a);
	const { b, c } = step;
	switch (step.kind) {
		case "produce":
			return produce(world, conversation, b, c);
		case "inbox":
			return inbox(world, b, c);
		case "clock":
			return applyClock(world, b);
		case "drain":
			return applyDrain(world, conversation, b, c);
		case "pi":
			return applyPi(world, conversation, b, c);
		case "process":
			return applyProcess(world, conversation, b, c);
		case "lease":
			return applyLease(world, conversation, b, c);
		case "setting":
			return applySetting(world, conversation, b);
		case "delete":
			return applyDelete(world, conversation, c);
	}
}

export const AFTER_RESTART = "I6 after every process is killed and started again, what was owed is delivered or reported";

/**
 * I6, done: kill every process, start one window per conversation from the files alone, and let it
 * work with a pi that takes every turn, a clock past every wait and job j1 enabled. A crash can
 * fall here too, after any write of the first drains (`numbers` say where); the window then starts
 * again. Every row then ends by a named exit. What may stay: a person's message pi refused, which
 * keeps its error for the page to take back. `check` runs after each conversation's restart, over
 * everything that happened in it; false stops the run. Returns the rows left over.
 */
/** pi in the window makes its move: a start while idle, a write in its turn, a settle behind it. */
function settlePi(world: World, window: Process): void {
	while (window.pi.running || window.pi.queue.length) piMove(world, window, !window.pi.running ? "start" : window.pi.current ? "write" : "settle");
}

/** A conversation's whole restart: rounds of drains and settles until nothing is owed or the rounds run out. */
async function restartDrain(world: World, conversation: Conversation, rows: Row[], crash: () => number | undefined, owed: () => Row[]): Promise<Row[]> {
	let window = start(world, conversation, 0);
	for (let round = 0, rounds = 2 * rows.length + 9; round < rounds && rows.length; round++) {
		advance(world, PAST_EVERY_WAIT_MS);
		await drainAs(world, window, true, round < 3 ? { crashAfter: crash() } : {});
		if (!window.alive) window = start(world, conversation, 0);
		settlePi(world, window);
		rows = owed();
	}
	return rows;
}

async function killEveryProcessAndFinish(world: World, numbers: readonly number[], check: () => boolean): Promise<string[]> {
	for (const proc of everyProcess(world)) if (proc.alive) kill(world, proc);
	world.jobs.get("j1")!.enabled = true;
	const left: string[] = [];
	let drawn = 0;
	const crash = (): number | undefined => {
		const n = numbers[drawn++ % numbers.length];
		return n % 3 === 0 ? writesBeforeACrash(n >>> 4) : undefined;
	};
	for (const conversation of world.conversations) {
		const owed = () => world.store.list(conversation.id).filter((row) => !(row.source === "person" && row.last_error !== undefined));
		// One set of facts for the conversation's whole restart: the checks read them once, after it.
		world.facts = noFacts();
		let rows = owed();
		if (conversation.deleted) {
			if (!(await buryAs(world, conversation, crash()))) await buryAs(world, conversation);
		} else {
			rows = await restartDrain(world, conversation, rows, crash, owed);
		}
		if (!check()) return [];
		left.push(...owed().map((row) => `${label(world, row.id)} (${conversation.id})`));
	}
	return left;
}

export interface Run {
	/** The page's "clear queue" steps drawn, and the cancels they wrote: a full run must reach the path. */
	clears: { drawn: number; cancels: number };
	/** One line per step, as it happened. */
	lines: string[];
	violation?: Violation & { step: number | "end" };
	/** What the checks today's engine is known to fail found first, by check. */
	known: Record<string, { step: number | "end"; message: string }>;
	crashes: number;
	coverage: Coverage;
}

/**
 * Run `plan` in a new world under `dir`, checking every invariant after every step and after the
 * restart that ends it. A check `KNOWN` names does not end the run, unless it is the one to `enforce`.
 */
export async function run(plan: Plan, dir: string, time: Timers, enforce?: string): Promise<Run> {
	const world = createWorld(dir, time, plan.seconds, { ticks: plan.ticks, rewrites: plan.rewrites });
	const checker = createChecker(world, enforce);
	const lines: string[] = [];
	const known: Run["known"] = {};
	const done = (violation?: Run["violation"]): Run => ({ lines, violation, known, crashes: world.crashes, coverage: checker.coverage, clears: { drawn: world.clears.drawn, cancels: world.clears.cancels } });
	const check = (step: number | "end", end = false): Violation | undefined => {
		const found = checker.check(end);
		for (const { invariant, message } of found.known) known[invariant] ??= { step, message };
		return found.violation;
	};
	for (const [index, step] of plan.steps.entries()) {
		world.facts = noFacts();
		try {
			lines.push(`${index + 1}. ${await apply(world, step)}`);
		} catch (err: any) {
			lines.push(`${index + 1}. ${step.kind}: threw`);
			return done({ step: index + 1, invariant: "no step throws", message: String(err?.stack ?? err) });
		}
		const violation = check(index + 1);
		if (violation) return done({ step: index + 1, ...violation });
	}
	lines.push("end. every process is killed; one window per conversation starts again and works until its queue is empty");
	let violation: Violation | undefined;
	try {
		const left = await killEveryProcessAndFinish(world, plan.closing, () => (violation = check("end")) === undefined);
		if (!violation && left.length) violation = { invariant: AFTER_RESTART, message: `still queued, neither delivered nor reported: ${left.join(", ")}` };
		// Once more with nothing new to look at, for what can only be said when the schedule is over.
		world.facts = noFacts();
		violation ??= check("end", true);
	} catch (err: any) {
		violation = { invariant: "no step throws", message: String(err?.stack ?? err) };
	}
	return done(violation && { step: "end", ...violation });
}
