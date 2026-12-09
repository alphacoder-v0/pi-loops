import { type DrainResult, type EngineSinks, type Executor, bury, proofOf, drain } from "../../src/engine.ts";
import { Inbox } from "../../src/inbox.ts";
import { RequestStore, type Row } from "../../src/requests.ts";
import { TriggerStore } from "../../src/triggers.ts";
import type { LeaseBinding } from "../../src/lease.ts";
import { TURN_TYPE, markDetails, markFor, markOn } from "../../src/mark.ts";
import { WindowExecutor } from "../../src/window-executor.ts";

export const EPOCH = Date.parse("2026-01-01T00:00:00Z");
export const PAGE_PID = 4242;
const LOCK_WAIT_MS = 60;
export const REWRITTEN = "[rewritten] ";
const GRACE_MS = 10_000;

export interface Timers {
	setTime(ms: number): void;
	tick(ms: number): void;
}

type UserMessage = { role: "user"; content: Array<{ type: "text"; text: string }> } & Record<string, unknown>;
type Entry = { type: "message"; timestamp: string; message: UserMessage } | { type: "custom_message"; timestamp: string; content: string; details?: unknown };

export interface Copy {
	rowId: string;
	source: string;
	sessionId: string;
	process: Process;
	text: string;
	wake: "turn" | "append";
	custom: boolean;
	provedByText: boolean;
	person: boolean;
	handedAt: number;
	state: "held" | "written" | "dropped" | "refused" | "died";
	leftQueueAt?: number;
	writtenAt?: number;
	gaveUp?: "refused" | "stop" | "lease";
	stopNamed?: boolean;
	abortedAtStart?: boolean;
	markedAs?: string;
	markLess?: true;
	fromTheEditor?: boolean;
}

interface Item {
	text: string;
	custom: boolean;
	customType?: string;
	copy?: Copy;
	details?: unknown;
	person?: true;
	extension?: true;
	editor?: Editor;
}

export interface Pi {
	running: boolean;
	current?: Item;
	queue: Item[];
	aborts: number;
	startedAt?: number;
	turnOf?: string;
	turnBy?: Copy;
	capBy?: Copy;
	kept: Item[];
	editor: Editor;
}

export interface Editor {
	text: string;
	put: Array<{ paragraph: string; copy?: Copy }>;
	typed: string[];
	afterStop?: string;
}

const idlePi = (): Pi => ({ running: false, queue: [], aborts: 0, kept: [], editor: { text: "", put: [], typed: [] } });
const paragraphs = (...texts: string[]): string => texts.filter((text) => text !== "").join("\n\n");

export type Mode = "tui" | "rpc";

export interface Process {
	pid: number;
	name: string;
	kind: "window" | "background";
	mode: Mode;
	conversation: Conversation;
	alive: boolean;
	pi: Pi;
	window?: WindowExecutor;
	ctx?: { hasPendingMessages(): boolean; ui: { getEditorText(): string; setEditorText(text: string): void } };
	executor: Executor;
	held?: boolean;
	vouched: Set<string>;
}

export interface Conversation {
	id: string;
	entries: Entry[];
	deleted: boolean;
	holder?: Process;
	slots: Array<{ kind: Process["kind"]; mode: Mode; process?: Process }>;
	goalActive: boolean;
}

export interface Removal {
	row: Row;
	delivered?: "its own message";
	findings: number;
	dead: number;
	audited: string[];
	failures: number;
	buried: boolean;
	heldByRemover: boolean;
	named?: { queued: boolean; inFlight: boolean };
	removerPi?: { running: boolean; startedAt?: number; turnOf?: string; aborted: boolean };
	exit?: string;
}

export interface HandOver {
	drain: number;
	process: Process;
	row: Row;
	wake: "turn" | "append";
	holds: boolean;
	queued: boolean;
	producerRunsIt: boolean;
	piRunning: boolean;
	turnsHeld: number;
	textTurnsHeld: number;
	pendingTurnsHeld: number;
	written: boolean;
	sentFromTheEditor: boolean;
}

export interface ToolCall {
	process: Process;
	copy: Copy;
	after?: "another extension's message";
	decidedWith: ReturnType<WindowExecutor["currentTurn"]>;
	vouched: boolean;
}

export interface Decided {
	was: string;
	ok: number;
}

export interface Facts {
	removals: Removal[];
	handOvers: HandOver[];
	written: Copy[];
	toolCalls: ToolCall[];
	decided: Decided[];
	drained: Process[];
}

export interface World {
	store: RequestStore;
	inbox: Inbox;
	audit: TriggerStore;
	time: Timers;
	clock: number;
	conversations: Conversation[];
	jobs: Map<string, { exists: boolean; enabled: boolean }>;
	nextPid: number;
	made: number;
	labels: Map<string, string>;
	lastSlot: Map<string, number>;
	lastWords: Map<string, string>;
	copies: Copy[];
	threw: Map<string, number>;
	targeted: Set<string>;
	malformed: Set<string>;
	tampered: Set<string>;
	facts: Facts;
	drains: number;
	crashes: number;
	sending?: { row: Row; wake: "turn" | "append" };
	handOverThrows: boolean;
	ticks: boolean;
	rewrites: boolean;
	cleared: Copy[];
	clearedLeft: Set<Copy>;
	clears: { drawn: number; cancels: number };
}

export function createWorld(dir: string, time: Timers, seconds: ReadonlyArray<{ kind: Process["kind"]; running: boolean; modes: readonly [Mode, Mode] }>, opts: { ticks?: boolean; rewrites?: boolean } = {}): World {
	const world: World = {
		store: new RequestStore(dir),
		inbox: new Inbox(dir),
		audit: new TriggerStore(dir),
		time,
		clock: EPOCH,
		conversations: [],
		jobs: new Map([["j1", { exists: true, enabled: true }], ["j2", { exists: true, enabled: true }]]),
		nextPid: 1000,
		made: 0,
		labels: new Map(),
		lastSlot: new Map(),
		lastWords: new Map(),
		copies: [],
		threw: new Map(),
		targeted: new Set(),
		malformed: new Set(),
		tampered: new Set(),
		facts: noFacts(),
		drains: 0,
		crashes: 0,
		handOverThrows: false,
		ticks: opts.ticks === true,
		rewrites: opts.rewrites === true,
		cleared: [],
		clearedLeft: new Set(),
		clears: { drawn: 0, cancels: 0 },
	};
	time.setTime(EPOCH);
	for (const [index, second] of seconds.entries()) {
		const conversation: Conversation = { id: `c${index}`, entries: [], deleted: false, goalActive: true, slots: [{ kind: "window", mode: second.modes[0] }, { kind: second.kind, mode: second.modes[1] }] };
		world.conversations.push(conversation);
		start(world, conversation, 0);
		if (second.running) start(world, conversation, 1);
	}
	return world;
}

export const noFacts = (): Facts => ({ removals: [], handOvers: [], written: [], toolCalls: [], decided: [], drained: [] });

export function advance(world: World, ms: number): void {
	world.clock += ms;
	world.time.setTime(world.clock);
}

export const label = (world: World, id: string): string => world.labels.get(id) ?? id;
export const who = (proc: Process): string => `${proc.conversation.id}/${proc.name}`;
export const live = (conversation: Conversation): Process[] => conversation.slots.flatMap((slot) => (slot.process?.alive ? [slot.process] : []));
export const everyProcess = (world: World): Process[] => world.conversations.flatMap((c) => c.slots.flatMap((slot) => (slot.process ? [slot.process] : [])));
const pidAlive = (world: World, pid: number): boolean => pid === PAGE_PID || everyProcess(world).some((p) => p.pid === pid && p.alive);

export function deliveredBy(world: World, row: Row): Removal["delivered"] {
	return world.copies.some((copy) => copy.sessionId === row.lane && copy.state === "written" && countsFor(world, copy) === row.id) ? "its own message" : undefined;
}

export function countsFor(world: World, copy: Copy): string {
	if (copy.markedAs === undefined || copy.markedAs === copy.rowId) return copy.rowId;
	return world.copies.some((other) => other.rowId === copy.markedAs && other.sessionId === copy.sessionId && other.text === copy.text) ? copy.markedAs : copy.rowId;
}

export const answered = (copy: Copy): boolean => copy.state === "written" && !copy.abortedAtStart;

export const findingsFor = (world: World, rowId: string): number => world.inbox.list().filter((entry) => entry.run_id === rowId).length;
export const deadLines = (world: World, rowId: string): number => world.audit.listAudit(Number.MAX_SAFE_INTEGER, (r) => r.type === "request" && r.traceId === rowId && r.state === "dead").length;
export const auditedExits = (world: World, rowId: string): string[] => world.audit.listAudit(Number.MAX_SAFE_INTEGER, (r) => r.type === "request" && r.traceId === rowId && r.state !== "failed" && r.state !== "dead").map((r) => r.state);

export const held = (proc: Process): Copy[] => [proc.pi.current, ...proc.pi.kept, ...proc.pi.queue].flatMap((item) => (item?.copy ? [item.copy] : []));

export function failedHandOvers(world: World, rowId: string): number {
	const failed = (copy: Copy) => copy.markLess || copy.state === "dropped" || copy.state === "refused" || (copy.provedByText && (copy.leftQueueAt ?? world.clock) - copy.handedAt >= GRACE_MS);
	return (world.threw.get(rowId) ?? 0) + world.copies.filter((copy) => copy.rowId === rowId && failed(copy)).length;
}


export function start(world: World, conversation: Conversation, index: number): Process {
	const slot = conversation.slots[index];
	const base = { pid: world.nextPid++, mode: slot.mode, conversation, alive: true, pi: idlePi(), vouched: new Set<string>() };
	const proc = slot.kind === "window" ? windowProcess(world, { ...base, name: `w${index}`, kind: "window" }) : backgroundProcess(world, { ...base, name: "bg", kind: "background" });
	slot.process = proc;
	if (!conversation.holder?.alive || (conversation.holder.kind === "background" && proc.kind === "window")) conversation.holder = proc;
	return proc;
}

export function kill(world: World, proc: Process): void {
	proc.alive = false;
	for (const copy of held(proc)) leave(copy, "died", world.clock);
	proc.pi = idlePi();
}

export function leaseMayMove(conversation: Conversation, to: Process): boolean {
	const from = conversation.holder;
	if (!to.alive || from === to) return false;
	if (!from?.alive) return true;
	if (from.kind === "background") return to.kind === "window";
	return to.kind === "window" && from.mode === "rpc" && to.mode === "tui" && !from.pi.running && !from.held;
}

export function moveLease(conversation: Conversation, to: Process): void {
	if (conversation.holder?.alive) for (const copy of held(conversation.holder)) copy.gaveUp ??= "lease";
	conversation.holder = to;
}

function leave(copy: Copy | undefined, state: Copy["state"], at: number): void {
	if (!copy) return;
	copy.state = state;
	copy.leftQueueAt ??= at;
}

const stampOf = (at: number): string => new Date(at).toISOString();

function copyFor(world: World, proc: Process, text: string, custom: boolean): Copy | undefined {
	const sending = world.sending;
	if (!sending) return undefined;
	const copy: Copy = { rowId: sending.row.id, source: sending.row.source, sessionId: proc.conversation.id, process: proc, text, wake: sending.wake, custom, provedByText: !custom, person: sending.row.source === "person", handedAt: world.clock, state: "held" };
	world.copies.push(copy);
	return copy;
}

function toolCall(world: World, proc: Process): void {
	const copy = proc.pi.turnBy;
	if (copy && proc.window) world.facts.toolCalls.push({ process: proc, copy, decidedWith: proc.window.currentTurn(), vouched: proc.vouched.has(copy.rowId) });
}

function write(world: World, proc: Process, item: Item, rest: readonly Item[] = []): void {
	const at = world.clock;
	const aborts = proc.pi.aborts;
	toolCall(world, proc);
	const text = world.rewrites && !item.custom ? `${REWRITTEN}${item.text}` : item.text;
	let message: UserMessage = { role: "user", content: [{ type: "text", text }] };
	let details = item.details;
	if (item.custom) {
		const custom = { role: "custom", customType: item.customType, content: text, ...(details === undefined ? {} : { details }) };
		proc.window?.messageStarted(custom, at);
		const ended = proc.window?.messageEnded(custom, at) as { message: { role: string; details?: unknown } } | undefined;
		if (ended?.message.role === "custom") details = ended.message.details;
	} else {
		proc.window?.messageStarted({ role: "user", content: text }, at);
		const ended = proc.window?.messageEnded(message, at);
		if (ended?.message.role === "user") message = ended.message;
	}
	proc.conversation.entries.push(item.custom ? { type: "custom_message", timestamp: stampOf(at), content: item.text, ...(details === undefined ? {} : { details }) } : { type: "message", timestamp: stampOf(at), message });
	if (world.ticks) advance(world, 1);
	for (const put of item.editor?.put ?? []) {
		if (!put.copy || !item.editor!.text.includes(put.paragraph)) continue;
		const copy: Copy = { ...put.copy, state: "written", writtenAt: at, fromTheEditor: true };
		world.copies.push(copy);
		world.facts.written.push(copy);
	}
	if (item.customType === TURN_TYPE) proc.pi.turnBy = proc.pi.capBy = item.copy;
	else if (!item.custom) {
		proc.pi.turnBy = undefined;
		if (!item.extension) proc.pi.capBy = undefined;
		else if (proc.pi.capBy && proc.window) world.facts.toolCalls.push({ process: proc, copy: proc.pi.capBy, after: "another extension's message", decidedWith: proc.window.currentTurn(), vouched: proc.vouched.has(proc.pi.capBy.rowId) });
	}
	if (!item.copy) return;
	const mark = markOn(proc.conversation.entries[proc.conversation.entries.length - 1]);
	if (mark) item.copy.markedAs = mark.id;
	else if (world.rewrites && !item.custom) item.copy.markLess = true;
	if (item.copy.wake === "turn") proc.pi.turnOf = item.copy.rowId;
	item.copy.abortedAtStart = proc.pi.aborts > aborts;
	leave(item.copy, "written", at);
	item.copy.writtenAt = at;
	world.facts.written.push(item.copy);
	if (item.customType === TURN_TYPE) toolCall(world, proc);
}

function windowProcess(world: World, base: Omit<Process, "executor">): Process {
	const proc = base as Process;
	const conversation = proc.conversation;
	const receive = (text: string, custom: string | undefined, queued: boolean, details?: unknown): void => {
		if (world.handOverThrows) throw new Error("no model selected");
		const item: Item = { text, custom: custom !== undefined, ...(custom === undefined ? {} : { customType: custom }), copy: copyFor(world, proc, text, custom !== undefined), ...(details === undefined ? {} : { details }) };
		if (custom === undefined) proc.window?.inputSeen({ source: "extension", text, ...(queued ? { streamingBehavior: "followUp" as const } : {}) }, world.clock);
		if (queued) proc.pi.queue.push(item);
		else write(world, proc, item);
	};
	const pi = {
		sendMessage: (message: { customType: string; content: string; details?: unknown }, options?: { triggerTurn?: boolean }) => receive(message.content, message.customType, options?.triggerTurn === true, message.details),
		sendUserMessage: (content: string) => receive(content, undefined, true),
	};
	const ctx = {
		isIdle: () => !proc.pi.running,
		mode: proc.mode,
		hasUI: true,
		ui: { notify: () => undefined, getEditorText: () => proc.pi.editor.text, setEditorText: (text: string) => void (proc.pi.editor.text = text) },
		hasPendingMessages: () => [...proc.pi.kept, ...(proc.pi.running ? proc.pi.queue : [])].some((item) => !item.custom),
		sessionManager: { getEntries: () => conversation.entries },
		abort: () => void (proc.pi.aborts += proc.pi.running ? 1 : 0),
	};
	type Args = ConstructorParameters<typeof WindowExecutor>;
	const binding = {
		here: () => ({ sessionId: conversation.id, holds: conversation.holder === proc }),
		hold: () => {
			if (conversation.holder === proc) proc.held = true;
			return {} as ReturnType<LeaseBinding["hold"]>;
		},
		letGo: () => void (proc.held = false),
	};
	const window = new WindowExecutor(pi as unknown as Args[0], binding, () => ctx as unknown as ReturnType<Args[2]>, { pid: proc.pid }, (row) => row.created_by.left === undefined && pidAlive(world, row.created_by.pid), () => world.store.list(conversation.id), undefined, () => []);
	const produced = window.produced.bind(window);
	window.produced = (row) => {
		proc.vouched.add(row.id);
		produced(row);
	};
	proc.window = window;
	proc.executor = window;
	proc.ctx = ctx;
	return proc;
}

function backgroundProcess(world: World, base: Omit<Process, "executor">): Process {
	const proc = base as Process;
	const conversation = proc.conversation;
	proc.executor = {
		holds: () => proc.alive && conversation.holder === proc,
		proof: () => proofOf(conversation.id, () => conversation.entries, () => []),
		view: () => ({ kind: "held", blocked: (row) => (row.wake === "turn" ? "turn rows wait for a window" : undefined), claimLive: () => false, idle: true, inFlight: new Set<string>(), producerAlive: () => true, mine: () => false }),
		append: (row) => write(world, proc, { text: row.payload?.text ?? "", custom: true, customType: "pi-loops:trigger", copy: copyFor(world, proc, row.payload?.text ?? "", true), details: markDetails(markFor(row)) }),
		turn: () => {
			throw new Error("this world's background starts no turn (test/sim/held.ts has that)");
		},
		abort: () => undefined,
		abortWhenStarted: () => undefined,
		refused: () => undefined,
	};
	return proc;
}


export type PiMove = "start" | "write" | "settle" | "esc" | "refuse" | "type" | "enter" | "typeBehind" | "otherSends" | "otherRejected" | "steer";

export function piMoves(proc: Process): PiMove[] {
	const pi = proc.pi;
	const behind: PiMove[] = proc.mode === "rpc" ? ["typeBehind", "steer", "otherSends", "otherRejected"] : ["steer", "otherSends", "otherRejected"];
	if (pi.running) return pi.current ? ["write", "write", "settle", "esc", ...behind] : ["settle", "esc", ...behind];
	const enter: PiMove[] = pi.editor.text !== "" ? ["enter"] : [];
	const refuse: PiMove[] = pi.queue[0]?.custom === false ? ["refuse"] : [];
	return pi.queue.length ? ["start", "start", "start", ...refuse, "type", "type", "otherSends", ...enter] : ["type", ...enter];
}

export function piMove(world: World, proc: Process, move: PiMove): void {
	const pi = proc.pi;
	const window = proc.window!;
	const at = world.clock;
	switch (move) {
		case "start":
			pi.running = true;
			pi.startedAt = at;
			pi.current = pi.queue.shift();
			if (pi.current?.copy) pi.current.copy.leftQueueAt ??= at;
			window.agentStarted(at);
			break;
		case "write":
			write(world, proc, pi.current!);
			pi.current = undefined;
			break;
		case "refuse":
			leave(pi.queue.shift()?.copy, "refused", at);
			break;
		case "type":
			if (pi.editor.text !== "") {
				const words = `typed #${++world.made}.`;
				pi.editor.typed.push(words);
				pi.editor.text = paragraphs(pi.editor.text, words);
				break;
			}
			{
				const words = `typed #${++world.made}.`;
				window.inputSeen({ source: proc.mode === "tui" ? "interactive" : "rpc", text: words }, at);
				pi.running = true;
				pi.startedAt = at;
				window.agentStarted(at);
				write(world, proc, { text: words, custom: false });
			}
			break;
		case "typeBehind":
			{
				const words = `typed behind #${++world.made}.`;
				window.inputSeen({ source: "rpc", text: words, streamingBehavior: "followUp" }, at);
				pi.queue.push({ text: words, custom: false });
			}
			break;
		case "steer": {
			const sent = pi.editor.text !== "" ? pi.editor : undefined;
			if (sent) pi.editor = idlePi().editor;
			const item: Item = { text: sent ? sent.text : `steered #${++world.made}.`, custom: false, person: true, ...(sent ? { editor: sent } : {}) };
			window.inputSeen({ source: proc.mode === "tui" ? "interactive" : "rpc", text: item.text, streamingBehavior: "steer" }, at);
			const behindSteers = pi.queue.findIndex((queued) => !queued.person);
			pi.queue.splice(behindSteers === -1 ? pi.queue.length : behindSteers, 0, item);
			break;
		}
		case "otherRejected":
			window.inputSeen({ source: "extension", text: `another extension says #${++world.made}.` }, at);
			break;
		case "otherSends": {
			const item: Item = { text: `another extension says #${++world.made}.`, custom: false, extension: true };
			window.inputSeen({ source: "extension", text: item.text, ...(pi.running ? { streamingBehavior: "followUp" as const } : {}) }, at);
			if (pi.running) pi.queue.push(item);
			else {
				pi.running = true;
				pi.startedAt = at;
				window.agentStarted(at);
				write(world, proc, item);
			}
			break;
		}
		case "enter": {
			const sent = pi.editor;
			pi.editor = idlePi().editor;
			window.inputSeen({ source: "interactive", text: sent.text }, at);
			pi.running = true;
			pi.startedAt = at;
			window.agentStarted(at);
			write(world, proc, { text: sent.text, custom: false, editor: sent });
			break;
		}
		case "settle":
		case "esc": {
			if (pi.current) write(world, proc, pi.current);
			pi.current = undefined;
			const waiting = [...pi.kept.splice(0), ...pi.queue.splice(0)];
			let stopped = move === "esc" || pi.aborts > 0;
			while (!stopped && waiting.length) {
				write(world, proc, waiting.shift()!, waiting);
				stopped = pi.aborts > 0;
			}
			if (proc.mode === "tui") {
				const put = waiting.filter((item) => !item.custom).map((item) => ({ paragraph: world.rewrites ? `${REWRITTEN}${item.text}` : item.text, copy: item.copy }));
				for (const item of waiting) leave(item.copy, "dropped", at);
				for (const item of waiting) {
					if (!item.person) continue;
					if (item.editor) {
						pi.editor.typed.push(...item.editor.typed);
						pi.editor.put.push(...item.editor.put);
					} else pi.editor.typed.push(world.rewrites ? `${REWRITTEN}${item.text}` : item.text);
				}
				pi.editor.put.push(...put);
				pi.editor.text = paragraphs(...put.map((item) => item.paragraph), pi.editor.text);
				pi.editor.afterStop = pi.editor.text;
			} else {
				for (const item of waiting) if (item.copy) item.copy.gaveUp ??= "stop";
				pi.kept.push(...waiting);
			}
			toolCall(world, proc);
			Object.assign(pi, { running: false, aborts: 0, startedAt: undefined, turnOf: undefined, turnBy: undefined, capBy: undefined });
			window.agentEnded();
			window.settled(stopped);
			break;
		}
	}
}

export function clearQueue(world: World, conversation: Conversation, cancel: (target: string) => string): string[] | undefined {
	const page = live(conversation).find((proc) => proc.window && proc.mode === "rpc");
	if (!page) return undefined;
	const cancels = world.store.list(conversation.id).filter((row) => row.kind === "input").map((row) => cancel(row.id));
	world.clears.drawn++;
	world.clears.cancels += cancels.length;
	const pi = page.pi;
	for (const item of [...pi.kept.splice(0), ...(pi.running ? pi.queue.splice(0) : [])]) {
		leave(item.copy, "dropped", world.clock);
		if (item.copy) world.cleared.push(item.copy);
	}
	return cancels;
}

export function handOverOutside(world: World, proc: Process, row: Row): void {
	world.sending = { row, wake: "turn" };
	try {
		proc.window!.turn(row as Parameters<WindowExecutor["turn"]>[0], world.clock);
	} finally {
		world.sending = undefined;
	}
}


export interface Fault {
	crashAfter?: number;
	handOverThrows?: boolean;
	leaseLeavesAfter?: number;
	othersWriteBefore?: number;
}

function fuse(after = Infinity) {
	let left = after;
	const state = {
		blown: false,
		write(): void {
			if (state.blown || left-- <= 0) {
				state.blown = true;
				throw new Error("simulated crash: the process died before this write");
			}
		},
	};
	return state;
}

type Fuse = ReturnType<typeof fuse>;

function watchedStore(world: World, fuse: Fuse, remover?: Process, removed: () => void = () => undefined): RequestStore {
	const real = world.store;
	const watched: RequestStore = Object.create(real);
	watched.update = (sessionId, id, patch) => {
		fuse.write();
		return real.update(sessionId, id, patch);
	};
	watched.remove = (sessionId, ids) => {
		const gone = [...ids];
		fuse.write();
		const conversation = world.conversations.find((c) => c.id === sessionId)!;
		const rows = real.list(sessionId);
		for (const row of rows) {
			if (!gone.includes(row.id)) continue;
			const removal: Removal = { row, delivered: row.kind === "input" ? deliveredBy(world, row) : undefined, findings: findingsFor(world, row.id), dead: deadLines(world, row.id), audited: auditedExits(world, row.id), failures: failedHandOvers(world, row.id), buried: conversation.deleted, heldByRemover: !!remover && held(remover).some((copy) => copy.rowId === row.id && !copy.gaveUp && !copy.stopNamed) };
			const target = row.kind !== "input" && row.target && "id" in row.target ? row.target.id : undefined;
			if (target !== undefined) removal.named = { queued: rows.some((r) => r.id === target && r.kind === "input" && !deliveredBy(world, r)), inFlight: world.copies.some((c) => c.sessionId === sessionId && c.rowId === target && c.process.alive && (c.state === "held" || (c.state === "refused" && c.gaveUp !== "refused"))) };
			if (row.kind === "stop" && remover?.window) {
				const pi = remover.pi;
				removal.removerPi = { running: pi.running, startedAt: pi.startedAt, turnOf: pi.turnOf, aborted: pi.aborts > 0 };
				for (const item of [pi.current, ...pi.queue]) if (item?.copy && item.copy.rowId === target && item.copy.wake === "turn" && !item.copy.gaveUp) item.copy.stopNamed = true;
			}
			world.facts.removals.push(removal);
			for (const copy of world.cleared) if (copy.sessionId === sessionId && copy.rowId === row.id) world.clearedLeft.add(copy);
		}
		real.remove(sessionId, gone);
		removed();
	};
	watched.removeIf = (sessionId, id, when) => {
		const row = real.list(sessionId).find((r) => r.id === id);
		if (!row) return { outcome: "missing" };
		if (!when(row)) return { outcome: "kept", row };
		watched.remove(sessionId, [id]);
		return { outcome: "removed", row };
	};
	return watched;
}

function watchedSinks(world: World, fuse: Fuse): EngineSinks {
	return {
		jobs: { exists: (id) => world.jobs.get(id)?.exists ?? false, enabled: (id) => world.jobs.get(id)?.enabled ?? false, goalActive: (sessionId) => world.conversations.find((c) => c.id === sessionId)?.goalActive ?? false },
		inbox: {
			fileOnce: async (entry, id) => {
				fuse.write();
				return world.inbox.fileOnce(entry, id);
			},
			appendOnce: async (entry, key, opts) => {
				fuse.write();
				return world.inbox.appendOnce(entry, key, opts);
			},
		},
		audit: {
			appendAudit: (record) => {
				fuse.write();
				return world.audit.appendAudit(record);
			},
			listAudit: (limit, filter) => world.audit.listAudit(limit, filter),
		},
	};
}

export async function drainAs(world: World, proc: Process, tick: boolean, fault: Fault = {}): Promise<DrainResult | undefined> {
	const conversation = proc.conversation;
	const crash = fuse(fault.crashAfter);
	const inner = proc.executor;
	const number = ++world.drains;
	let settled = 0;
	let looks = 0;
	const rowSettled = (): void => {
		if (++settled !== fault.leaseLeavesAfter) return;
		const taker = live(conversation).find((other) => leaseMayMove(conversation, other));
		if (taker) moveLease(conversation, taker);
	};
	const looked = (): void => {
		if (++looks !== 1 + (fault.othersWriteBefore ?? NaN)) return;
		for (const other of live(conversation)) {
			if (other === proc || !other.window) continue;
			if (!other.pi.running && other.pi.queue.length) piMove(world, other, "start");
			if (other.pi.current) piMove(world, other, "write");
		}
	};
	const handOver = <T>(row: Row, wake: "turn" | "append", call: () => T): T => {
		crash.write();
		const turns = held(proc).filter((copy) => copy.wake === "turn" && !copy.gaveUp);
		const stillQueued = new Set(world.store.list(conversation.id).map((queued) => queued.id));
		const local = row.source === "goal";
		world.facts.handOvers.push({ drain: number, process: proc, row, wake, holds: conversation.holder === proc, queued: world.store.list(conversation.id).some((queued) => queued.id === row.id), producerRunsIt: local && row.created_by.left === undefined && pidAlive(world, row.created_by.pid), piRunning: proc.pi.running, turnsHeld: turns.length, textTurnsHeld: turns.filter((copy) => copy.provedByText && world.clock - copy.handedAt < GRACE_MS).length, pendingTurnsHeld: proc.pi.running ? 0 : proc.pi.queue.filter((item) => item.copy && item.copy.wake === "turn" && !item.copy.gaveUp && !item.copy.stopNamed && (item.custom ? stillQueued.has(item.copy.rowId) : world.clock - item.copy.handedAt < GRACE_MS)).length, written: world.copies.some((copy) => copy.sessionId === conversation.id && countsFor(world, copy) === row.id && answered(copy) && !copy.fromTheEditor && !copy.markLess), sentFromTheEditor: world.copies.some((copy) => copy.sessionId === conversation.id && copy.rowId === row.id && copy.state === "written" && copy.fromTheEditor === true) });
		world.sending = { row, wake };
		world.handOverThrows = fault.handOverThrows === true;
		let sent: T;
		try {
			sent = call();
		} catch (err) {
			world.threw.set(row.id, (world.threw.get(row.id) ?? 0) + 1);
			throw err;
		} finally {
			world.sending = undefined;
			world.handOverThrows = false;
		}
		rowSettled();
		return sent;
	};
	const executor: Executor = {
		holds: (sessionId) => {
			looked();
			return inner.holds(sessionId);
		},
		view: (sessionId) => inner.view(sessionId),
		proof: (sessionId) => inner.proof(sessionId),
		turn: (row, at) => handOver(row, "turn", () => inner.turn(row, at)),
		append: (row, wakeAgent) => handOver(row, "append", () => inner.append(row, wakeAgent)),
		abort: () => inner.abort(),
		abortWhenStarted: (id) => {
			for (const item of [proc.pi.current, ...proc.pi.kept, ...proc.pi.queue]) if (item?.copy && item.copy.rowId === id && !item.copy.gaveUp) item.copy.stopNamed = true;
			inner.abortWhenStarted(id);
		},
		refused: (id) => {
			for (const copy of held(proc)) if (copy.rowId === id) copy.gaveUp ??= "refused";
			inner.refused(id);
		},
	};
	const holder = conversation.holder === proc;
	try {
		const out = await drain(conversation.id, watchedStore(world, crash, proc, rowSettled), executor, world.clock, watchedSinks(world, crash), { tick });
		if (holder && conversation.holder === proc && !crash.blown) world.facts.drained.push(proc);
		return out;
	} catch (err) {
		if (!crash.blown) throw err;
		return undefined;
	} finally {
		if (crash.blown) {
			kill(world, proc);
			world.crashes++;
		}
	}
}

export async function buryAs(world: World, conversation: Conversation, crashAfter?: number): Promise<string[] | undefined> {
	const crash = fuse(crashAfter);
	try {
		return await bury(conversation.id, watchedStore(world, crash), watchedSinks(world, crash), "its conversation is gone");
	} catch (err) {
		if (!crash.blown) throw err;
		world.crashes++;
		return undefined;
	}
}

export async function atOnce<T>(world: World, acts: ReadonlyArray<() => Promise<T>>): Promise<T[]> {
	const calls = acts.map((act) => act());
	const first = await calls[0];
	world.time.tick(LOCK_WAIT_MS);
	world.clock += LOCK_WAIT_MS;
	return [first, await calls[1]];
}
