import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { PERSON_SEND_GRACE_MS } from "./engine.ts";
import { entriesReadable as fileEntriesReadable } from "./held-read.ts";
import { OWN_GROUP } from "./platform.ts";
import { DELIVERY_JOB_ID, holderAlive, type ProcessProbe, procStart, type SessionLease, sessionFileName, systemProbe } from "./lease.ts";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";
import { redact } from "./redact.ts";
import { realpathish } from "./paths.ts";
import { stamp } from "./schedule.ts";
import { piSessionFileName, readSessionHead, shortSessionId } from "./session-head.ts";
import { errorText } from "./error-text.ts";

export function guard<A extends unknown[]>(log: (line: string) => void, name: string, fn: (...args: A) => unknown): (...args: A) => void {
	const report = (err: any) => log(`pi-loops web: ${name}: ${err?.stack ?? errorText(err)}`);
	return (...args: A) => {
		try {
			const out = fn(...args);
			if (out instanceof Promise) out.catch(report);
		} catch (err) {
			report(err);
		}
	};
}


export interface PageChildOptions {
	cwd: string;
	piArgs: string[];
	version: string;
	log: (line: string) => void;
	onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
	stopAsked?: () => boolean;
	onNote?: (msg: any) => void;
	ring: () => Promise<unknown>;
	lineMax?: number;
}

export const PI_LINE_MAX = 64 * 1024 * 1024;

export interface OverlongLine {
	overlong: true;
	head: string;
}

export function jsonlLines(max = PI_LINE_MAX): (chunk: string) => (string | OverlongLine)[] {
	let buf = "";
	let dropping = false;
	return (chunk) => {
		const out: (string | OverlongLine)[] = [];
		let from = 0;
		for (let nl = chunk.indexOf("\n"); nl !== -1; from = nl + 1, nl = chunk.indexOf("\n", from)) {
			const line = buf + chunk.slice(from, nl);
			buf = "";
			if (dropping) dropping = false;
			else if (line.length - (line.endsWith("\r") ? 1 : 0) > max) out.push({ overlong: true, head: line.slice(0, 512) });
			else out.push(line.replace(/\r$/, ""));
		}
		if (dropping) return out;
		buf += chunk.slice(from);
		if (buf.length - (buf.endsWith("\r") ? 1 : 0) > max) {
			out.push({ overlong: true, head: buf.slice(0, 512) });
			buf = "";
			dropping = true;
		}
		return out;
	};
}

const ANSWER_HEAD = /^\{\s*"(?:id"\s*:\s*"([^"]{1,128})"\s*,\s*"type"\s*:\s*"response"|type"\s*:\s*"response"\s*,\s*"id"\s*:\s*"([^"]{1,128})")/;

const STDERR_KEEP = 8000;
const STDERR_SEND = 4000;
export function maskSecrets(text: any) {
	if (text === undefined || text === null) return text;
	return redact(String(text));
}


export const isDialog = (ev: any) => ev?.type === "extension_ui_request" && (ev.method === "confirm" || ev.method === "select" || ev.method === "input" || ev.method === "editor");

const MAX_PENDING_ASKS = 50;


export const NO_PI_LOOPS = "pi-loops is not loaded in this session";

const PAGE_CHILD_MARK = Symbol.for("pi-loops.page-child");
export function claimPageChild(env: NodeJS.ProcessEnv = process.env, proc: object = process): boolean {
	const marks = proc as { [PAGE_CHILD_MARK]?: true };
	const pageChild = env.PI_LOOPS_PAGE_CHILD === "1" || marks[PAGE_CHILD_MARK] === true;
	if (pageChild) {
		marks[PAGE_CHILD_MARK] = true;
		delete env.PI_LOOPS_PAGE_CHILD;
	}
	return pageChild;
}
export const COMMANDS_TTL_MS = 30_000;

function lastModelOf(entries: any[], leafId: any) {
	const byId = new Map((entries ?? []).filter((e) => e?.id).map((e) => [e.id, e]));
	for (let e = byId.get(leafId); e; e = e.parentId ? byId.get(e.parentId) : undefined) {
		if (e.type === "model_change" && e.provider && e.modelId) return { provider: e.provider, modelId: e.modelId };
		const m = e.type === "message" ? e.message : undefined;
		if (m?.role === "assistant" && m.provider && m.model) return { provider: m.provider, modelId: m.model };
	}
	return undefined;
}

export interface SnapshotExtra {
	requests: (sessionId: any, idle: boolean) => unknown[];
	automation: (cwd: string, sessionId: any) => unknown;
}

export class PageChild {
	readonly instance = randomUUID();
	readonly pi: ChildProcessByStdio<Writable, Readable, Readable>;
	readonly pid: number;
	readonly procStart: string | undefined;
	readonly cwd: string;
	readonly piArgs: string[];
	readonly log: (line: string) => void;
	readonly startedAt = Date.now();
	lastClientAt = Date.now();
	private readonly turn = new Set<"run" | "compaction">();
	get busy(): boolean {
		return this.turn.size > 0;
	}
	alive = true;
	private readonly opts: PageChildOptions;

	stderrTail = "";
	stderrDropped = 0;

	private nextId = 1;
	private readonly pending = new Map<string, (msg: any) => void>();
	private readonly toolCalls = new Set<string>();
	private readonly toolAsks = new Set<string>();

	entriesCache: { at: number; value: any } = { at: 0, value: undefined };

	live = {
		queue: { steering: [] as any[], followUp: [] as any[] },
		goal: undefined as any,
		lastPoll: undefined as any,
		runtime: undefined as any,
		lastError: undefined as any,
		refusedSend: undefined as { error: string; at: number } | undefined,
		pendingAsks: new Map<string, any>(),
	};

	catalog = {
		modelCatalog: [] as any[],
		thinkingLevels: [] as any[],
		commandList: [] as { name: string; description?: string; source?: string }[],
		piLoopsLoaded: undefined as boolean | undefined,
		commandsAt: 0,
	};

	sessionCwd: string;

	sessionFile: string | undefined;
	private fileSeen = false;
	sessionId: string | undefined;


	clients = new Set<http.ServerResponse>();
	backlog: any[] = [];

	eventSeq = 0;
	epoch = randomBytes(6).toString("hex");

	constructor(pi: ChildProcessByStdio<Writable, Readable, Readable>, opts: PageChildOptions) {
		if (pi.pid === undefined) throw new Error("pi has not started");
		this.pi = pi;
		this.opts = opts;
		this.pid = pi.pid;
		this.procStart = procStart(pi.pid);
		this.cwd = opts.cwd;
		this.piArgs = opts.piArgs;
		this.sessionCwd = opts.cwd;
		this.log = opts.log;
		const on = (name: string, fn: (...args: any[]) => unknown) => guard(this.log, name, fn);

		pi.on(
			"error",
			on("pi error", (err: Error) => this.log(`pi-loops web: pi ${this.pid}: ${err.message}`)),
		);
		pi.on(
			"exit",
			on("pi exit", (code: number | null, signal: NodeJS.Signals | null) => {
				this.alive = false;
				for (const answer of this.pending.values()) answer({ success: false, error: "pi is not running" });
				this.pending.clear();
				this.broadcast({ type: "pi_exit", code, signal, stderr: this.recentStderr(), ...(this.opts.stopAsked?.() ? { asked: true } : {}) });
				this.opts.onExit(code, signal);
			}),
		);

		pi.stderr.on(
			"data",
			on("pi stderr", (d: Buffer) => {
				process.stderr.write(maskSecrets(d.toString("utf8")));
				const all = Array.from(this.stderrTail + d.toString("utf8"));
				this.stderrDropped += Math.max(0, all.length - STDERR_KEEP);
				this.stderrTail = all.slice(-STDERR_KEEP).join("");
			}),
		);

		pi.stdin.on(
			"error",
			on("pi stdin", (err: any) => {
				this.alive = false;
				this.log(`pi-loops web: pi's input closed: ${errorText(err)}`);
			}),
		);

		pi.stdout.setEncoding("utf8");
		const lineMax = opts.lineMax ?? PI_LINE_MAX;
		const lines = jsonlLines(lineMax);
		pi.stdout.on(
			"data",
			on("pi stdout", (chunk: string) => {
				for (const line of lines(chunk)) {
					if (typeof line !== "string") {
						this.overlong(line.head, lineMax);
						continue;
					}
					if (!line.trim()) continue;
					let msg;
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}
					if (!msg || typeof msg !== "object") continue;
					if (msg.type === "response" && msg.id && this.pending.has(msg.id)) {
						this.pending.get(msg.id)?.(msg);
						this.pending.delete(msg.id);
						continue;
					}
					this.opts.onNote?.(msg);
					this.observe(msg);
					this.broadcast(msg);
				}
			}),
		);
	}

	recentStderr() {
		const kept = Array.from(maskSecrets(this.stderrTail.trim()) as string);
		if (!this.stderrDropped && kept.length <= STDERR_SEND) return kept.join("");
		const room = STDERR_SEND - 40;
		const shown = kept.slice(-room);
		return `… (${this.stderrDropped + kept.length - shown.length} chars dropped)\n${shown.join("")}`;
	}

	writeToPi(line: string) {
		if (!this.alive) return false;
		try {
			this.pi.stdin.write(line);
			return true;
		} catch (err: any) {
			this.log(`pi-loops web: could not write to pi: ${errorText(err)}`);
			return false;
		}
	}

	private overlong(head: string, max: number) {
		const m = ANSWER_HEAD.exec(head);
		const id = m?.[1] ?? m?.[2];
		const why = `pi answered with a line over ${Math.round(max / (1024 * 1024))} MiB, longer than the page reads`;
		this.log(`pi-loops web: ${why}${id ? ` (${id})` : ""}; dropped`);
		const answer = id ? this.pending.get(id) : undefined;
		if (!answer || !id) return;
		this.pending.delete(id);
		answer({ success: false, error: why });
	}

	entriesReadable(): boolean {
		if (!this.fileSeen && this.sessionFile && fs.existsSync(this.sessionFile)) this.fileSeen = true;
		return fileEntriesReadable(this.sessionFile, this.fileSeen);
	}

	rpc(command: object, timeoutMs = 60_000): Promise<any> {
		if (!this.alive) return Promise.resolve({ success: false, error: "pi is not running" });
		const id = `web-${this.nextId++}`;
		if (!this.writeToPi(`${JSON.stringify({ ...command, id })}\n`)) return Promise.resolve({ success: false, error: "pi is not running" });
		return new Promise((resolve) => {
			const timer = setTimeout(
				guard(this.log, "rpc timeout", () => {
					if (this.pending.delete(id)) resolve({ success: false, error: `timed out after ${timeoutMs}ms` });
				}),
				timeoutMs,
			);
			this.pending.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
		});
	}

	observe(ev: any) {
		const turn = (RPC_TURN_EVENTS as Record<string, readonly ["run" | "compaction", boolean]>)[ev.type];
		if (turn) {
			if (turn[1]) this.turn.add(turn[0]);
			else this.turn.delete(turn[0]);
		}
		if (ev.type === "tool_execution_start") this.toolCalls.add(String(ev.toolCallId));
		if (ev.type === "tool_execution_end") this.toolCalls.delete(String(ev.toolCallId));
		if (ev.type === "agent_end") {
			for (const id of this.toolAsks) this.live.pendingAsks.delete(id);
			this.toolAsks.clear();
			this.toolCalls.clear();
		}
		if (ev.type === "queue_update") this.live.queue = { steering: ev.steering ?? [], followUp: ev.followUp ?? [] };
		if (ev.type === "extension_error" && ev.event === "send_user_message" && typeof ev.error === "string" && ev.error) this.live.refusedSend = { error: ev.error, at: Date.now() };
		if (ev.type === "extension_error" && ev.event === "send_user_message") setTimeout(guard(this.log, "ring after a refused send", () => this.opts.ring()), PERSON_SEND_GRACE_MS + 500).unref();
		if (ev.type === "extension_ui_request") {
			if (isDialog(ev)) {
				const timed = typeof ev.timeout === "number" && ev.timeout > 0;
				const held = timed ? { ...ev, expiresAt: Date.now() + ev.timeout } : ev;
				this.live.pendingAsks.set(ev.id, held);
				if (this.toolCalls.size && timed) this.toolAsks.add(ev.id);
				if (timed) setTimeout(guard(this.log, "dialog timeout", () => this.live.pendingAsks.get(ev.id) === held && this.live.pendingAsks.delete(ev.id)), ev.timeout).unref();
				while (this.live.pendingAsks.size > MAX_PENDING_ASKS) this.live.pendingAsks.delete(this.live.pendingAsks.keys().next().value as string);
			}
		}
		if (ev.type === "entry_appended") {
			this.entriesCache = { at: 0, value: undefined };
			const entry = ev.entry;
			if (entry?.type !== "custom") return;
			if (entry.customType === "goal_state") this.live.goal = entry.data;
			if (entry.customType === "trigger_result") this.live.lastPoll = { ...entry.data, at: entry.timestamp };
			if (entry.customType === "pi_loops_snapshot") this.live.runtime = entry.data;
		}
	}

	async refreshCommands() {
		const commands = await this.rpc({ type: "get_commands" }, 10_000);
		if (commands?.success) {
			this.catalog.commandList = (commands.data?.commands ?? []).map((c: any) => ({ name: c.name, description: c.description, source: c.source }));
			this.catalog.piLoopsLoaded = this.catalog.commandList.some((c) => c.name === "pi-loops");
			this.catalog.commandsAt = Date.now();
		}
	}

	async refreshCatalog() {
		const [models, levels] = await Promise.all([
			this.rpc({ type: "get_available_models" }, 10_000),
			this.rpc({ type: "get_available_thinking_levels" }, 10_000),
			this.refreshCommands(),
		]);
		if (levels?.success) this.catalog.thinkingLevels = levels.data?.levels ?? [];
		if (models?.success) {
			this.catalog.modelCatalog = (models.data?.models ?? []).map((m: any) => ({
				id: m.id,
				provider: m.provider,
				name: m.name,
				images: Array.isArray(m.input) ? m.input.includes("image") : undefined,
				reasoning: !!m.reasoning,
				contextWindow: m.contextWindow,
				cost: m.cost ? { input: m.cost.input, output: m.cost.output } : undefined,
			}));
		}
	}

	async primeRuntime() {
		if (this.sessionFile === undefined) await this.identify();
		const entries = this.entriesReadable() ? await this.rpc({ type: "get_entries" }, 20_000) : undefined;
		if (entries?.success) {
			for (const e of entries.data?.entries ?? []) {
				if (e?.type === "custom" && e.customType === "pi_loops_snapshot") this.live.runtime = e.data;
				if (e?.type === "custom" && e.customType === "goal_state") this.live.goal = e.data;
			}
		}
		if (this.catalog.commandList.some((c) => c.name === "cron")) await this.rpc({ type: "prompt", message: "/cron snapshot" }, 20_000);
	}

	async identify() {
		const state = await this.rpc({ type: "get_state" }, 15_000);
		if (state?.success) this.adopt(state.data ?? {});
	}

	private adopt(s: any) {
		const cwd = s.cwd || this.cwd;
		this.sessionCwd = cwd;
		if (typeof s.sessionId === "string") this.sessionId = s.sessionId;
		if (typeof s.sessionFile === "string" && s.sessionFile && s.sessionFile !== this.sessionFile) {
			const switched = this.sessionFile !== undefined && realpathish(s.sessionFile) !== realpathish(this.sessionFile);
			this.sessionFile = s.sessionFile;
			this.fileSeen = false;
			if (switched) {
				this.startedOver(s.sessionFile);
				Promise.all([this.refreshCatalog(), this.primeRuntime()]).catch((err) => this.log(`pi-loops web: after a session switch: ${errorText(err)}`));
			}
		}
		return cwd;
	}

	async snapshot(extra: SnapshotExtra) {
		const state = await this.rpc({ type: "get_state" }, 15_000);
		const s = state?.success ? state.data : {};
		const cwd = this.adopt(s);
		return {
			ok: !!state?.success,
			sessionId: s.sessionId,
			sessionName: s.sessionName,
			sessionFile: s.sessionFile,
			cwd,
			model: s.model ? { id: s.model.id, provider: s.model.provider, label: `${s.model.provider}/${s.model.id}` } : undefined,
			modelCatalog: this.catalog.modelCatalog,
			thinkingLevels: this.catalog.thinkingLevels,
			seq: this.eventSeq,
			epoch: this.epoch,
			version: this.opts.version,
			thinkingLevel: s.thinkingLevel,
			busy: !!s.isStreaming,
			compacting: !!s.isCompacting,
			messageCount: s.messageCount ?? 0,
			requests: extra.requests(s.sessionId, !s.isStreaming && !s.isCompacting),
			queue: this.live.queue,
			goal: this.live.goal && { ...this.live.goal, condition: maskSecrets(this.live.goal.condition), lastReason: maskSecrets(this.live.goal.lastReason) },
			lastPoll: this.live.lastPoll,
			runtime: this.live.runtime,
			pendingAsks: [...this.live.pendingAsks.values()].map(({ expiresAt, ...ask }) => (expiresAt === undefined ? ask : { ...ask, timeout: Math.max(1, expiresAt - Date.now()) })),
			automation: extra.automation(cwd, s.sessionId),
			piAlive: this.alive,
		};
	}



	sessionsDir() {
		return this.sessionFile ? path.dirname(this.sessionFile) : undefined;
	}

	listSessionsHere(limit = 40) {
		const dir = this.sessionsDir();
		if (!dir) return [];
		let names;
		try {
			names = fs.readdirSync(dir);
		} catch {
			return [];
		}
		const out = [];
		for (const name of names.slice(0, 2000)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dir, name);
			let stat;
			try {
				stat = fs.statSync(file);
			} catch {
				continue;
			}
			if (!stat.isFile()) continue;
			out.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
		}
		out.sort((a, b) => b.mtimeMs - a.mtimeMs);
		const sessions = [];
		const open = this.sessionFile ? realpathish(this.sessionFile) : undefined;
		for (const entry of out.slice(0, limit)) {
			const head = readSessionHead(entry.file);
			if (!head) continue;
			sessions.push({ ...entry, ...head, current: realpathish(entry.file) === open });
		}
		return sessions;
	}

	newSessionPath() {
		const dir = this.sessionsDir();
		if (!dir) return undefined;
		return path.join(dir, piSessionFileName(new Date().toISOString(), randomUUID()));
	}

	async restoreModelOf(file: string) {
		if (!fileEntriesReadable(file)) return;
		const r = await this.rpc({ type: "get_entries" }, 20_000);
		if (!r?.success) return;
		const want = lastModelOf(r.data?.entries ?? [], r.data?.leafId);
		if (!want) return;
		const state = await this.rpc({ type: "get_state" }, 15_000);
		const now = state?.success ? state.data?.model : undefined;
		if (now && now.provider === want.provider && now.id === want.modelId) return;
		const answer = await this.rpc({ type: "set_model", provider: want.provider, modelId: want.modelId }, 20_000);
		if (answer?.success) return;
		this.log(`pi-loops web: ${path.basename(file)} was last on ${want.provider}/${want.modelId}, which this session could not go back to: ${answer?.error ?? "pi did not answer"}`);
	}

	async swapSession(file: string | undefined, { restoreModel = false, reopen = false } = {}) {
		if (!this.alive) return { success: false, error: "pi is not running" };
		if (!file && !reopen) return { success: false, error: "this session has no file on disk (pi was started with --no-session)" };
		const before = await this.rpc({ type: "get_state" }, 15_000);
		if (!before?.success) return { success: false, error: before?.error ?? "pi did not answer" };
		if (before.data?.isStreaming || before.data?.isCompacting) return { success: false, error: "a turn is running — stop it first" };
		const current = before.data?.sessionFile;
		if (reopen) file = current;
		if (!file) return { success: false, error: "this session has no file on disk (pi was started with --no-session)" };
		if (!reopen && current && realpathish(file) === realpathish(current)) return { success: false, error: "this is the session you are already in" };
		const answer = await this.rpc({ type: "switch_session", sessionPath: file }, 60_000);
		if (!answer?.success) return answer ?? { success: false, error: "pi did not answer" };
		if (answer.data?.cancelled) return { success: true, data: { cancelled: true } };

		this.startedOver(file);
		if (restoreModel) await this.restoreModelOf(file);
		await this.refreshCatalog();
		await this.primeRuntime();
		return answer;
	}

	startedOver(file: string) {
		this.epoch = randomBytes(6).toString("hex");
		this.backlog.length = 0;
		this.entriesCache = { at: 0, value: undefined };
		this.live.queue = { steering: [], followUp: [] };
		this.live.goal = undefined;
		this.live.lastPoll = undefined;
		this.live.runtime = undefined;
		this.live.lastError = undefined;
		this.live.pendingAsks.clear();
		this.sessionFile = file;
		this.fileSeen = false;
	}

	broadcast(event: any) {
		if (event && typeof event === "object") {
			event.seq = ++this.eventSeq;
			event.epoch = this.epoch;
		}
		this.backlog.push(event);
		if (this.backlog.length > 800) this.backlog.shift();
		const data = `data: ${JSON.stringify(event)}\n\n`;
		for (const res of this.clients) {
			try {
				res.write(data);
			} catch {
				this.clients.delete(res);
			}
		}
	}

	async cachedEntries() {
		if (Date.now() - this.entriesCache.at < 3_000 && this.entriesCache.value) return this.entriesCache.value;
		if (!this.entriesReadable()) return { success: false, error: "this conversation is too big to read here, or its file has moved" };
		const r = await this.rpc({ type: "get_entries" }, 30_000);
		this.entriesCache = { at: Date.now(), value: r };
		return r;
	}
}


export interface PageRecord {
	v: 1;
	sessionId: string;
	cwd: string;
	pid: number;
	procStart?: string;
	startedAt: string;
	lastClientAt: string;
	server: { pid: number; procStart?: string };
	piArgs: string[];
}

export function parsePageRecord(text: string): PageRecord | undefined {
	let v: any;
	try {
		v = JSON.parse(text);
	} catch {
		return undefined;
	}
	const pid = (n: unknown) => Number.isInteger(n) && (n as number) > 0;
	if (!v || typeof v !== "object" || v.v !== 1 || typeof v.sessionId !== "string" || typeof v.cwd !== "string" || !pid(v.pid)) return undefined;
	if (typeof v.startedAt !== "string" || typeof v.lastClientAt !== "string" || !v.server || !pid(v.server.pid)) return undefined;
	return { ...v, piArgs: stringList(v.piArgs) ?? [] } as PageRecord;
}

function stringList(v: unknown): string[] | undefined {
	return Array.isArray(v) && v.every((a) => typeof a === "string") ? v : undefined;
}

export type ChildView = { sessionId: string; clients: number; busy: boolean; pendingAsks: number; unsentPersonRows: number; lastClientAt: number };

export const PAGE_IDLE_MS = 15 * 60_000;
export const PAGE_CAP = 6;
export const PAGE_STREAMS_PER_CHILD = 16;
export const PAGE_STREAMS_TOTAL = 32;
export const PAGE_CRASH_BUDGET = { count: 3, windowMs: 5 * 60_000 };

const idle = (c: ChildView) => c.clients === 0 && !c.busy && c.pendingAsks === 0 && c.unsentPersonRows === 0;

export function decideChildStops(children: readonly ChildView[], now: number, opts: { idleMs: number; cap: number; opening?: string }): { stop: string[]; full?: true } {
	const stop = children.filter((c) => idle(c) && now - c.lastClientAt > opts.idleMs).map((c) => c.sessionId);
	if (opts.opening === undefined || children.some((c) => c.sessionId === opts.opening)) return { stop };
	const left = children.filter((c) => !stop.includes(c.sessionId));
	const over = left.length - opts.cap + 1;
	if (over <= 0) return { stop };
	const spare = left.filter(idle).sort((a, b) => a.lastClientAt - b.lastClientAt);
	stop.push(...spare.slice(0, over).map((c) => c.sessionId));
	return spare.length >= over ? { stop } : { stop, full: true };
}

export function decideOrphan(rec: PageRecord, self: { pid: number; procStart?: string }, probe: ProcessProbe): "ours" | "gone" | "wait-then-stop" {
	const alive = (pid: number, start: string | undefined) => holderAlive({ pid, procStart: start, acquiredAt: rec.startedAt }, probe);
	if (rec.server.pid === self.pid && (rec.server.procStart === undefined || self.procStart === undefined || rec.server.procStart === self.procStart)) return "ours";
	if (rec.server.pid !== self.pid && alive(rec.server.pid, rec.server.procStart)) return "ours";
	return alive(rec.pid, rec.procStart) ? "wait-then-stop" : "gone";
}

export function decideOpen(
	i: { child?: ChildView; heldTurn?: { runId: string; label: string }; lease?: Partial<Pick<SessionLease, "holder">>; fileMissing?: boolean; crashes: readonly number[]; now: number },
	probe: ProcessProbe = systemProbe,
): { kind: "reuse" } | { kind: "start" } | { kind: "wait-background"; runId: string; label: string } | { kind: "wait-terminal"; pid: number } | { kind: "crash-looping" } {
	if (i.child) return { kind: "reuse" };
	if (i.heldTurn) return { kind: "wait-background", runId: i.heldTurn.runId, label: i.heldTurn.label };
	const holder = i.lease?.holder;
	if (holder?.kind === "host" && holder.busy && holderAlive(holder, probe)) return { kind: "wait-background", runId: holder.busy.runId, label: holder.busy.jobId === DELIVERY_JOB_ID ? DELIVERY_LABEL : holder.busy.runId.slice(0, 12) };
	if (i.fileMissing && holder?.kind === "terminal" && holder.page !== true && holderAlive(holder, probe)) return { kind: "wait-terminal", pid: holder.pid };
	if (i.crashes.filter((at) => i.now - at < PAGE_CRASH_BUDGET.windowMs).length >= PAGE_CRASH_BUDGET.count) return { kind: "crash-looping" };
	return { kind: "start" };
}

export interface ChildPoolOptions {
	dir: string;
	command: () => { command: string; args: string[] };
	env: NodeJS.ProcessEnv;
	version: string;
	log: (line: string) => void;
	ring: (child: PageChild) => Promise<unknown>;
	onNote?: (child: PageChild, msg: any) => void;
	onExit?: (child: PageChild, code: number | null, signal: NodeJS.Signals | null) => void;
	unsent?: (child: PageChild) => number;
	probe?: ProcessProbe;
	now?: () => number;
}

export interface OpenHow {
	sessionId?: string;
	sessionFile?: string;
	cwd: string;
	piArgs: string[];
}

export const RPC_TURN_EVENTS = {
	agent_start: ["run", true],
	agent_settled: ["run", false],
	compaction_start: ["compaction", true],
	compaction_end: ["compaction", false],
} as const;

export const DELIVERY_LABEL = "a message delivery";

const NO_ID_YET = "\u0000new";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ChildPool {
	readonly idleMs: number;
	private readonly opts: ChildPoolOptions;
	private readonly probe: ProcessProbe;
	private readonly now: () => number;
	private readonly self: { pid: number; procStart?: string };
	private readonly children = new Map<string, PageChild>();
	private readonly starting = new Map<string, Promise<PageChild>>();
	private readonly moved = new Map<string, string>();
	private readonly startedFresh = new WeakMap<PageChild, string>();
	private readonly reaping = new Map<string, Promise<void>>();
	private readonly exits = new Map<string, { at: number[]; stderr: string }>();
	private readonly asked = new WeakSet<PageChild>();
	private readonly written = new WeakMap<PageChild, number>();
	private readonly naming = new WeakMap<PageChild, Promise<void>>();
	private reaped: Promise<void>;

	constructor(opts: ChildPoolOptions) {
		this.opts = opts;
		this.probe = opts.probe ?? systemProbe;
		this.now = opts.now ?? Date.now;
		this.idleMs = PAGE_IDLE_MS;
		this.self = { pid: process.pid, procStart: procStart(process.pid) };
		this.reaped = this.reap();
	}

	private recordFile(key: string) {
		return path.join(this.opts.dir, "pages", `${sessionFileName(key)}.json`);
	}

	private underLock<T>(fn: () => T): T {
		return withFileLockSync(path.join(this.opts.dir, "pages.lock"), fn);
	}

	private writeRecord(key: string, child: PageChild) {
		const rec: PageRecord = { v: 1, sessionId: key, cwd: child.cwd, pid: child.pid, procStart: child.procStart, startedAt: stamp(child.startedAt), lastClientAt: stamp(child.lastClientAt), server: this.self, piArgs: child.piArgs };
		this.underLock(() => writeFileAtomic(this.recordFile(key), `${JSON.stringify(rec, null, 2)}\n`, 0o600));
		this.written.set(child, this.now());
	}

	private argsFile(sessionId: string) {
		return path.join(this.opts.dir, "pages", "args", `${sessionFileName(sessionId)}.json`);
	}

	recordArgs(sessionId: string, piArgs: string[]) {
		writeFileAtomic(this.argsFile(sessionId), `${JSON.stringify(piArgs)}\n`, 0o600);
	}

	argsOf(sessionId: string): string[] {
		let text;
		try {
			text = fs.readFileSync(this.argsFile(sessionId), "utf8");
		} catch {
			return [];
		}
		try {
			return stringList(JSON.parse(text)) ?? [];
		} catch {
			return [];
		}
	}

	private removeRecord(key: string, pid: number) {
		this.underLock(() => {
			const file = this.recordFile(key);
			let text;
			try {
				text = fs.readFileSync(file, "utf8");
			} catch {
				return;
			}
			const rec = parsePageRecord(text);
			if (!rec || rec.pid === pid) fs.rmSync(file, { force: true });
		});
	}

	async open(how: OpenHow): Promise<PageChild> {
		if (how.sessionId !== undefined) {
			const id = sessionFileName(how.sessionId);
			if (how.sessionFile !== undefined && fs.existsSync(how.sessionFile)) this.moved.delete(id);
			const have = this.get(id);
			if (have) return have;
			const pending = this.starting.get(id);
			if (pending) return pending;
			const started = this.start(how);
			this.starting.set(id, started);
			started.then(
				() => this.starting.delete(id),
				() => this.starting.delete(id),
			);
			return started;
		}
		return this.start(how);
	}

	private async start(how: OpenHow): Promise<PageChild> {
		const orphan = how.sessionId === undefined ? undefined : this.reaping.get(how.sessionId);
		if (orphan) await orphan;
		const room = decideChildStops(this.views(), this.now(), { idleMs: this.idleMs, cap: PAGE_CAP, opening: how.sessionId ?? NO_ID_YET });
		await Promise.all(room.stop.map((id) => this.stop(id, "to make room")));
		if (room.full) throw new Error(`${PAGE_CAP} conversations are open in the page and none of them is idle; close one to open another`);

		const { command, args } = this.opts.command();
		const resumable = how.sessionFile !== undefined && fs.existsSync(how.sessionFile);
		if (how.sessionFile && !resumable) this.opts.log(`pi-loops web: ${how.sessionId ? shortSessionId(how.sessionId) : "a conversation"} has no file yet (${how.sessionFile}); pi starts a new conversation in ${how.cwd}`);
		const argv = [...args, "--mode", "rpc", ...(resumable ? ["--session", how.sessionFile as string] : []), ...how.piArgs];
		const pi = spawn(command, argv, { cwd: how.cwd, env: { ...this.opts.env, PI_LOOPS_PAGE_CHILD: "1" }, stdio: ["pipe", "pipe", "pipe"], ...OWN_GROUP });
		const child = await new Promise<PageChild>((resolve, reject) => {
			const failed = (err: Error) => {
				const line = `could not start pi: ${err.message}; set PI_BIN to pi's path, or PATH in the LaunchAgent that starts pi-loops`;
				this.opts.log(line);
				reject(new Error(line));
			};
			pi.once("error", failed);
			pi.once("spawn", () => {
				pi.off("error", failed);
				try {
					resolve(this.adopt(pi, how));
				} catch (err) {
					reject(err);
				}
			});
		});
		if (how.sessionId !== undefined && !resumable) this.startedFresh.set(child, sessionFileName(how.sessionId));
		this.naming.set(
			child,
			child
				.identify()
				.then(() => void this.follow(child))
				.catch((err: any) => this.opts.log(`pi-loops web: asking pi ${child.pid} which session it is in: ${errorText(err)}`)),
		);
		child
			.refreshCatalog()
			.then(() => child.primeRuntime())
			.catch((err: any) => this.opts.log(`pi-loops web: asking pi ${child.pid} what it offers: ${errorText(err)}`));
		return child;
	}

	private adopt(pi: ChildProcessByStdio<Writable, Readable, Readable>, how: OpenHow): PageChild {
		const child: PageChild = new PageChild(pi, {
			cwd: how.cwd,
			piArgs: how.piArgs,
			version: this.opts.version,
			log: this.opts.log,
			ring: () => this.opts.ring(child),
			onNote: this.opts.onNote ? (msg) => this.opts.onNote?.(child, msg) : undefined,
			onExit: (code, signal) => this.exited(child, code, signal),
			stopAsked: () => this.asked.has(child),
		});
		const key = how.sessionId ?? `new-${child.pid}`;
		this.children.set(key, child);
		this.writeRecord(key, child);
		if (how.sessionId !== undefined) this.recordArgs(key, how.piArgs);
		return child;
	}

	private exited(child: PageChild, code: number | null, signal: NodeJS.Signals | null) {
		const key = this.keyOf(child);
		if (key !== undefined) {
			this.children.delete(key);
			this.removeRecord(key, child.pid);
			for (const [from, to] of this.moved) if (to === key) this.moved.delete(from);
			if (!this.asked.has(child)) {
				const was = this.exits.get(key);
				this.exits.set(key, { at: [...(was?.at ?? []), this.now()].slice(-PAGE_CRASH_BUDGET.count * 2), stderr: child.recentStderr() });
			}
		}
		this.opts.onExit?.(child, code, signal);
	}

	private keyFor(sessionId: string): string {
		if (this.children.has(sessionId)) return sessionId;
		const to = this.moved.get(sessionId);
		return to !== undefined && this.children.has(to) ? to : sessionId;
	}

	get(sessionId: string): PageChild | undefined {
		return this.children.get(this.keyFor(sessionId));
	}

	has(sessionId: string): boolean {
		return this.children.has(this.keyFor(sessionId)) || this.starting.has(sessionId);
	}

	forgetMove(sessionId: string): void {
		this.moved.delete(sessionId);
	}

	list(): PageChild[] {
		return [...this.children.values()];
	}

	async named(child: PageChild): Promise<string | undefined> {
		await this.naming.get(child);
		return this.keyOf(child);
	}

	keyOf(child: PageChild): string | undefined {
		for (const [key, c] of this.children) if (c === child) return key;
		return undefined;
	}

	touch(sessionId: string) {
		const key = this.keyFor(sessionId);
		const child = this.children.get(key);
		if (!child) return;
		const now = this.now();
		child.lastClientAt = now;
		if (now - (this.written.get(child) ?? 0) >= 60_000) this.writeRecord(key, child);
	}

	rekey(from: string, to: string): boolean {
		const child = this.children.get(from);
		if (!child || from === to) return false;
		try {
			sessionFileName(to);
		} catch {
			this.opts.log(`pi-loops web: pi ${child.pid} says it is in session ${JSON.stringify(to)}, which is not a usable id; it stays at ${from}`);
			return false;
		}
		const other = this.children.get(to);
		if (other && other !== child) {
			this.opts.log(`pi-loops web: pi ${child.pid} moved to ${to}, which pi ${other.pid} already has open; it stays at ${from}`);
			return false;
		}
		this.children.delete(from);
		this.children.set(to, child);
		if (this.startedFresh.get(child) === from) this.moved.set(from, to);
		this.startedFresh.delete(child);
		this.writeRecord(to, child);
		this.recordArgs(to, child.piArgs);
		this.removeRecord(from, child.pid);
		return true;
	}

	follow(child: PageChild): boolean {
		const from = this.keyOf(child);
		const to = child.sessionId;
		if (from === undefined || to === undefined || from === to || !this.rekey(from, to)) return false;
		child.broadcast({ type: "page_moved", sessionId: to });
		return true;
	}

	views(): ChildView[] {
		return [...this.children].map(([sessionId, c]) => ({
			sessionId,
			clients: c.clients.size,
			busy: c.busy,
			pendingAsks: c.live.pendingAsks.size,
			unsentPersonRows: this.opts.unsent?.(c) ?? 0,
			lastClientAt: c.lastClientAt,
		}));
	}

	async sweep(now = this.now()): Promise<string[]> {
		const { stop } = decideChildStops(this.views(), now, { idleMs: this.idleMs, cap: PAGE_CAP });
		await Promise.all(stop.map((id) => this.stop(id, "idle")));
		return stop;
	}

	async stop(sessionId: string, why: string): Promise<void> {
		const child = this.children.get(this.keyFor(sessionId));
		if (!child) return;
		this.opts.log(`pi-loops web: stopping pi ${child.pid} of ${sessionId} (${why})`);
		await this.terminate(child, 15_000);
	}

	async stopAll(): Promise<void> {
		await Promise.all(this.list().map((child) => this.terminate(child, 8_000)));
	}

	private terminate(child: PageChild, graceMs: number): Promise<void> {
		this.asked.add(child);
		if (child.pi.exitCode !== null || child.pi.signalCode !== null) return Promise.resolve();
		return new Promise((resolve) => {
			const kill = setTimeout(
				guard(this.opts.log, "stop", () => {
					this.opts.log(`pi-loops web: pi ${child.pid} did not quit in ${graceMs / 1000}s; killing it`);
					child.pi.kill("SIGKILL");
				}),
				graceMs,
			);
			child.pi.once("exit", () => {
				clearTimeout(kill);
				resolve();
			});
			child.pi.kill("SIGTERM");
		});
	}

	crashes(sessionId: string): number[] {
		return [...(this.exits.get(sessionId)?.at ?? [])];
	}

	lastWords(sessionId: string): string {
		return this.exits.get(sessionId)?.stderr ?? "";
	}

	clearCrashes(sessionId: string) {
		this.exits.delete(sessionId);
	}

	reapOrphans(): Promise<void> {
		return this.reaped;
	}

	reapLeft(): Promise<void> {
		this.reaped = Promise.all([this.reaped, this.reap()]).then(() => undefined);
		return this.reaped;
	}

	private reap(): Promise<void> {
		const dir = path.join(this.opts.dir, "pages");
		let names: string[];
		try {
			names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
		} catch {
			return Promise.resolve();
		}
		const each = names.map((name) => {
			const file = path.join(dir, name);
			let rec: PageRecord | undefined;
			try {
				rec = parsePageRecord(fs.readFileSync(file, "utf8"));
			} catch {
				return Promise.resolve();
			}
			if (!rec) {
				this.opts.log(`pi-loops web: ${name} is not a page record; removed`);
				fs.rmSync(file, { force: true });
				return Promise.resolve();
			}
			const found = rec;
			const verdict = decideOrphan(found, this.self, this.probe);
			if (verdict === "ours") return Promise.resolve();
			const stopped = verdict === "gone" ? Promise.resolve() : this.stopOrphan(found);
			const done = stopped.then(() => {
				this.reaping.delete(found.sessionId);
				this.underLock(() => {
					const now = (() => {
						try {
							return parsePageRecord(fs.readFileSync(file, "utf8"));
						} catch {
							return undefined;
						}
					})();
					if (now?.pid === found.pid) fs.rmSync(file, { force: true });
				});
			});
			this.reaping.set(found.sessionId, done);
			return done;
		});
		return Promise.all(each).then(
			() => undefined,
			(err: any) => this.opts.log(`pi-loops web: stopping what an earlier pi-loops left: ${errorText(err)}`),
		);
	}

	private async stopOrphan(rec: PageRecord) {
		const still = () => decideOrphan(rec, this.self, this.probe) === "wait-then-stop";
		const signal = (sig: NodeJS.Signals) => {
			try {
				process.kill(rec.pid, sig);
			} catch (err: any) {
				if (err?.code !== "ESRCH") this.opts.log(`pi-loops web: ${sig} to pi ${rec.pid}: ${errorText(err)}`);
			}
		};
		this.opts.log(`pi-loops web: stopping pi ${rec.pid} of ${rec.sessionId}, left running by an earlier pi-loops`);
		signal("SIGTERM");
		for (const deadline = Date.now() + 15_000; still() && Date.now() < deadline; ) await sleep(100);
		if (still()) signal("SIGKILL");
	}
}
