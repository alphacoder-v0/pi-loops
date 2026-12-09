import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DEAD_AFTER_ATTEMPTS, formatWait, heldTurnFor, stopRow } from "./engine.ts";
import { snapshotLoopLabel } from "./job-lines.ts";
import { plural } from "./plural.ts";
import { type ConversationId, parseLane } from "./lane.ts";
import { type LeaseStore, type ProcessProbe, holderAlive, holderKind } from "./lease.ts";
import { conversationLabel, shortSessionId } from "./session-head.ts";
import { previewRedacted, redact } from "./redact.ts";
import type { RequestStore, Row, UnclaimedRow } from "./requests.ts";
import { formatLocal, stamp } from "./schedule.ts";
import type { RunRecord, RunRequester } from "./store.ts";
import type { RunList } from "./run-list.ts";
import { errorText } from "./error-text.ts";

/** A new name on purpose: a 0.22 pi-loops talks to `host.sock`, and only to its own kind of host. */
export const HOST_SOCKET = "host-service.sock";
const MAX_UNIX_SOCKET_PATH = 100;
const HOST_PIPE_PREFIX = "\\\\.\\pipe\\";

export function hostSocketPath(dir: string, platform: NodeJS.Platform = process.platform): string {
	const preferred = path.join(dir, HOST_SOCKET);
	if (platform === "win32") {
		const digest = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 24);
		return `${HOST_PIPE_PREFIX}pi-loops-${digest}`;
	}
	if (Buffer.byteLength(preferred) <= MAX_UNIX_SOCKET_PATH) return preferred;
	const digest = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 16);
	return path.join(os.tmpdir(), `pi-loops-${process.getuid?.() ?? "u"}`, `host-service-${digest}.sock`);
}

function prepareSocketDir(socketPath: string, log?: (message: string) => void): boolean {
	if (process.platform === "win32") return true;
	const parent = path.dirname(socketPath);
	try {
		fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
		const st = fs.lstatSync(parent);
		if (!st.isDirectory()) return fail(`${parent} is not a directory`);
		if (st.uid !== (process.getuid?.() ?? st.uid)) return fail(`${parent} belongs to another user`);
		if (st.mode & 0o077) {
			fs.chmodSync(parent, 0o700);
			if (fs.lstatSync(parent).mode & 0o077) return fail(`${parent} is readable by other users`);
		}
		return true;
	} catch (err: any) {
		return fail(errorText(err));
	}
	function fail(reason: string): boolean {
		log?.(`control channel: refusing to listen — ${reason}`);
		return false;
	}
}

export function ownedSocket(socketPath: string): boolean {
	if (process.platform === "win32") return socketPath.startsWith(HOST_PIPE_PREFIX);
	try {
		// lstat, so a symlink pointing at someone else's socket is rejected rather than followed.
		const st = fs.lstatSync(socketPath);
		return st.isSocket() && st.uid === (process.getuid?.() ?? st.uid);
	} catch {
		return false;
	}
}

export function channelNeedsRebind(input: { present: boolean; ours: boolean; listening: boolean }): boolean {
	if (input.present && !input.ours) return false;
	if (input.present && input.ours && input.listening) return false;
	return true;
}

export interface RecentRun {
	job: string;
	at: string;
	ok: boolean;
	stopped?: true;
	byPerson?: true;
	error?: string;
	cost?: number;
}

export function recentRun(r: RunRecord): RecentRun {
	const stopped = r.stoppedBy === "person" || r.aborted === true;
	return {
		job: r.jobName ?? r.jobId,
		at: r.finishedAt,
		ok: r.ok,
		...(stopped ? { stopped: true as const, ...(r.stoppedBy === "person" ? { byPerson: true as const } : {}) } : { error: r.error ? previewRedacted(r.error, 100) : undefined }),
		cost: r.usage?.cost,
	};
}

export interface HostSnapshot {
	pid: number;
	host: string;
	startedAt: string;
	startedBy?: string;
	model?: string;
	version?: string;
	handover?: { line: string; failed?: true; why?: string };
	sessions?: Array<{ sessionId: string; pid: number; mode?: string; page?: { tabs: number; idleMs: number }; title?: string }>;
	runs: Array<{ runId: string; label: string; jobId: string; startedAt: string; promptPreview: string; sessionFile?: string }>;
	checks: Array<{ traceId: string; sourceLabel: string; eventLabel: string; startedAt: string; cwd: string }>;
	jobs: { enabled: number; total: number };
	slots?: { inUse: number; limit: number };
	rules: { enabled: number; total: number };
	inboxNew: number;
	mcp: Array<{ name: string; state: string; lastError?: string }>;
	recent?: RecentRun[];
	failing?: Array<{ job: string; error: string }>;
	nextDue?: string;
	budget?: { spent: number; cap: number };
	page?: string;
	pageOpen?: number;
	pageWaiting?: string;
	lastPolls?: Array<{ at: string; cwd: string; outcome: string; traceId: string; sourceLabel: string; eventLabel: string; summary: string }>;
	notices?: Notice[];
	requests?: RequestQueue[];
}

export interface RequestQueue {
	sessionId: string;
	count: number;
	oldest: string;
	dead: number;
	holder: { kind: "terminal"; pid: number } | { kind: "host" } | { kind: "nobody" };
}

export function requestQueues(store: Pick<RequestStore, "sessions" | "list">, leases: Pick<LeaseStore, "read">, probe?: ProcessProbe): RequestQueue[] {
	return store
		.sessions()
		.sort()
		.flatMap((sessionId): RequestQueue[] => {
			const rows = store.list(sessionId).filter((row) => !row.run);
			if (!rows.length) return [];
			const holder = leases.read(sessionId)?.holder;
			const live = holder && holderAlive(holder, probe) ? holder : undefined;
			return [
				{
					sessionId,
					count: rows.length,
					oldest: rows.map((r) => r.created_at).sort((a, b) => Date.parse(a) - Date.parse(b))[0],
					dead: rows.filter((r) => r.attempts >= DEAD_AFTER_ATTEMPTS).length,
					holder: !live ? { kind: "nobody" } : holderKind(live) === "host" ? { kind: "host" } : { kind: "terminal", pid: live.pid },
				},
			];
		});
}

export function requestLines(queues: readonly RequestQueue[], now: number, opts: { where?: boolean } = {}): string[] {
	if (!queues.length) return [];
	const total = queues.reduce((n, q) => n + q.count, 0);
	const dead = queues.reduce((n, q) => n + q.dead, 0);
	const undelivered = (n: number) => `${n} could not be delivered`;
	const where = (q: RequestQueue) => (q.holder.kind === "terminal" ? `open in pid ${line(q.holder.pid)}` : q.holder.kind === "host" ? "in the background" : "closed");
	const head = `  ${plural(total, "message")} waiting for ${plural(queues.length, "conversation")}${dead ? `, ${undelivered(dead)}` : ""}`;
	return [head, ...queues.map((q) => `    ${shortSessionId(line(q.sessionId))}: ${line(q.count)} waiting · oldest ${formatWait(now - Date.parse(q.oldest))}${q.dead ? ` · ${undelivered(q.dead)}` : ""}${opts.where === false ? "" : ` · ${where(q)}`}`)];
}

export interface Notice {
	seq: number;
	at: string;
	text: string;
	cwd?: string;
}

export const NOTICES_KEPT = 50;
const NOTICE_REPEAT_MS = 60 * 60 * 1000;
const NOTICE_RECENT_MS = 10 * 60 * 1000;

export function keepNotice(kept: Notice[], seq: number, text: string, cwd: string | undefined, now: number): number {
	const clean = redact(text);
	if (kept.some((n) => n.text === clean && n.cwd === cwd && now - Date.parse(n.at) < NOTICE_REPEAT_MS)) return seq;
	kept.push({ seq: seq + 1, at: stamp(now), text: clean, ...(cwd ? { cwd } : {}) });
	while (kept.length > NOTICES_KEPT) kept.shift();
	return seq + 1;
}

export function noticesToShow(notices: Notice[], seen: { pid: number; seq: number } | undefined, pid: number, cwd: string, sameProject: (a: string, b: string) => boolean, now: number = Date.now()): { show: Notice[]; seen: { pid: number; seq: number } } {
	const last = notices.reduce((max, n) => Math.max(max, n.seq), 0);
	const mine = (n: Notice) => !n.cwd || sameProject(n.cwd, cwd);
	if (!seen) return { show: notices.filter((n) => mine(n) && now - Date.parse(n.at) < NOTICE_RECENT_MS), seen: { pid, seq: last } };
	const after = seen.pid === pid ? seen.seq : 0;
	return { show: notices.filter((n) => n.seq > after && mine(n)), seen: { pid, seq: Math.max(after, last) } };
}

export type HostRequest =
	| { op: "status" }
	| { op: "abort"; runId?: string; traceId?: string }
	| { op: "stop"; reason?: StopReason }
	| { op: "upgrade" }
	| { op: "handover" }
	| { op: "run"; jobId: string; requestedBy?: RunRequester }
	| { op: "ring"; note: string }
	| PageOpenRequest
	| { op: "pair" };
export type PageOpenRequest = { op: "page-open"; cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[]; openFile?: boolean; copyKey?: boolean };
export const COPY_KEY_MS = 10 * 60_000;
export type StopReason = "stop" | "restart" | "upgrade";

export type HandoverAnswer = "go" | "none" | "under way" | "waiting";

export const ALREADY_LEAVING = "already leaving";
export const NOT_LEAVING = "not leaving";

export type HostResponse =
	| { ok: true; note?: typeof ALREADY_LEAVING | typeof NOT_LEAVING; handover?: HandoverAnswer; snapshot?: HostSnapshot; aborted?: boolean; stopping?: "run" | "row"; ran?: true | string; url?: string; sessionId?: string; openKey?: string; openFile?: string; copyKey?: string; reused?: true; ignoredArgs?: string[]; code?: string; addresses?: string[] }
	| { ok: false; error: string };
export type PageOpened = { url: string; sessionId: string; openKey: string; openFile?: string; copyKey?: string; reused?: true; ignoredArgs?: string[] } | { error: string };

export const API_KEY_REFUSAL = "--api-key would be kept on disk with the page's pi arguments; set the provider's environment variable (for example ANTHROPIC_API_KEY or OPENAI_API_KEY) before pi-loops starts, or log in with pi's /login in a terminal";

const NOT_A_WINDOW = ["--mode", "-p", "--print", "--session-dir"];

export function pageOpenRefusal(req: Partial<PageOpenRequest>): string | undefined {
	if (typeof req.cwd !== "string" || !path.isAbsolute(req.cwd) || !isDirectory(req.cwd)) return "page-open needs cwd, an absolute path to a directory";
	if (!Array.isArray(req.piArgs) || !req.piArgs.every((a) => typeof a === "string")) return "page-open needs piArgs, a list of strings";
	for (const arg of req.piArgs) {
		if (arg === "--api-key" || arg.startsWith("--api-key=")) return API_KEY_REFUSAL;
		const flag = NOT_A_WINDOW.find((f) => arg === f || arg.startsWith(`${f}=`));
		if (flag) return `${flag} would make the child something other than a window`;
	}
	if (req.sessionId !== undefined && typeof req.sessionId !== "string") return "page-open: sessionId must be a string";
	if (req.sessionFile !== undefined && (typeof req.sessionFile !== "string" || !path.isAbsolute(req.sessionFile))) return "page-open: sessionFile must be an absolute path";
	if (req.openFile !== undefined && typeof req.openFile !== "boolean") return "page-open: openFile must be true or false";
	if (req.copyKey !== undefined && typeof req.copyKey !== "boolean") return "page-open: copyKey must be true or false";
	return undefined;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

export type StopAnswer = { stopping: "run" | "row" } | { finished: true };

export interface StopDeps {
	runs: () => ReadonlyArray<{ runId: string }>;
	heldSession: (runId: string) => string | undefined;
	abortRun: (runId: string) => boolean;
	stopThroughRow: (sessionId: string, runId: string) => void;
}

export function stopRun(ref: string, deps: StopDeps, opts: { prefix: boolean }): StopAnswer {
	const runs = deps.runs();
	const match = runs.find((r) => r.runId === ref) ?? (opts.prefix && ref ? runs.find((r) => r.runId.startsWith(ref)) : undefined);
	if (!match) return { finished: true };
	const sessionId = deps.heldSession(match.runId);
	if (sessionId) {
		deps.stopThroughRow(sessionId, match.runId);
		return { stopping: "row" };
	}
	return deps.abortRun(match.runId) ? { stopping: "run" } : { finished: true };
}

export interface StopHost {
	runs: Pick<RunList, "all" | "stop" | "noteStopFrom">;
	heldTurn(sessionId: string): { runId: string } | undefined;
	ring(sessionId: string): void;
	leases: () => Parameters<typeof heldTurnFor>[0];
	append: (row: UnclaimedRow) => void;
	createdBy: () => Row["created_by"];
}

export function stopRunFrom(source: "cli" | "person", prefix: boolean, host: StopHost): (runId: string) => StopAnswer {
	const from = source === "person" ? "page" : "cli";
	return (runId) =>
		stopRun(runId, {
			runs: () => host.runs.all(),
			heldSession: (id) => {
				const turn = heldTurnFor(host.leases(), id);
				return turn?.kind === "turn" && turn.runId === id && host.heldTurn(turn.sessionId)?.runId === id ? turn.sessionId : undefined;
			},
			abortRun: (id) => host.runs.stop(id, from),
			stopThroughRow: (sessionId, id) => {
				host.runs.noteStopFrom(id, from);
				host.append(stopRow(sessionId, { id }, source, host.createdBy()));
				host.ring(sessionId);
			},
		}, { prefix });
}

export interface HostChannelHandlers {
	status: () => HostSnapshot;
	stopRun: (runId: string) => StopAnswer;
	abortCheck: (traceId: string) => boolean;
	stop: (reason: StopReason) => void;
	leaves?: (reason: StopReason) => boolean;
	handover?: () => HandoverAnswer;
	run: (jobId: string, requestedBy?: RunRequester) => Promise<true | string>;
	ring: (sessionId: string) => void;
	pageOpen: (req: Omit<PageOpenRequest, "op">) => Promise<PageOpened>;
	pair: () => { code: string; addresses: string[] } | { error: string };
}

export type RingNote = { kind: "request" | "lease"; sessionId: ConversationId };
const MAX_RING_NOTE = 200;

export function parseRingNote(note: unknown): RingNote | undefined {
	if (typeof note !== "string" || note.length > MAX_RING_NOTE) return undefined;
	const m = /^(request|lease):(.+)$/s.exec(note);
	if (!m) return undefined;
	const lane = parseLane(m[2]);
	return lane?.kind === "conversation" ? { kind: m[1] as RingNote["kind"], sessionId: lane.id } : undefined;
}

export const CONTROL_TIMEOUT_MS = { "page-open": 30_000, other: 10_000 } as const;
export type ControlTimeouts = { [op in keyof typeof CONTROL_TIMEOUT_MS]: number };

export function serveHostChannel(dir: string, handlers: HostChannelHandlers, log?: (message: string) => void, timeouts: ControlTimeouts = CONTROL_TIMEOUT_MS): net.Server {
	const socketPath = hostSocketPath(dir);
	if (!prepareSocketDir(socketPath, log)) return net.createServer();
	if (process.platform !== "win32") {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(dir, 0o700);
		} catch (err: any) {
			log?.(`could not restrict ${dir} to this user: ${errorText(err)}`);
		}
		try {
			if (ownedSocket(socketPath)) fs.rmSync(socketPath, { force: true });
			else if (fs.existsSync(socketPath)) throw new Error(`${socketPath} exists and is not ours`);
		} catch (err: any) {
			log?.(`control channel: ${errorText(err)}`);
			return net.createServer();
		}
	}
	let leaving: StopReason | undefined;
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) {
				if (buf.length > 4096) socket.destroy();
				return;
			}
			const raw = buf.slice(0, nl);
			buf = "";
			socket.removeAllListeners("data");
			const answer = async (): Promise<HostResponse> => {
				const req = JSON.parse(raw) as HostRequest;
				if (req.op === "page-open") socket.setTimeout(timeouts["page-open"]);
				if (req.op === "status") return { ok: true, snapshot: handlers.status() };
				if (req.op === "abort") {
					if (req.runId) {
						const answer = handlers.stopRun(req.runId);
						return "stopping" in answer ? { ok: true, aborted: true, stopping: answer.stopping } : { ok: true, aborted: false };
					}
					return { ok: true, aborted: req.traceId ? handlers.abortCheck(req.traceId) : false };
				}
				if (req.op === "run") {
					if (typeof req.jobId !== "string") return { ok: false, error: "run needs a jobId" };
					const by: unknown = req.requestedBy;
					if (by === undefined) return { ok: true, ran: await handlers.run(req.jobId) };
					const sessionId = by && typeof by === "object" ? (by as { sessionId?: unknown }).sessionId : undefined;
					if (typeof sessionId !== "string" || !sessionId) return { ok: false, error: "run's requestedBy needs a sessionId" };
					return { ok: true, ran: await handlers.run(req.jobId, { sessionId }) };
				}
				if (req.op === "ring") {
					const note = parseRingNote(req.note);
					if (!note) return { ok: false, error: "ring needs a note of the form request:<session> or lease:<session>" };
					handlers.ring(note.sessionId);
					return { ok: true };
				}
				if (req.op === "page-open") {
					const refused = pageOpenRefusal(req);
					if (refused) return { ok: false, error: refused };
					const opened = await handlers.pageOpen({ cwd: req.cwd, sessionId: req.sessionId, sessionFile: req.sessionFile, piArgs: req.piArgs, ...(req.openFile ? { openFile: true } : {}), ...(req.copyKey ? { copyKey: true } : {}) });
					return "error" in opened ? { ok: false, error: opened.error } : { ok: true, ...opened };
				}
				if (req.op === "pair") {
					const paired = handlers.pair();
					return "error" in paired ? { ok: false, error: paired.error } : { ok: true, code: paired.code, addresses: paired.addresses };
				}
				if (req.op === "stop" || req.op === "upgrade") {
					const reason: StopReason = req.op === "upgrade" ? "upgrade" : req.reason === "restart" || req.reason === "upgrade" ? req.reason : "stop";
					const first = !leaving;
					if (!first && !(reason === "stop" && leaving !== "stop")) return { ok: true, note: ALREADY_LEAVING };
					if (handlers.leaves && !handlers.leaves(reason)) return { ok: true, note: NOT_LEAVING };
					leaving = reason;
					setTimeout(() => handlers.stop(reason), 50).unref?.();
					return first ? { ok: true } : { ok: true, note: ALREADY_LEAVING };
				}
				if (req.op === "handover" && handlers.handover) return { ok: true, handover: handlers.handover() };
				return { ok: false, error: `unknown op ${JSON.stringify((req as any).op)}` };
			};
			answer()
				.catch((err: any): HostResponse => ({ ok: false, error: errorText(err) }))
				.then((response) => socket.end(`${JSON.stringify(response)}\n`, () => socket.destroy()))
				.catch(() => socket.destroy());
		});
		socket.on("error", () => socket.destroy());
		socket.setTimeout(timeouts.other, () => socket.destroy());
	});
	server.on("error", (err: any) => log?.(`control channel: ${errorText(err)}`));
	server.listen(socketPath, () => {
		if (process.platform === "win32") return;
		try {
			fs.chmodSync(socketPath, 0o600);
		} catch (err: any) {
			// Never leave a reachable control socket behind because a chmod failed.
			log?.(`could not restrict the control socket; closing it: ${errorText(err)}`);
			server.close();
		}
	});
	server.unref();
	return server;
}

export function healHostChannel(dir: string, current: net.Server | undefined, handlers: HostChannelHandlers, log: (message: string) => void): net.Server | undefined {
	if (process.platform === "win32") return current;
	const socketPath = hostSocketPath(dir);
	let present = false;
	try {
		present = fs.lstatSync(socketPath).isSocket();
		if (!present) return current;
	} catch {
		/* removed */
	}
	const listening = current?.listening ?? false;
	if (!channelNeedsRebind({ present, ours: ownedSocket(socketPath), listening })) return current;
	if (listening) current!.close();
	const next = serveHostChannel(dir, handlers, listening ? log : undefined);
	next.once("listening", () => log("control socket was removed or stale; re-bound"));
	return next;
}

export function askHost(dir: string, request: HostRequest, timeoutMs = 2000): Promise<HostResponse | undefined> {
	const socketPath = hostSocketPath(dir);
	return new Promise((resolve) => {
		if (!ownedSocket(socketPath)) return resolve(undefined);
		const socket = net.createConnection(socketPath);
		let buf = "";
		let timer: NodeJS.Timeout | undefined;
		const done = (value: HostResponse | undefined) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		timer = setTimeout(() => done(undefined), timeoutMs);
		if (request.op !== "page-open") timer.unref?.();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			try {
				done(JSON.parse(buf.slice(0, nl)) as HostResponse);
			} catch {
				done(undefined);
			}
		});
		socket.on("error", () => done(undefined));
		socket.on("close", () => done(undefined));
	});
}

export function ringHost(dir: string, note: string): Promise<void> {
	return askHost(dir, { op: "ring", note }).then(
		() => undefined,
		() => undefined,
	);
}

function line(text: unknown): string {
	return String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}
function localTime(text: unknown): string {
	const ms = Date.parse(String(text ?? ""));
	return Number.isNaN(ms) ? line(text) : formatLocal(ms);
}
function money(n: unknown, digits: number): string {
	return Number.isFinite(Number(n)) ? Number(n).toFixed(digits) : "?";
}

export function openConversations(n: number): string {
	return n === 0 ? "no conversation open" : n === 1 ? "1 open conversation" : `${n} open conversations`;
}

export function renderHostSnapshot(s: HostSnapshot, now = Date.now()): string[] {
	const lines = [
		`  pid ${line(s.pid)} on ${line(s.host)}, started ${localTime(s.startedAt)}${s.model ? `, model ${line(s.model)}` : ""}`,
		`  ${s.version ? `pi-loops ${line(s.version)} · ` : ""}${line(s.jobs?.enabled)}/${line(s.jobs?.total)} loops, ${line(s.rules?.enabled)}/${line(s.rules?.total)} rules enabled · inbox: ${line(s.inboxNew)} new`,
		...(s.handover ? [`  ${s.handover.failed ? "! " : ""}${line(s.handover.line)}`] : []),
		...(s.startedBy ? [`  started by ${line(s.startedBy)}`] : []),
	];
	for (const h of s.sessions ?? []) {
		const which = line(conversationLabel(String(h.sessionId ?? ""), typeof h.title === "string" ? h.title : undefined));
		if (h.page) lines.push(`  conversation ${which} open in the page (pid ${line(h.pid)}, ${line(h.page.tabs)} ${Number(h.page.tabs) === 1 ? "tab" : "tabs"}, idle ${formatWait(Number(h.page.idleMs))})`);
		else lines.push(`  conversation ${which} open in pid ${line(h.pid)}${h.mode ? ` (${line(h.mode)})` : ""}`);
	}
	for (const r of s.runs ?? []) lines.push(`  running ${line(r.label)} (${line(r.runId).slice(0, 12)}) since ${localTime(r.startedAt)}: ${line(r.promptPreview)}`);
	for (const c of s.checks ?? []) lines.push(`  checking ${line(c.sourceLabel)}/${line(c.eventLabel)} (${line(c.traceId).slice(0, 8)}) in ${line(c.cwd)}`);
	for (const m of s.mcp ?? []) lines.push(`  mcp ${line(m.name)}: ${line(m.state)}${m.lastError ? ` — ${line(m.lastError)}` : ""}`);
	if (!s.runs?.length && !s.checks?.length) lines.push(`  nothing running right now${s.nextDue ? ` · next due ${localTime(s.nextDue)}` : ""}`);
	if (s.budget && Number(s.budget.cap) > 0) lines.push(`  spent today: $${money(s.budget.spent, 2)} of $${money(s.budget.cap, 2)}${Number(s.budget.spent) >= Number(s.budget.cap) ? " — dispatching is paused" : ""}`);
	for (const f of s.failing ?? []) lines.push(`  ! ${line(snapshotLoopLabel(String(f.job ?? "")))}: ${line(f.error)}`);
	if (s.page) lines.push(`  page: ${line(s.page)}${s.pageOpen === undefined ? "" : ` · ${openConversations(Number(s.pageOpen) || 0)}`}`);
	else if (s.pageWaiting) lines.push(`  page: ${line(s.pageWaiting)}`);
	for (const r of s.recent ?? []) lines.push(`  ${r.ok ? "ok  " : r.stopped ? "stop" : "FAIL"} ${localTime(r.at)}  ${line(snapshotLoopLabel(String(r.job ?? "")))}${r.cost ? ` · $${money(r.cost, 3)}` : ""}${r.byPerson ? " — stopped by you" : r.error ? ` — ${line(r.error)}` : ""}`);
	lines.push(...requestLines(s.requests ?? [], now));
	return lines;
}
