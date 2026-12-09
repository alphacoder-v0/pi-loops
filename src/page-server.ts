import { holdLine, olderPids, olderRunningLine, resumeUpgrade, upgradeHeld } from "./upgrade-hold.ts";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ConversationIndex, holderOf, plainText, projectArgs, type RowReaders } from "./conversation-rows.ts";
import { cancelRow, jobClaim, NO_TURN_WHY, personRow, queueOrder, requestFingerprint, claimAlive } from "./engine.ts";
import { type HostServiceRecord, liveHostService } from "./host-control.ts";
import { COPY_KEY_MS, type HostSnapshot, type PageOpened, type PageOpenRequest, type RecentRun, requestLines, type StopAnswer } from "./host-control-channel.ts";
import { buildSessionProjection, migrateSessionEntries, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { DELIVERY_JOB_ID, holderAlive, holderDelivers, holderKind, type LeaseHolder, LeaseStore, procStart, type SessionLease, sessionFileName, shouldReadAgain, hostMayHold } from "./lease.ts";
import { ACTIVITY_WINDOW_MS, activityFrom, attentionFrom, machineWide } from "./activity.ts";
import { formatSchedule, nextRunStamp, scheduleWords, stamp } from "./schedule.ts";
import { type PathState, gateOf, gateShown, lookLine } from "./gate.ts";
import { failingJobs } from "./job-health.ts";
import { type JobHistory, type ListedJob, listedJob } from "./job-status.ts";
import { type ClockFile, clockStore } from "./clock.ts";
import { historyOf, switchJob } from "./stores.ts";
import { loopLane, parseLane } from "./lane.ts";
import { loopSignal, type LoopSignal, SIGNAL_WINDOW_MS } from "./job-signal.ts";
import { applyTune, rowSignal, scheduleAudit, suggestTune } from "./job-tune.ts";
import { HELD_READ_MAX_BYTES } from "./held-read.ts";
import { Inbox, type InboxEntry, belongsToProject, inProject, isListed } from "./inbox.ts";
import { type AnswerReads, type InboxCard, CANCELLED_LINE, DECISION_CHIPS, DISMISS_CHIPS, clearPageLine, findingTranscript, answerLineFrom, answerWho, cancelRefusal, cardsOf, dismissLine, newestCards, dismissOutcome, noQuestionLine, questionWindowOpen, yesPageLine } from "./inbox-card.ts";
import { type PersonAnswers, personAnswers } from "./answers.ts";
import type { StepRefusal } from "./ask.ts";
import { INBOX_TEXT_MAX_CHARS } from "./protocol.ts";
import { isId } from "./id.ts";
import { fitChars, plainLine, redact, screenText } from "./redact.ts";
import { readSessionHead, shortSessionId } from "./session-head.ts";
import { JobStore, type LoopJob, MAX_PROMPT_BYTES } from "./store.ts";
import { summarizeSessionFile } from "./transcript.ts";
import { conversationLabel } from "./session-head.ts";
import { withFileLockSync } from "./lock.ts";
import { asleepNote, type OwnerView, runsSomewhere, whereRuns } from "./job-owner.ts";
import { loopLabel, queueSourceLabel, snapshotLoopLabel } from "./job-lines.ts";
import { plural } from "./plural.ts";
import {
	type ChildPool,
	type ChildView,
	COMMANDS_TTL_MS,
	DELIVERY_LABEL,
	decideOpen,
	guard,
	isDialog,
	maskSecrets,
	NO_PI_LOOPS,
	PAGE_CRASH_BUDGET,
	PAGE_STREAMS_PER_CHILD,
	PAGE_STREAMS_TOTAL,
	type PageChild,
} from "./page-children.ts";
import { removeOpenFile, sweepOpenFiles, writeOpenFile } from "./open-file.ts";
import { DEVICE_COOKIE, DEVICE_STORAGE_KEY, DeviceStore, KEY_KINDS, type KeyKind, UrlKeys, sameSecret } from "./page-devices.ts";
import { isInsideDir, realpathish, sameProject } from "./paths.ts";
import { RequestStore, type Row } from "./requests.ts";
import { awayIn, markProjectSeen, type ProjectSince } from "./seen.ts";
import { listRecipes, type Starter, starters } from "./recipe.ts";
import { type DynamicTriggerRule, newTraceId, TriggerStore } from "./triggers.ts";
import { type Proposal, WATCH_CANCEL, answerProposal, planOf, proposalCard, watchChoice, watchOptions } from "./watch-plan.ts";
import { loadConfig, pageLocalUrl, pageOnLoopback } from "./config.ts";
import { writeUiPref } from "./ui-prefs.ts";
import { DOOR, ICON, PAGE, readPage, THEME_SCRIPT } from "./web.mjs";
import { producerAlive } from "./window-executor.ts";
import { errorText } from "./error-text.ts";

export interface PageServerOptions {
	dir: string;
	bind: { host: string; port: number };
	allowHosts: string[];
	token: string;
	version: string;
	pool: ChildPool;
	sessions: { known: (sessionId: string) => Partial<Pick<SessionLease, "sessionFile" | "cwd" | "holder">> | undefined };
	heldTurn?: (sessionId: string) => { runId: string; label: string } | undefined;
	stopRun: (runId: string) => StopAnswer;
	ruleLook?: (ruleId: string) => { look: PathState; nextAt: number } | undefined;
	sessionsRoot?: string;
	lastPage?: () => string | undefined;
	rememberPage?: (sessionId: string) => void;
	background?: () => HostStatus;
	budget?: () => { spent: number; cap: number; over: boolean };
	log: (line: string) => void;
	onListenError: (err: NodeJS.ErrnoException) => void;
}

export interface PageServer {
	url(): string;
	port(): number;
	newPairCode(): string;
	openKeyFor(sessionId: string, ttlMs?: number): string;
	openFileFor(sessionId: string): { openKey: string; openFile: string };
	clients(): number;
	close(): void;
}

export function webToken(dir: string, fail: (message: string) => never): string {
	fs.mkdirSync(dir, { recursive: true });
	try {
		return withFileLockSync(path.join(dir, "web-token.lock"), () =>
			readOrMakeToken(dir, (message) => {
				throw new TokenRefused(message);
			}),
		);
	} catch (err: any) {
		return fail(err instanceof TokenRefused ? err.message : `pi-loops web: ${errorText(err)}`);
	}
}

class TokenRefused extends Error {}

function readOrMakeToken(dir: string, fail: (message: string) => never): string {
	const file = path.join(dir, "web-token");
	const marker = path.join(dir, "web-token.v024");
	let markerStat: fs.Stats | undefined;
	try {
		markerStat = fs.lstatSync(marker);
	} catch (err: any) {
		if (err?.code !== "ENOENT") fail(`pi-loops web: ${errorText(err)}`);
	}
	if (markerStat && !markerStat.isFile()) fail(`pi-loops web: ${marker} is not a regular file`);
	const rotated = !!markerStat;
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile()) throw new Error(`${file} is not a regular file`);
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${file} belongs to another user`);
		if (st.mode & 0o077) fs.chmodSync(file, 0o600);
		const found = fs.readFileSync(file, "utf8").trim();
		if (rotated && /^[A-Za-z0-9_-]{8,}$/.test(found)) return found;
	} catch (err: any) {
		if (err?.code !== "ENOENT") {
			fail(`pi-loops web: ${errorText(err)}`);
		}
	}
	const made = randomBytes(16).toString("hex");
	fs.writeFileSync(file, `${made}\n`, { mode: 0o600, flag: "w" });
	fs.chmodSync(file, 0o600);
	if (!rotated) {
		try {
			fs.writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
		} catch (err: any) {
			fail(`pi-loops web: could not write ${marker}: ${errorText(err)}`);
		}
	}
	return made;
}


const ADDED_READ_MAX_BYTES = 256 * 1024;

export interface HistoryCard {
	role: "pi-loops:view";
	id?: string;
	title: string;
	lines: string[];
}

const VIEW_TEXT_MAX_CHARS = 4000;

function viewCard(id: unknown, data: { title?: unknown; lines?: unknown } | undefined): HistoryCard {
	const lines = Array.isArray(data?.lines) ? data.lines.filter((l): l is string => typeof l === "string") : [];
	const text = redact([typeof data?.title === "string" ? data.title : "", ...lines].join("\n"));
	const [title = "", ...rest] = fitChars(text, VIEW_TEXT_MAX_CHARS).split("\n");
	return { role: VIEW_ENTRY, ...(typeof id === "string" ? { id } : {}), title, lines: rest };
}

export function historyWithCards(entries: readonly unknown[], leafId?: string | null, messages?: readonly unknown[]): unknown[] {
	const projected = buildSessionProjection(entries.filter((e): e is SessionEntry => !!e && typeof e === "object" && (e as { type?: unknown }).type !== "session"), leafId ?? undefined).entries;
	const cards: Array<{ at: number; card: HistoryCard }> = [];
	let count = 0;
	for (const { sourceEntry, messages: own } of projected) {
		count += own.length;
		if (sourceEntry.type !== "custom" || sourceEntry.customType !== VIEW_ENTRY) continue;
		cards.push({ at: count, card: viewCard(sourceEntry.id, sourceEntry.data as { title?: unknown; lines?: unknown } | undefined) });
	}
	const base = messages ?? projected.flatMap((p) => p.messages);
	if (!cards.length) return [...base];
	const out: unknown[] = [];
	let next = 0;
	base.forEach((m, i) => {
		for (; next < cards.length && cards[next].at <= i; next++) out.push(cards[next].card);
		out.push(m);
	});
	for (; next < cards.length; next++) out.push(cards[next].card);
	return out;
}
const VIEW_ENTRY = "pi-loops:view";

export function readHeldConversation(file: string, fstatSync: typeof fs.fstatSync = fs.fstatSync): { messages: unknown[]; mark: { size: number; mtimeMs: number } } | undefined {
	try {
		const fd = fs.openSync(file, "r");
		try {
			const st = fstatSync(fd);
			if (!st || st.size > HELD_READ_MAX_BYTES) return undefined;
			const buf = Buffer.alloc(st.size);
			const got = fs.readSync(fd, buf, 0, st.size, 0);
			const entries = parseSessionEntries(buf.toString("utf8", 0, got));
			migrateSessionEntries(entries);
			return { messages: historyWithCards(entries), mark: { size: st.size, mtimeMs: st.mtimeMs } };
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

export function addedMessage(file: string, from: number, to: number): boolean {
	if (to < from) return true;
	if (to - from > 2 * ADDED_READ_MAX_BYTES) return true;
	try {
		const fd = fs.openSync(file, "r");
		try {
			const read = (at: number, len: number) => {
				const buf = Buffer.alloc(len);
				return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, len, at));
			};
			const len = Math.min(to - from, ADDED_READ_MAX_BYTES);
			const said = /"type":"(message|custom_message|compaction|branch_summary)"/;
			return said.test(read(from, len)) || (to - from > len && said.test(read(to - len, len)));
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return false;
	}
}


const PAGE_COMMANDS = [
	{ name: "clear", description: "start a new session — this one stays on disk, /resume brings it back" },
	{ name: "new", description: "start a new session — this one stays on disk, /resume brings it back" },
	{ name: "resume", description: "go back to an earlier session in this project" },
	{ name: "sessions", description: "list this project's sessions: id, when, what was first said" },
	{ name: "session", description: "export [path] | import <path> — the .pisession archive commands" },
	{ name: "compact", description: "compact the context; anything after it steers the summary" },
];

const UI_COMMANDS: Record<string, string> = {
	model: "use the model picker in the header",
	thinking: "use the thinking picker in the header",
	abort: "use the stop button",
	cost: "shown in the header, next to the buttons",
	find: "use the find button",
	history: "press ↑ in the composer",
	undo: "use the undo button",
	save: "use the save button",
	export: "use the save button",
	"session-share": "use the share button",
	quit: "close the tab; pi keeps running until you stop this process",
	login: "log in once from a terminal (`pi`), then restart this front end — oauth has no rpc command",
};

function commandRefusal(text: string, child: PageChild) {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const name = trimmed.slice(1).split(/\s/)[0].toLowerCase();
	if (!name) return undefined;
	if (child.catalog.commandList.some((c) => c.name.toLowerCase() === name)) return undefined;
	if (PAGE_COMMANDS.some((c) => c.name === name)) {
		return { success: false, error: `/${name} is run by the page — reload this tab to get the version that does it` };
	}
	const hint = UI_COMMANDS[name];
	return {
		success: false,
		error: hint ? `/${name} — ${hint}` : `/${name} is not a command in this session (pi's terminal commands are not available over rpc)`,
	};
}

function expandMentions(text: string, cwd: string) {
	const seen = new Set();
	const blocks = [];
	for (const m of text.matchAll(/(^|\s)@([^\s]+)/g)) {
		const rel = m[2].replace(/[.,;:)\]]+$/, "");
		if (seen.has(rel)) continue;
		seen.add(rel);
		const file = path.resolve(cwd, rel);
		if (!isInsideDir(cwd, file)) continue;
		let stat;
		try {
			stat = fs.statSync(file);
		} catch {
			continue;
		}
		if (!stat.isFile() || stat.size > 256 * 1024) continue;
		let content;
		try {
			content = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (content.includes("\u0000")) continue;
		blocks.push(`\n\n<file path="${rel}">\n${content}\n</file>`);
	}
	return text + blocks.join("");
}


const createdBy = (child: PageChild, version: string) => ({ pid: child.pid, instance: child.instance, procStart: child.procStart, version });
const mine = (row: any, child: PageChild) => row.created_by.pid === child.pid && row.created_by.instance === child.instance;

export function unsentPersonRows(requests: RequestStore, child: PageChild): number {
	if (!child.sessionId) return 0;
	try {
		return requests.list(child.sessionId).filter((row) => row.kind === "input" && row.source === "person" && row.handed_at === undefined && mine(row, child)).length;
	} catch {
		return 0;
	}
}
const PAGE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TEXT_PREVIEW = 200;

export function ring(child: PageChild, id?: string, fingerprint?: string): Promise<any> {
	if (child.catalog.piLoopsLoaded === false) return Promise.resolve({ success: false, error: NO_PI_LOOPS });
	const message = id === undefined ? "/pi-loops ring" : `/pi-loops ring ${id} ${fingerprint}`;
	return child.rpc({ type: "prompt", message }, 15_000).then((r) => {
		if (!r?.success) child.log(`pi-loops web: ring: ${r?.error ?? "no answer"}`);
		return r;
	});
}

const UNTAKEN_MS = 15_000;

const CATCH_UP_EVERY_MS = 30_000;

function untaken(row: any, holder: any, now: number, idle: boolean, child: PageChild) {
	if (row.source !== "person" || !mine(row, child) || row.handed_at !== undefined || !idle) return undefined;
	if (now - Date.parse(row.created_at) < UNTAKEN_MS) return undefined;
	const pid = holder?.pid ?? child.pid;
	const notTaken = (why: string) => `not taken (${why})`;
	const sendHere = "send it here instead";
	if (!holder) return { pid, line: notTaken("nobody holds this conversation"), button: sendHere };
	if (holder.mine && holder.aside) return { pid, line: notTaken("this page's pi shows an older copy of this conversation and reads it again once it is idle") };
	if (holder.aside) return { pid, line: notTaken("shows an older copy of this conversation"), button: sendHere };
	if (!holder.delivers) return { pid, line: notTaken("a non-interactive pi"), button: sendHere };
	if (holder.mine) return { pid, line: notTaken("this page's pi did not take it"), button: sendHere };
	return { pid, line: "another pi holds this conversation and has not taken it yet (it may be busy)", button: "answer here instead (a branch the other pi will not see)" };
}


export interface RequestFacts {
	method: string;
	path: string;
	host?: string;
	origin?: string;
	secFetchSite?: string;
	secFetchMode?: string;
	secFetchDest?: string;
	remote?: string;
	queryToken?: string;
	headerToken?: string;
	device?: string;
	legacyCookie?: boolean;
}

export interface CheckOptions {
	token: string;
	allowHosts: readonly string[];
	loopback: boolean;
}

export type Verdict = { ok: true; via: "query" | "header" } | { status: 401 | 403; why: string };

const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\])$/;
function fromTailnet(remote: string | undefined) {
	const from = String(remote ?? "").replace(/^::ffff:/, "");
	if (from === "127.0.0.1" || from === "::1") return true;
	const octets = from.split(".").map(Number);
	return octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function hostAllowed(req: RequestFacts, opts: CheckOptions) {
	const host = String(req.host ?? "").replace(/:\d+$/, "");
	if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return true;
	if (!opts.loopback && IP_LITERAL.test(host)) return true;
	if (host.endsWith(".ts.net") && fromTailnet(req.remote)) return true;
	return opts.allowHosts.some((h) => h.trim() !== "" && h.trim().toLowerCase() === host.toLowerCase());
}

function originHost(origin: string) {
	try {
		return new URL(origin).host;
	} catch {
		return undefined;
	}
}

function crossSite(req: RequestFacts) {
	if (req.secFetchSite === "same-origin") return false;
	if (req.secFetchSite === "cross-site" || req.secFetchSite === "same-site") return true;
	if (req.origin === "null") return true;
	if (req.origin === undefined) return false;
	return originHost(req.origin) !== req.host;
}

export function topLevelNavigation(req: RequestFacts): boolean {
	return req.method === "GET" && req.secFetchMode === "navigate" && req.secFetchDest === "document";
}

function placeRefused(req: RequestFacts, opts: CheckOptions): { status: 403; why: string } | undefined {
	if (!hostAllowed(req, opts)) return { status: 403, why: "forbidden host" };
	if (crossSite(req)) return { status: 403, why: "cross-site request refused" };
	return undefined;
}

function sameToken(given: string | undefined, token: string) {
	return given !== undefined && sameSecret(given, token);
}

export function checkRequest(req: RequestFacts, opts: CheckOptions): Verdict {
	const refused = placeRefused(req, opts);
	if (refused) return refused;
	if (req.method === "POST" && req.queryToken !== undefined) return { status: 403, why: "token in the query string is refused on POST" };
	if (req.queryToken === undefined && req.headerToken === undefined) return { status: 401, why: "no token" };
	const via = sameToken(req.queryToken, opts.token) ? "query" : sameToken(req.headerToken, opts.token) ? "header" : undefined;
	if (!via) return { status: 403, why: "bad token" };
	return { ok: true, via };
}

const LEGACY_TOKEN_COOKIE = "pi_web_token";
const LEGACY_TOKEN_CLEAR = `${LEGACY_TOKEN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;

function requestFacts(req: http.IncomingMessage, url: URL): RequestFacts {
	const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);
	let device: string | undefined;
	let legacyCookie = false;
	for (const part of String(req.headers.cookie ?? "").split(";")) {
		const cut = part.indexOf("=");
		const name = cut > 0 ? part.slice(0, cut).trim() : "";
		if (name === DEVICE_COOKIE && device === undefined) device = part.slice(cut + 1).trim();
		if (name === LEGACY_TOKEN_COOKIE) legacyCookie = true;
	}
	return {
		method: req.method ?? "GET",
		path: url.pathname,
		host: one(req.headers.host),
		origin: one(req.headers.origin),
		secFetchSite: one(req.headers["sec-fetch-site"]),
		secFetchMode: one(req.headers["sec-fetch-mode"]),
		secFetchDest: one(req.headers["sec-fetch-dest"]),
		remote: req.socket?.remoteAddress,
		queryToken: url.searchParams.get("token") ?? undefined,
		headerToken: one(req.headers["x-pi-web-token"]),
		device,
		legacyCookie,
	};
}

const PAIR_MAX_TRIES = 20;
const PAIR_TTL_MS = 10 * 60 * 1000;

async function body(req: http.IncomingMessage, max = 32 * 1024 * 1024): Promise<any> {
	const chunks = [];
	let size = 0;
	for await (const c of req) {
		size += c.length;
		if (size > max) throw Object.assign(new Error("request too large"), { status: 413 });
		chunks.push(c);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const INBOX_BODY_MAX = 4096;
const SEEN_BODY_MAX = 512;
const SEEN_AHEAD_MS = 5000;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
const LOOPS_BODY_MAX = 1024;
const TUNE_KEY_MAX = 300;
const INBOX_CARDS_MAX = 50;

const json = (res: http.ServerResponse, data: unknown, code = 200) => {
	res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(data));
};

function complete(text: any, cwd: string, child: PageChild) {
	const trimmed = text ?? "";
	if (trimmed.startsWith("/") && !trimmed.includes(" ")) {
		const q = trimmed.slice(1).toLowerCase();
		return [...PAGE_COMMANDS, ...child.catalog.commandList.filter((c) => !PAGE_COMMANDS.some((p) => p.name === c.name))]
			.filter((c) => c.name.toLowerCase().startsWith(q))
			.slice(0, 20)
			.map((c) => ({ value: `/${c.name}`, hint: c.description ?? "" }));
	}
	const at = trimmed.lastIndexOf("@");
	if (at === -1) return [];
	const partial = trimmed.slice(at + 1);
	if (/\s/.test(partial)) return [];
	const dir = path.resolve(cwd, partial.endsWith("/") ? partial : path.dirname(partial));
	if (!isInsideDir(cwd, dir)) return [];
	const leaf = partial.endsWith("/") ? "" : path.basename(partial);
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter((e) => !e.name.startsWith(".") && e.name.toLowerCase().startsWith(leaf.toLowerCase()))
		.slice(0, 20)
		.map((e) => {
			const rel = path.relative(cwd, path.join(dir, e.name));
			return { value: `@${rel}${e.isDirectory() ? "/" : ""}`, hint: e.isDirectory() ? "dir" : "file", replaceFrom: at };
		});
}

const OWN_ROUTES = new Set(["switch_session", "extension_ui_response", "prompt", "steer", "follow_up", "compact", "fork", "abort", "cycle_model", "cycle_thinking_level"]);

const NO_ROUTE_AT_ALL = new Set(["new_session", "clone"]);


const VIRTUAL = /^(docker|virbr|br-|veth|vmnet|vboxnet|lxcbr|podman|cni|flannel|kube)/i;

export function lanAddresses(port: number) {
	const out = [];
	for (const [name, list] of Object.entries(os.networkInterfaces())) {
		if (VIRTUAL.test(name)) continue;
		for (const ni of list ?? []) {
			if (ni.family !== "IPv4" || ni.internal) continue;
			const [a, b] = ni.address.split(".").map(Number);
			const rank = a === 100 && b >= 64 && b <= 127 ? 0 : a === 192 && b === 168 ? 1 : a === 10 ? 2 : 3;
			out.push({ url: `http://${ni.address}:${port}/`, via: name, rank });
		}
	}
	return out.sort((x, y) => x.rank - y.rank).map(({ url, via }) => ({ url, via }));
}

function previewRoot(file: string, child: PageChild) {
	if (isInsideDir(child.sessionCwd, file)) return child.sessionCwd;
	const home = os.homedir();
	if (home && home !== "/" && isInsideDir(home, file)) return home;
	return undefined;
}

const VISUAL_TYPES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".pdf", ".html", ".htm"]);

const PREVIEW_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/plain; charset=utf-8",
	".csv": "text/plain; charset=utf-8",
	".json": "application/json; charset=utf-8",
};
const PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
const PREVIEW_KEEP = 8;
const PREVIEW_TTL_MS = 30 * 60_000;


export type SessionHolderView =
	| { kind: "terminal"; pid: number; mode?: string; since: string; pushServers: string[] }
	| { kind: "page"; pid: number; since: string }
	| { kind: "host"; busy?: string; since: string }
	| { kind: "nobody" };

export interface SessionRow {
	sessionId: string;
	title?: string;
	cwd?: string;
	file?: string;
	holder: SessionHolderView;
	plainJobs: number;
	rules: number;
	mailbox: number;
}

export interface LoopRow {
	id: string;
	label: string;
	cwd: string;
	schedule: string;
	enabled: boolean;
	proposed: boolean;
	next?: string;
	last?: RecentRun;
}

export interface HostStatus {
	snapshot: HostSnapshot;
	managed: HostServiceRecord["managed"];
	sessions: SessionRow[];
	loops: LoopRow[];
	sinceYouLooked: ProjectSince[];
}

export interface SessionRowsInput {
	leases: readonly SessionLease[];
	plainJobSessions: readonly string[];
	ruleSessions: readonly string[];
	mailbox: ReadonlyMap<string, number>;
	alive: (holder: LeaseHolder) => boolean;
	title: (sessionFile: string) => string | undefined;
	jobName: (jobId: string) => string | undefined;
}

export function sessionRows(input: SessionRowsInput): SessionRow[] {
	const leases = new Map(input.leases.map((lease) => [lease.sessionId, lease]));
	const ids = new Set([...leases.keys(), ...input.plainJobSessions, ...input.ruleSessions, ...input.mailbox.keys()]);
	const counts = (sessions: readonly string[]) => {
		const out = new Map<string, number>();
		for (const id of sessions) out.set(id, (out.get(id) ?? 0) + 1);
		return out;
	};
	const jobs = counts(input.plainJobSessions);
	const rules = counts(input.ruleSessions);
	const rank = { terminal: 0, page: 1, host: 2, nobody: 3 };
	return [...ids].map((sessionId): SessionRow => {
		const lease = leases.get(sessionId);
		const holder = lease?.holder;
		let view: SessionHolderView;
		if (holder && input.alive(holder)) {
			const kind = holderKind(holder);
			if (kind === "page") view = { kind: "page", pid: holder.pid, since: holder.acquiredAt };
			else if (kind === "terminal") view = { kind: "terminal", pid: holder.pid, ...(holder.mode ? { mode: holder.mode } : {}), since: holder.acquiredAt, pushServers: holder.pushServers };
			else view = { kind: "host", ...(holder.busy ? { busy: (holder.busy.jobId && input.jobName(holder.busy.jobId)) || holder.busy.runId.slice(0, 12) } : {}), since: holder.acquiredAt };
		} else view = { kind: "nobody" };
		const title = lease?.sessionFile !== undefined ? input.title(lease.sessionFile) : undefined;
		return {
			sessionId,
			...(title !== undefined ? { title } : {}),
			...(lease?.cwd !== undefined ? { cwd: lease.cwd } : {}),
			...(lease?.sessionFile !== undefined ? { file: lease.sessionFile } : {}),
			holder: view,
			plainJobs: jobs.get(sessionId) ?? 0,
			rules: rules.get(sessionId) ?? 0,
			mailbox: input.mailbox.get(sessionId) ?? 0,
		};
	}).sort((a, b) => rank[a.holder.kind] - rank[b.holder.kind] || a.sessionId.localeCompare(b.sessionId));
}

const TOKENS = (() => {
	const from = PAGE.indexOf("/* tokens: */");
	const to = PAGE.indexOf("/* :tokens */");
	return from >= 0 && to > from ? PAGE.slice(from, to).replace(/\/\*[\s\S]*?\*\//g, "") : "";
})();


const CLOCK_SCRIPT = (() => {
	const from = PAGE.indexOf("/* clock: */");
	const to = PAGE.indexOf("/* :clock */");
	const clock = from >= 0 && to > from ? PAGE.slice(from + "/* clock: */".length, to).trim() : "const clock = (iso) => iso;";
	return `${clock}\ndocument.addEventListener("DOMContentLoaded", () => { for (const t of document.querySelectorAll("time[datetime]")) t.textContent = clock(t.getAttribute("datetime")); });\n`;
})();

const PLACE_SCRIPT = `const PLACE = "pi-loops-background-place";
addEventListener("pagehide", () => { try { sessionStorage.setItem(PLACE, JSON.stringify({ y: scrollY, at: Date.now() })); } catch (e) { /* no storage: start at the top */ } });
document.addEventListener("DOMContentLoaded", () => { try { const p = JSON.parse(sessionStorage.getItem(PLACE) || "null"); sessionStorage.removeItem(PLACE); if (p && Date.now() - p.at < 5000) scrollTo(0, p.y); } catch (e) { /* no storage or a torn value: start at the top */ } });
`;

function escapeHtml(value: unknown): string {
	return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function openIn(holder: SessionHolderView): string {
	switch (holder.kind) {
		case "terminal": return "a terminal";
		case "page": return "this page";
		case "host": return `the background${holder.busy ? `, running ${holder.busy}` : ""}`;
		case "nobody": return "closed";
	}
}

export function renderHostPage(s: HostStatus): string {
	const e = escapeHtml;
	const snap = s.snapshot;
	const time = (iso: unknown) => `<time datetime="${e(iso)}">${e(iso)}</time>`;
	const sinceLine = (p: ProjectSince) => {
		const parts: string[] = [];
		if (p.runs) parts.push(`${plural(p.runs, "run")}${p.failed ? ` (${p.failed} failed)` : ""}`);
		if (p.findings) parts.push("new findings");
		return parts.join(" · ");
	};
	const since = s.sinceYouLooked.length
		? `<section><h2>Since you last looked</h2><ul>${s.sinceYouLooked.map((p) => `<li title="${e(plainText(p.cwd))}">${e(`${path.basename(p.cwd) || p.cwd}: ${sinceLine(p)}`)}</li>`).join("")}</ul></section>`
		: "";
	const project = (cwd: string | undefined) => (cwd === undefined ? "<td>—</td>" : `<td title="${e(plainText(cwd))}">${e(plainText(path.basename(cwd) || cwd))}</td>`);
	const grid = (heads: readonly string[], rows: readonly (readonly string[])[]) =>
		`<div class="scroll"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell, i) => cell.replace(/^<td/, `<td data-label="${heads[i]}"`)).join("")}</tr>`).join("")}</tbody></table></div>`;
	const table = grid(["conversation", "project", "where", "jobs", "rules", "waiting"], s.sessions.map((row) => [`<td title="${e(plainText(row.sessionId))}">${e(plainText(row.title ?? "") || plainText(conversationLabel(row.sessionId)))}</td>`, project(row.cwd), `<td>${e(openIn(row.holder))}</td>`, `<td>${e(row.plainJobs)}</td>`, `<td>${e(row.rules)}</td>`, `<td>${e(row.mailbox)}</td>`]));
	const ended = (item: RecentRun) => `${item.ok ? "ok" : item.stopped ? "stopped" : `<span class="bad">FAIL</span>`} ${time(item.at)}`;
	const endedWhy = (item: RecentRun) => (item.byPerson ? " — stopped by you" : item.error ? ` — ${e(item.error)}` : "");
	const loops = s.loops.length
		? grid(["loop", "project", "schedule", "state", "next run", "last run"], s.loops.map((loop) => [`<td title="${e(plainText(loop.id))}">${e(plainText(loop.label))}</td>`, project(loop.cwd), `<td>${e(loop.schedule)}</td>`, `<td>${loop.proposed ? "proposed" : loop.enabled ? "on" : "paused"}</td>`, `<td>${loop.enabled && loop.next ? time(loop.next) : "—"}</td>`, `<td>${loop.last ? `${ended(loop.last)}${endedWhy(loop.last)}` : "—"}</td>`]))
		: `<p>No loops yet.</p>`;
	const running = [...snap.runs.map((run) => `${e(run.label)} since ${time(run.startedAt)}: ${e(run.promptPreview)}`), ...snap.checks.map((check) => `check ${e(check.sourceLabel)}/${e(check.eventLabel)} since ${time(check.startedAt)}: ${e(check.cwd)}`)];
	const due = snap.nextDue ? `next run ${time(snap.nextDue)}` : "";
	const runningHtml = running.length ? `<ul>${running.map((line) => `<li>${line}</li>`).join("")}</ul>${due ? `<p>${due}</p>` : ""}` : `<p>nothing running right now${due ? ` · ${due}` : ""}</p>`;
	const failing = snap.failing?.length ? `<section><h2>Failing</h2><ul>${snap.failing.map((item) => `<li>${e(snapshotLoopLabel(item.job))}: ${e(item.error)}</li>`).join("")}</ul></section>` : "";
	const recent = snap.recent?.length ? `<section><h2>Recent runs</h2><ul>${snap.recent.map((item) => `<li>${ended(item)} ${e(snapshotLoopLabel(item.job))}${item.cost ? ` · $${e(Number(item.cost).toFixed(3))}` : ""}${endedWhy(item)}</li>`).join("")}</ul></section>` : "";
	const mcp = snap.mcp.length ? `<section><h2>MCP</h2><ul>${snap.mcp.map((item) => `<li>${e(item.name)}: ${e(item.state)}${item.lastError ? ` — ${e(item.lastError)}` : ""}</li>`).join("")}</ul></section>` : "";
	const budget = snap.budget ? `<section><h2>Budget</h2><p>$${e(Number(snap.budget.spent).toFixed(2))} of $${e(Number(snap.budget.cap).toFixed(2))} today</p></section>` : "";
	const handover = snap.handover ? `<p>${e(`${snap.handover.failed ? "! " : ""}${snap.handover.line}`)}</p>` : "";
	const waiting = snap.requests?.length ? `<section><h2>Waiting</h2><ul>${requestLines(snap.requests, Date.now(), { where: false }).map((item) => `<li>${e(item.trim())}</li>`).join("")}</ul></section>` : "";
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="15"><title>pi-loops in the background</title><style>
${TOKENS}
body{font:var(--fs-md)/1.5 var(--font-ui);max-width:1100px;margin:0 auto;padding:1rem;background:var(--bg);color:var(--fg);-webkit-font-smoothing:antialiased}h1{font-size:var(--fs-lg);font-weight:650;line-height:1.3}h2{font-size:var(--fs-md);font-weight:650}a{color:var(--brand)}:focus-visible{outline:2px solid var(--brand);outline-offset:2px}.bad{color:var(--bad)}section{margin:1.5rem 0}section>p{font-size:var(--fs-sm)}.scroll{overflow-x:auto;background:var(--panel);border-radius:12px}table{border-collapse:collapse;width:100%;font-size:var(--fs-sm);font-variant-numeric:tabular-nums}th,td{text-align:left;padding:.55rem;border-bottom:1px solid var(--line);vertical-align:top}th{white-space:nowrap;color:var(--dim);font-weight:500;font-size:var(--fs-xs)}tr:last-child td{border-bottom:0}ul{list-style:none;padding:0;font-size:var(--fs-sm);font-variant-numeric:tabular-nums}li{margin:.35rem 0}footer{margin-top:2rem}
@media (max-width:760px){thead{display:none}table,tbody,tr,td{display:block}tr{padding:.35rem 0;border-bottom:1px solid var(--line)}tr:last-child{border-bottom:0}td{border-bottom:0;padding:.2rem .55rem}td::before{content:attr(data-label) ": ";color:var(--dim);font-size:var(--fs-xs)}}
@media (max-width:760px), (pointer:coarse){header a,footer a{display:inline-flex;align-items:center;min-height:44px}}
</style></head><body>
<header><p><a href="/">← back to the page</a></p><h1>pi-loops in the background</h1><p>pi-loops ${e(snap.version ?? "—")} · started ${time(snap.startedAt)}${snap.model ? ` · model ${e(snap.model)}` : ""}</p>${handover}</header>
<section><h2>Loops</h2>${loops}</section>
<section><h2>Conversations</h2>${table}</section>
${since}
<section><h2>Running</h2>${runningHtml}</section>
${waiting}${budget}${failing}${recent}${mcp}
<footer><a href="/background.json">background.json</a></footer></body></html>`;
}

export async function openForLaunch(
	req: Omit<PageOpenRequest, "op">,
	deps: {
		pool: ChildPool;
		server: Promise<PageServer | undefined>;
		notServed: () => string;
		heldTurn: (sessionId: string) => { runId: string; label: string } | undefined;
		lease: (sessionId: string) => Partial<Pick<SessionLease, "sessionFile" | "holder">> | undefined;
	},
): Promise<PageOpened> {
	const opened = await startForLaunch(req, deps);
	const server = await deps.server;
	if (!server) {
		if ("started" in opened) await deps.pool.stop(opened.sessionId, "the page is not served");
		return { error: deps.notServed() };
	}
	if ("error" in opened) return opened;
	const { sessionId, reused } = opened;
	return {
		url: `${server.url()}c/${encodeURIComponent(sessionId)}/`,
		sessionId,
		...(req.openFile ? server.openFileFor(sessionId) : { openKey: server.openKeyFor(sessionId) }),
		...(req.copyKey ? { copyKey: server.openKeyFor(sessionId, COPY_KEY_MS) } : {}),
		...(reused ? { reused: true as const } : {}),
		...(reused && req.piArgs.length ? { ignoredArgs: req.piArgs } : {}),
	};
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadsPiLoops(args: readonly string[], base: string): boolean {
	const ours = [PACKAGE_ROOT, path.join(PACKAGE_ROOT, "src", "extension-entry.ts")].map(realpathish);
	const names = (p: string) => ours.includes(realpathish(path.resolve(base, p)));
	for (let i = 0; i < args.length; i++) {
		if (args[i].startsWith("--extension=")) {
			if (names(args[i].slice("--extension=".length))) return true;
			continue;
		}
		if (args[i] !== "-e" && args[i] !== "--extension") continue;
		if (i + 1 < args.length && names(args[i + 1])) return true;
		i++;
	}
	return false;
}

async function startForLaunch(
	req: Omit<PageOpenRequest, "op">,
	deps: Parameters<typeof openForLaunch>[1],
): Promise<{ sessionId: string; reused?: true; started?: true } | { error: string }> {
	const { pool } = deps;
	if (req.sessionId !== undefined) {
		const id = req.sessionId;
		if (pool.has(id)) return { sessionId: id, reused: true };
		const lease = deps.lease(id);
		const file = req.sessionFile ?? lease?.sessionFile;
		if (decideOpen({ heldTurn: deps.heldTurn(id), lease, fileMissing: !!file && !fs.existsSync(file), crashes: pool.crashes(id), now: Date.now() }).kind !== "start") {
			pool.recordArgs(id, req.piArgs);
			return { sessionId: id };
		}
		await pool.open({ sessionId: id, sessionFile: req.sessionFile ?? deps.lease(id)?.sessionFile, cwd: req.cwd, piArgs: req.piArgs });
		return { sessionId: id, started: true };
	}
	const fresh = await startConversation(pool, req.cwd, req.piArgs);
	return "error" in fresh ? fresh : { ...fresh, started: true };
}

async function startConversation(pool: ChildPool, cwd: string, piArgs: string[]): Promise<{ sessionId: string } | { error: string }> {
	const child = await pool.open({ cwd, piArgs });
	const key = await pool.named(child);
	if (key !== undefined && !key.startsWith("new-")) return { sessionId: key };
	const words = key === undefined ? pool.lastWords(`new-${child.pid}`) : child.recentStderr();
	return { error: `pi did not say which conversation it is in ${key === undefined ? "before it exited" : "within 15 s"}${words ? `: ${words}` : ""}` };
}

function cleanRow<T>(row: T): T {
	const clean = (v: unknown): unknown =>
		typeof v === "string" ? v.split("\n").map(plainLine).join("\n") : Array.isArray(v) ? v.map(clean) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v;
	return clean(row) as T;
}

export function startPageServer(opts: PageServerOptions): Promise<PageServer> {
	const LOOPS_DIR = opts.dir;
	const TOKEN = opts.token;
	const VERSION = opts.version;
	const HOST_BIND = opts.bind.host;
	const PORT = opts.bind.port;
	const LOOPBACK = pageOnLoopback(HOST_BIND);

	let signalCache: { stamp: string; runs: RunRecordLike[]; inbox: InboxEntry[] } | undefined;
	type RunRecordLike = Parameters<typeof loopSignal>[1][number];
	function signalSources(): { runs: RunRecordLike[]; inbox: InboxEntry[] } {
		const st = (file: string) => {
			try {
				const s = fs.statSync(file);
				return `${s.size}:${s.mtimeMs}`;
			} catch {
				return "-";
			}
		};
		const key = `${st(jobStore.runsFile)}|${st(inbox.file)}`;
		if (signalCache?.stamp !== key) {
			let runs: RunRecordLike[] = [];
			let entries: InboxEntry[] = [];
			try {
				runs = jobStore.allRuns();
			} catch (err: any) {
				opts.log(`pi-loops web: runs: ${errorText(err)}`);
			}
			try {
				entries = inbox.list();
			} catch (err: any) {
				opts.log(`pi-loops web: inbox: ${errorText(err)}`);
			}
			signalCache = { stamp: key, runs, inbox: entries };
		}
		return signalCache;
	}

	function signalOf(jobId: string, now: number): LoopSignal {
		const src = signalSources();
		return loopSignal(jobId, src.runs, src.inbox, now - SIGNAL_WINDOW_MS);
	}

	function lastEndOf(jobId: unknown): { runId: string; stoppedBy?: "person" } | undefined {
		const runs = signalSources().runs;
		for (let i = runs.length - 1; i >= 0; i--) {
			const r = runs[i];
			if (r.jobId === jobId) return { runId: r.runId, ...(r.stoppedBy === "person" ? { stoppedBy: "person" as const } : {}) };
		}
		return undefined;
	}

	function loopWorth(j: any, now: number): { signal?: ReturnType<typeof rowSignal>; suggestion?: { kind: string; key: string; label: string } } {
		if (!j.stateful || typeof j.id !== "string") return {};
		const sig = signalOf(j.id, now);
		const s = suggestTune(j as ListedJob, sig, now);
		return { signal: rowSignal(sig), suggestion: s && { kind: s.kind, key: s.key, label: s.label } };
	}

	function ruleWait(r: any): { waitsFor?: string; look?: string; nextLookAt?: string } {
		const w = typeof r?.condition === "string" ? gateOf(r) : undefined;
		if (w?.kind !== "path" || !r.enabled) return {};
		const last = opts.ruleLook?.(r.id);
		const timed = (last?.look ?? "absent") === "absent" && last ? { nextLookAt: stamp(last.nextAt) } : {};
		return { waitsFor: maskSecrets(w.raw), look: lookLine(last?.look, undefined, String), ...timed };
	}

	function automation(cwd: string, sessionId: any, child: PageChild) {
		if (!fs.existsSync(LOOPS_DIR)) return { installed: false, dir: LOOPS_DIR };
		const currentSession = sessionId || (child.sessionFile ? readSessionHead(child.sessionFile)?.id : undefined);
		const inThisProject = (j: any) => sameProject(j.cwd, cwd);
		const allJobs = listed(loopsHere());
		const now = Date.now();
		const hostPid = liveHostService(LOOPS_DIR, { self: true })?.pid;
		const hostUp = hostPid !== undefined;
		const paused = hostUp ? undefined : child.live.runtime?.paused || "pi-loops is not running";
		const view = pageOwnerView(currentSession, child, paused);
		const owned = (j: any) => ({ stateful: !!j.stateful, sessionId: typeof j.sessionId === "string" ? j.sessionId : undefined });
		const queues = new Map<string, Row[]>();
		const heldClaim = (j: any): { id: string; pid: number; started_at: string } | undefined => {
			if (j.stateful || typeof j.sessionId !== "string" || typeof j.id !== "string") return undefined;
			let rows = queues.get(j.sessionId);
			if (!rows) {
				try {
					rows = new RequestStore(LOOPS_DIR).list(j.sessionId);
				} catch {
					rows = [];
				}
				queues.set(j.sessionId, rows);
			}
			const claim = jobClaim(j.id, rows);
			return claim && claimAlive(claim) ? claim.run : undefined;
		};
		const jobs = allJobs.filter(inThisProject).map((j: any) => cleanRow({
			id: j.id,
			name: j.name,
			label: loopLabel({ id: String(j.id), name: typeof j.name === "string" ? j.name : undefined }),
			schedule: j.schedule && typeof j.schedule === "object" ? (scheduleWords(j.schedule) ?? "?") : "?",
			stateful: !!j.stateful,
			enabled: !!j.enabled,
			proposed: !!j.proposed,
			prompt: maskSecrets(j.prompt),
			runs: j.status.runs,
			lastError: maskSecrets(j.status.error),
			failing: failingJobs([j])[0]?.status.streak,
			running: !!j.status.run || heldClaim(j) !== undefined,
			run: j.status.run && typeof j.status.run.runId === "string" && hostPid !== undefined && j.status.run.pid === hostPid ? { runId: j.status.run.runId, since: j.status.run.startedAt } : heldClaim(j) && hostPid !== undefined && heldClaim(j)!.pid === hostPid ? { runId: heldClaim(j)!.id, since: heldClaim(j)!.started_at } : undefined,
			lastEnd: lastEndOf(j.id),
			...loopWorth(j, now),
			wake: j.stateful && j.status.wake ? { at: j.status.wake.at, note: plainLine(maskSecrets(j.status.wake.note)) } : undefined,
			quiet: j.stateful && j.status.quiet && Date.parse(j.status.quiet.until) > now ? { until: j.status.quiet.until, why: plainLine(maskSecrets(j.status.quiet.why)) } : undefined,
			gate: j.stateful && j.status.gate ? { command: gateShown(j.status.gate.command), looks: j.status.gate.looks, ...(j.status.gate.since ? { since: j.status.gate.since } : {}), ...(j.status.gate.failing !== undefined ? { failing: gateShown(j.status.gate.failing) } : {}) } : undefined,
			cwd: j.cwd,
			fired: j.status.fired,
			collapsed: j.status.collapsed,
			ref: j.name || j.id,
			next: j.enabled && runsSomewhere(owned(j), view) ? nextRunStamp({ schedule: j.schedule, createdAt: j.createdAt, fired: j.status.fired, quietUntil: j.status.quiet?.until }, now) : undefined,
			asleep: j.enabled ? asleepNote(owned(j), view) : undefined,
		}));
		const allRules = rulesHere();
		const rules = allRules
			.filter(inThisProject)
			.map((r: any) => cleanRow({ id: r.id, condition: maskSecrets(r.condition), action: maskSecrets(r.action), enabled: !!r.enabled, proposed: !!r.proposed, fireOnce: !!r.fireOnce, firedAt: r.firedAt, ...ruleWait(r) } as Record<string, unknown>));
		const elsewhere = { jobs: allJobs.length - jobs.length, rules: allRules.length - rules.length };

		let inboxNew = 0;
		let inboxDecisions = 0;
		try {
			const fresh = inbox.listNew();
			inboxNew = fresh.length;
			inboxDecisions = fresh.filter((e) => e.kind === "checkpoint").length;
		} catch (err: any) {
			opts.log(`pi-loops web: inbox: ${errorText(err)}`);
		}

		return { installed: true, dir: LOOPS_DIR, jobs, rules, inboxNew, inboxDecisions, elsewhere, hostPid, lastCheck: lastCheckIn(cwd), ...(upgradeHeld(LOOPS_DIR) ? { upgradeHold: holdLine(olderPids(LOOPS_DIR)) } : {}), paused: jobs.some((j: any) => j.enabled && (j.stateful || whereRuns(owned(j), view).kind === "paused")) || rules.some((r: any) => r.enabled) ? paused : undefined };
	}

	const requests = new RequestStore(LOOPS_DIR);
	const leases = new LeaseStore(LOOPS_DIR);
	const audit = new TriggerStore(LOOPS_DIR);
	const jobStore = new JobStore(LOOPS_DIR);
	const clock = clockStore(LOOPS_DIR);
	const history = historyOf(jobStore);
	const said = new Map<string, string>();
	const readFor = <T>(kind: string, load: () => T[]): T[] => {
		try {
			const read = load();
			said.delete(kind);
			return read;
		} catch (err: any) {
			const why = errorText(err);
			if (said.get(kind) !== why) opts.log(`pi-loops web: ${kind}: ${why}`);
			said.set(kind, why);
			return [];
		}
	};
	const loopsHere = (): LoopJob[] => readFor("jobs", () => jobStore.load());
	const rulesHere = (): DynamicTriggerRule[] => readFor("rules", () => audit.load());
	const listed = (jobs: readonly LoopJob[]): ListedJob[] => {
		let byJob: ReadonlyMap<string, JobHistory> = new Map();
		if (jobs.length) {
			try { byJob = history(); }
			catch (err: any) { opts.log(`pi-loops web: loop state: ${errorText(err)}`); }
		}
		let cursors: ClockFile["jobs"] = {};
		try { cursors = clock.read().jobs; }
		catch (err: any) { opts.log(`pi-loops web: clock: ${errorText(err)}`); }
		return jobs.map((j) => {
			try {
				let rows: Row[] = [];
				try { const lane = j?.stateful && typeof j.id === "string" ? loopLane(j.id) : undefined; if (lane) rows = requests.list(lane); }
				catch { /* an unreadable lane lists as one with no rows */ }
				return listedJob(j, typeof j?.id === "string" ? cursors[j.id] : undefined, rows, typeof j?.id === "string" ? byJob.get(j.id) : undefined);
			} catch (err: any) {
				opts.log(`pi-loops web: loop state: ${errorText(err)}`);
				return { ...j, status: { runs: 0, collapsed: 0, streak: 0 } };
			}
		});
	};
	const pool = opts.pool;
	const signed = (child: PageChild) => createdBy(child, VERSION);
	const index = new ConversationIndex(opts.sessionsRoot, undefined, () => leases.list().flatMap((l) => (l.sessionFile ? [l.sessionFile] : [])));
	function needsYouBySession(jobs: readonly LoopJob[]): Map<string, number> {
		const out = new Map<string, number>();
		const add = (session: unknown) => { if (typeof session === "string" && session) out.set(session, (out.get(session) ?? 0) + 1); };
		for (const e of signalSources().inbox) if (isListed(e) && e.kind === "checkpoint") add(e.session_id);
		for (const p of [...jobs, ...rulesHere()]) add(p.proposed?.session);
		return out;
	}

	function listedFindings(): InboxEntry[] {
		return signalSources().inbox.filter(isListed);
	}

	function projectCwds(all: readonly SessionLease[], jobs: unknown, alive: (h: LeaseHolder) => boolean, findings: readonly InboxEntry[] = []): string[] {
		return [
			...all.flatMap((l) => (l.cwd && l.holder && alive(l.holder) ? [l.cwd] : [])),
			...(Array.isArray(jobs) ? jobs.flatMap((j: any) => (typeof j?.cwd === "string" ? [j.cwd] : [])) : []),
			...findings.map((e) => e.cwd).filter((c): c is string => typeof c === "string" && c !== ""),
		];
	}

	function knownProject(cwd: string): boolean {
		const jobs = loopsHere();
		return index.projects({ projectCwds: () => projectCwds(leases.list(), jobs, (h) => holderAlive(h), listedFindings()) }).some((p) => p.cwd === cwd);
	}

	async function conversationList(cwdAsked: string | null, sessionAsked: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
		const all = leases.list();
		const byId = new Map(all.map((l) => [l.sessionId, l]));
		const alive = new Map<string, boolean>();
		const aliveOnce = (h: LeaseHolder) => {
			const key = `${h.pid}:${h.procStart ?? ""}:${h.acquiredAt}`;
			if (!alive.has(key)) alive.set(key, holderAlive(h));
			return alive.get(key) as boolean;
		};
		const waiting = new Set<string>(requests.sessions());
		const jobs = loopsHere();
		const findings = listedFindings();
		const readers: RowReaders = {
			lease: (id) => byId.get(id),
			alive: aliveOnce,
			open: (id) => pool.has(id),
			needsYou: () => needsYouBySession(jobs),
			queued: (id) => {
				if (!waiting.has(id)) return 0;
				try {
					return requests.list(id).filter((row) => row.kind === "input").length;
				} catch {
					return 0;
				}
			},
			projectCwds: () => projectCwds(all, jobs, aliveOnce, findings),
		};
		const scan = index.scan();
		const findingCwds = new Set(findings.flatMap((e) => e.cwd ? [e.cwd] : []));
		const findingPaths = [...findingCwds];
		const projects = index.projects(readers, scan).map((project) => {
			const hasInboxFindings = findingCwds.has(project.cwd) || findingPaths.some((cwd) => sameProject(cwd, project.cwd));
			return hasInboxFindings ? { ...project, hasInboxFindings: true } : project;
		});
		const known = (cwd: string | undefined) => (cwd !== undefined && projects.some((p) => p.cwd === cwd) ? cwd : undefined);
		let cwd = cwdAsked ?? undefined;
		if (cwd === undefined) {
			const session = sessionAsked ? idFrom(sessionAsked) : undefined;
			cwd = (session !== undefined ? (known(byId.get(session)?.cwd) ?? known(index.byId(session)?.cwd)) : undefined) ?? projects[0]?.cwd;
		}
		if (cwd === undefined) return { status: 200, body: { cwd: null, rows: [], more: 0, projects } };
		const listed = known(cwd) !== undefined ? await index.rows(cwd, readers, scan) : undefined;
		if (!listed) return { status: 404, body: { error: "no such project" } };
		return { status: 200, body: { cwd, rows: listed.rows, more: listed.more, projects } };
	}

	function imagesOf(row: any) {
		try {
			return requests.images(row);
		} catch (err: any) {
			opts.log(`pi-loops web: ${errorText(err)}`);
			return [];
		}
	}

	function queuedRequests(sessionId: any, idle = false, child: PageChild) {
		if (typeof sessionId !== "string" || !sessionId || child.catalog.piLoopsLoaded === false) return [];
		const holder = holderNow(sessionId, child);
		const now = Date.now();
		let rows: any[];
		try {
			rows = queueOrder(requests.list(sessionId));
		} catch (err: any) {
			opts.log(`pi-loops web: requests: ${errorText(err)}`);
			return [];
		}
		const failed = rows.filter((row) => row.source === "person" && row.last_error !== undefined);
		for (const row of failed) {
			const images = imagesOf(row);
			requests.remove(sessionId, [row.id]);
			const refused = child.live.refusedSend;
			const error = refused && row.last_error === NO_TURN_WHY && refused.at >= Date.parse(row.created_at) ? redact(refused.error) : maskSecrets(row.last_error);
			audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "failed", sourceLabel: row.source, eventLabel: sessionId, details: { session_id: sessionId, error, returned: "to the composer" } });
			child.broadcast({ type: "send_failed", id: row.id, text: row.payload?.text ?? "", images, error });
		}
		const jobNames = new Map<string, string>(loopsHere().flatMap((j) => (typeof j.id === "string" && typeof j.name === "string" ? [[j.id, j.name] as [string, string]] : [])));
		return rows
			.filter((row) => !failed.includes(row))
			.map((row) => ({
				id: row.id,
				source: row.source,
				label: queueSourceLabel(row.source, (id) => jobNames.get(id)),
				text: maskSecrets(String(row.payload?.text ?? "").replace(/^\[Trigger [^\]]+\]\s*/, "")).slice(0, row.source === "person" && !producerAlive(row) ? Infinity : TEXT_PREVIEW),
				images: row.payload?.images?.length ?? 0,
				created_at: row.created_at,
				mine: mine(row, child),
				offered: row.source === "person" && !producerAlive(row),
				stuck: untaken(row, holder, now, idle, child),
			}));
	}

	function holderNow(sessionId: string, child: PageChild) {
		let lease;
		try {
			lease = leases.read(sessionId);
		} catch {
			return undefined;
		}
		const holder = lease?.holder;
		if (!holder || !holderAlive(holder)) return undefined;
		return { kind: holderOf(lease, () => true, false).kind, pid: holder.pid, mine: holder.pid === child.pid, aside: holder.aside === true, delivers: holderDelivers(holder), turns: holder.turns === true, ...(holder.turnSince ? { turnSince: holder.turnSince } : {}) };
	}

	const viewerMarks = new WeakMap<PageChild, { size: number; mtimeMs: number }>();
	const viewerReadAt = new WeakMap<PageChild, number>();
	function viewerCatchUp(child: PageChild, holder: ReturnType<typeof holderNow>, busy: boolean) {
		const file = child.sessionFile;
		if (!file || !holder) return;
		let now;
		try {
			const st = fs.statSync(file);
			now = { size: st.size, mtimeMs: st.mtimeMs };
		} catch {
			return;
		}
		const mark = viewerMarks.get(child);
		if (!mark) return void viewerMarks.set(child, now);
		const last = viewerReadAt.get(child);
		if (!shouldReadAgain({ holder, busyHere: busy, readMark: mark, now, sinceLastMs: last === undefined ? Infinity : Date.now() - last, newMessage: () => addedMessage(file, mark.size, now.size) })) return;
		viewerReadAt.set(child, Date.now());
		viewerMarks.set(child, now);
		child.broadcast({ type: "reread", why: "your terminal answered — the conversation above was read again" });
	}

	function catchUp(child: PageChild) {
		const sessionId = child.sessionId;
		if (!sessionId || child.catalog.piLoopsLoaded === false) return;
		const holder = holderNow(sessionId, child);
		if (!holder?.mine || !holder.aside) return;
		const last = caughtUpAt.get(child);
		if (last !== undefined && Date.now() - last < CATCH_UP_EVERY_MS) return;
		caughtUpAt.set(child, Date.now());
		child
			.swapSession(undefined, { restoreModel: true, reopen: true })
			.then((answer: any) => opts.log(answer?.success ? `page: ${shortSessionId(sessionId)} read again from disk; it is current` : `page: ${shortSessionId(sessionId)} could not be read again: ${answer?.error ?? "no answer"}`))
			.catch((err: any) => opts.log(`page: ${shortSessionId(sessionId)} could not be read again: ${errorText(err)}`));
	}
	const caughtUpAt = new WeakMap<PageChild, number>();

	async function snapshot(child: PageChild) {
		catchUp(child);
		const state = await child.snapshot({ requests: (sessionId, idle) => queuedRequests(sessionId, idle, child), automation: (cwd, sessionId) => automation(cwd, sessionId, child) });
		pool.follow(child);
		if (child.catalog.piLoopsLoaded === undefined) await child.refreshCommands();
		const piLoops = child.catalog.piLoopsLoaded !== false;
		const id = typeof state.sessionId === "string" && state.sessionId ? state.sessionId : child.sessionId;
		const h = id ? holderNow(id, child) : undefined;
		viewerCatchUp(child, h, !!state.busy || !!state.compacting);
		return { ...state, holder: h ? { kind: h.kind, pid: h.pid, mine: h.mine, delivers: h.delivers, aside: h.aside, piLoops, ...(h.turnSince ? { turnSince: h.turnSince } : {}) } : { kind: "none", mine: false, delivers: false, aside: false, piLoops } };
	}

	const clients = () => pool.list().reduce((n, c) => n + c.clients.size, 0);

	const CHECK: CheckOptions = { token: TOKEN, allowHosts: opts.allowHosts, loopback: LOOPBACK };
	const devices = new DeviceStore(LOOPS_DIR, TOKEN, opts.log);
	const urlKeys = new UrlKeys();
	const deviceCookie = (id: string) => `${DEVICE_COOKIE}=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`;

	const OPEN_KEY_MS = 60_000;
	const openKeys = new Map<string, { sessionId: string; expires: number; file?: string }>();
	function dropOpenKey(key: string) {
		const file = openKeys.get(key)?.file;
		openKeys.delete(key);
		if (file) guard(opts.log, "remove open file", () => removeOpenFile(file))();
	}
	function openKeyFor(sessionId: string, ttlMs = OPEN_KEY_MS) {
		const now = Date.now();
		for (const [key, v] of openKeys) if (v.expires <= now) dropOpenKey(key);
		const key = randomBytes(16).toString("hex");
		openKeys.set(key, { sessionId, expires: now + ttlMs });
		return key;
	}
	function openFileFor(sessionId: string) {
		const openKey = openKeyFor(sessionId);
		const openFile = writeOpenFile(LOOPS_DIR, `${api.url()}c/${encodeURIComponent(sessionId)}/?open=${openKey}`);
		openKeys.get(openKey)!.file = openFile;
		setTimeout(() => {
			if (openKeys.get(openKey)?.file === openFile) dropOpenKey(openKey);
		}, OPEN_KEY_MS).unref();
		return { openKey, openFile };
	}
	function spendOpenKey(key: string | null) {
		const found = key ? openKeys.get(key) : undefined;
		if (!key || !found) return undefined;
		dropOpenKey(key);
		return found.expires > Date.now() ? found.sessionId : undefined;
	}
	guard(opts.log, "sweep open files", () => sweepOpenFiles(LOOPS_DIR))();

	let pairCode = "";
	let pairTries = 0;
	let pairExpires = 0;

	function newPairCode() {
		pairCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
		pairExpires = Date.now() + PAIR_TTL_MS;
		pairTries = 0;
		return pairCode;
	}

	function clearPairCode() {
		pairCode = "";
		pairExpires = 0;
	}

	function spendPairCode(given: string | null) {
		if (pairCode && Date.now() > pairExpires) clearPairCode();
		if (!pairCode || given == null) return false;
		if (typeof given !== "string" || !/^\d{6}$/.test(given)) {
			if (given) spendTry();
			return false;
		}
		if (sameSecret(given, pairCode)) {
			clearPairCode();
			return true;
		}
		spendTry();
		return false;
	}

	function spendTry() {
		if (++pairTries >= PAIR_MAX_TRIES) {
			clearPairCode();
			opts.log("pi-loops web: too many wrong pairing codes; ask for another one");
		}
	}

	function rememberPref(key: "model" | "thinking", setting: string) {
		writeUiPref(LOOPS_DIR, key, setting);
	}

	const previews = new Map<string, { html: string; at: number }>();

	function idFrom(raw: string) {
		try {
			return sessionFileName(decodeURIComponent(raw));
		} catch {
			return undefined;
		}
	}

	async function newConversation(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		if (Object.keys(b).length === 0) {
			const root = rootPage();
			if (!root || !("newIn" in root)) return { status: 409, body: { error: "there is no project to start a conversation in" } };
			b = { cwd: root.newIn };
		} else if (Object.keys(b).some((k) => k !== "cwd") || typeof b.cwd !== "string" || !b.cwd || !knownProject(b.cwd)) return { status: 400, body: { error: "not a project the page lists" } };
		const cwd = b.cwd as string;
		let fresh: { sessionId: string } | { error: string };
		try {
			fresh = await startConversation(pool, cwd, argsFor(undefined, cwd));
		} catch (err: any) {
			return { status: 503, body: { error: errorText(err) } };
		}
		if ("error" in fresh) return { status: 503, body: { error: fresh.error } };
		return { status: 200, body: { url: `/c/${encodeURIComponent(fresh.sessionId)}/` } };
	}

	const viewOf = (sessionId: string): ChildView | undefined => pool.views().find((v) => v.sessionId === sessionId);
	const NO_SUCH = { error: "no such conversation" };
	const waitingLine = (label: string) => `pi-loops is running ${label} in this conversation; it opens when the turn ends`;
	const unsavedLine = "This conversation is open in a terminal and has nothing saved yet; it opens here after its first answer";
	const crashLine = `pi stopped ${PAGE_CRASH_BUDGET.count} times within ${PAGE_CRASH_BUDGET.windowMs / 60_000} minutes in this conversation, so it is not started again on its own`;

	type Opened = { child: PageChild } | { status: number; body: Record<string, unknown>; decision?: ReturnType<typeof decideOpen> };

	async function conversation(sessionId: string | undefined): Promise<Opened> {
		if (sessionId === undefined) return { status: 404, body: NO_SUCH };
		const lease: Partial<Pick<SessionLease, "sessionFile" | "cwd" | "holder">> | undefined = opts.sessions.known(sessionId) ?? (pool.get(sessionId) ? undefined : index.byId(sessionId));
		const fileMissing = !!lease?.sessionFile && !fs.existsSync(lease.sessionFile);
		if (lease?.sessionFile && !fileMissing) pool.forgetMove(sessionId);
		const have = pool.get(sessionId);
		const known = have ? undefined : lease;
		if (!have && !(known?.cwd && known.sessionFile)) return { status: 404, body: NO_SUCH };
		const decision = decideOpen({ child: have ? viewOf(sessionId) : undefined, heldTurn: opts.heldTurn?.(sessionId), lease: known, fileMissing, crashes: pool.crashes(sessionId), now: Date.now() });
		if (decision.kind === "wait-background") return { status: 409, body: { error: waitingLine(decision.label), waiting: { runId: decision.runId, label: decision.label } }, decision };
		if (decision.kind === "wait-terminal") return { status: 409, body: { error: unsavedLine }, decision };
		if (decision.kind === "crash-looping") return { status: 503, body: { error: crashLine }, decision };
		if (have) return { child: have };
		try {
			return { child: await pool.open({ sessionId, sessionFile: known?.sessionFile, cwd: known?.cwd as string, piArgs: argsFor(sessionId, known?.cwd as string) }) };
		} catch (err: any) {
			return { status: 503, body: { error: errorText(err) } };
		}
	}

	function argsFor(sessionId: string | undefined, cwd: string): string[] {
		const own = sessionId === undefined ? [] : pool.argsOf(sessionId);
		if (own.length) return own;
		const live = pool.list().map((c) => ({ cwd: c.cwd, at: c.startedAt, args: c.piArgs }));
		let recorded: Array<{ cwd?: string; at: number; args: string[] }> = [];
		try {
			recorded = leases
				.list()
				.filter((l) => l.cwd === cwd && l.sessionId !== sessionId)
				.map((l) => ({ cwd: l.cwd, at: Date.parse(l.updatedAt) || 0, args: pool.argsOf(l.sessionId) }));
		} catch (err: any) {
			opts.log(`pi-loops web: leases: ${errorText(err)}`);
		}
		const project = projectArgs(cwd, [...live, ...recorded]);
		if (project.length) return project;
		const loadsUs = [...pool.list().map((c) => ({ args: c.piArgs, base: c.cwd })), { args: process.argv.slice(2), base: process.cwd() }].some(({ args, base }) => loadsPiLoops(args, base));
		return loadsUs ? ["-e", PACKAGE_ROOT] : [];
	}


	const inbox = new Inbox(LOOPS_DIR);
	type PageCard = InboxCard & { line?: string; cancel?: true };
	const answers: PersonAnswers = personAnswers({
		inbox,
		requests,
		jobs: jobStore,
		audit,
		sessionFile: (id) => conversationThere(id)?.file,
		self: () => ({ pid: process.pid, instance: "page", procStart: procStart(process.pid), version: VERSION }),
		now: Date.now,
		log: opts.log,
	});

	function leaseOf(sessionId: string): SessionLease | undefined {
		try {
			return leases.read(sessionId);
		} catch {
			return undefined;
		}
	}

	const answerReads: AnswerReads = { rows: (lane) => requests.list(lane), runSummary: (runId) => signalSources().runs.find((r) => r.runId === runId)?.summary, lease: leaseOf };

	function conversationThere(sessionId: string | undefined): { sessionId: string; file?: string; cwd?: string } | undefined {
		if (!sessionId) return undefined;
		let id: string;
		try {
			id = sessionFileName(sessionId);
		} catch {
			return undefined;
		}
		const child = pool.get(id);
		const lease = opts.sessions.known(id);
		if (child) {
			const file = [lease?.sessionFile, index.byId(id)?.sessionFile].find((f) => f !== undefined && fs.existsSync(f));
			return file ? { sessionId: id, file, cwd: child.cwd } : { sessionId: id, cwd: child.cwd };
		}
		if (lease?.sessionFile && fs.existsSync(lease.sessionFile)) return { sessionId: id, file: lease.sessionFile, cwd: lease.cwd };
		const found = index.byId(id);
		if (found && fs.existsSync(found.sessionFile)) return { sessionId: id, file: found.sessionFile, cwd: found.cwd };
		return undefined;
	}

	const jobNames = () => {
		return new Map<string, { id: string; name?: string }>(loopsHere().flatMap((j) => (typeof j?.id === "string" ? [[j.id, typeof j.name === "string" ? { id: j.id, name: j.name } : { id: j.id }]] : [])));
	};

	function activityListing(cwdAsked: string | null, sessionAsked: string | null): { status: number; body: Record<string, unknown> } {
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const here = sessionAsked ? idFrom(sessionAsked) : undefined;
		const cwd = cwdAsked || (here ? (leaseOf(here)?.cwd ?? conversationThere(here)?.cwd) : undefined) || undefined;
		const jobList = listed(loopsHere());
		const findings = inbox.list();
		const attentionNow = (inCwd: string | undefined) => attentionFrom({ findings, jobs: jobList, cwd: inCwd, inProject: sameProject, budget: opts.budget?.(), day: stamp().slice(0, 10) });
		if (sessionAsked && !cwd) return { status: 200, body: { cwd: null, items: [], more: 0, failed: 0, attention: machineWide(attentionNow(undefined)) } };
		const ruleList = rulesHere();
		const activity = activityFrom({
			runs: tailRecords(jobStore.runsFile),
			audit: tailRecords(audit.auditFile),
			findings,
			jobs: new Map(jobList.map((j) => [String(j.id), j])),
			rules: new Map(ruleList.map((r) => [String(r.id), { condition: String(r.condition ?? ""), createdBy: r.createdBy }])),
			cwd,
			inProject: sameProject,
			sessionId: here,
			sinceMs: Date.now() - ACTIVITY_WINDOW_MS,
		});
		const items = activity.items.map((i) => (i.kind === "run" ? { ...i, source: { ...i.source, label: loopLabel(i.source) } } : i));
		return { status: 200, body: { cwd: cwd ?? null, ...activity, items, attention: attentionNow(cwd) } };
	}

	function inboxListing(cwdAsked: string | null, sessionAsked: string | null): { status: number; body: Record<string, unknown> } {
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const here = sessionAsked ? idFrom(sessionAsked) : undefined;
		const all = inbox.list();
		const fresh = all.filter(isListed);
		const cwd = cwdAsked || (here ? (leaseOf(here)?.cwd ?? conversationThere(here)?.cwd) : undefined) || undefined;
		const matched = new Map<string, boolean>();
		const sameAsked = (a: string, b: string) => {
			let yes = matched.get(a);
			if (yes === undefined) matched.set(a, (yes = sameProject(a, b)));
			return yes;
		};
		const scoped = (entries: InboxEntry[]) => (cwd ? inProject(entries, cwd, sameAsked) : entries);
		const jobs = jobNames();
		const rules = new Map(rulesHere().map((r) => [String(r.id), r.condition]));
		const runs = signalSources().runs;
		const transcript = (e: InboxEntry) => {
			const named = findingTranscript(e, runs);
			return named && readableRun(named);
		};
		const ctx = { here, loopName: (id: string) => jobs.get(id)?.name, ruleCondition: (id: string) => (typeof rules.get(id) === "string" ? (rules.get(id) as string) : undefined), transcript };
		const cards = cardsOf(scoped(fresh), ctx);
		const shown: PageCard[] = newestCards(cards, INBOX_CARDS_MAX);
		const now = Date.now();
		const answered = all.filter((e) => {
			const a = e.answer;
			if (!a || a.state === "unreadable") return false;
			return a.state === "pending" || a.state === "started" || now - Date.parse(a.at) < ACTIVITY_WINDOW_MS;
		});
		const byId = new Map(answered.map((e) => [e.id, e]));
		const handled: PageCard[] = newestCards(cardsOf(scoped(answered), ctx), INBOX_CARDS_MAX).map((c) => {
				const e = byId.get(c.id)!;
				const line = answerLineFrom(e, answerReads);
				return { ...c, ...(line ? { line } : {}), ...(e.answer?.state === "pending" ? { cancel: true as const } : {}) };
			});
		let away: ReturnType<typeof awayIn> | null = null;
		try {
			away = cwd ? awayIn(LOOPS_DIR, cwd, here, now, all) : null;
		} catch (err: any) {
			opts.log(`pi-loops web: away summary: ${errorText(err)}`);
		}
		const offer = cwd && here ? startersFor(cwd, leaseOf(here)?.cwd ?? conversationThere(here)?.cwd) : undefined;
		return { status: 200, body: { cwd: cwd ?? null, cards: shown, more: cards.length - shown.length, handled, elsewhere: fresh.length - scoped(fresh).length, chips: DISMISS_CHIPS, decisionChips: DECISION_CHIPS, away, ...(offer ? { starters: offer } : {}) } };
	}

	let starterList: Starter[] | undefined;
	function startersFor(cwd: string, conversationCwd: string | undefined): Starter[] | undefined {
		if (!conversationCwd || !sameProject(cwd, conversationCwd)) return undefined;
		const inHere = (list: readonly { cwd?: unknown }[]) => list.some((x) => typeof x.cwd === "string" && sameProject(x.cwd, cwd));
		if (inHere(loopsHere()) || inHere(rulesHere())) return undefined;
		if (!starterList) {
			try {
				starterList = starters(listRecipes());
			} catch (err: any) {
				opts.log(`pi-loops web: starters: ${errorText(err)}`);
				starterList = [];
			}
		}
		return starterList.length ? starterList : undefined;
	}

	function markSeenFromPage(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const keys = Object.keys(b).sort();
		if (keys.length !== 2 || keys[0] !== "at" || keys[1] !== "cwd") return { status: 400, body: { error: "a mark is a cwd and an at, nothing else" } };
		if (typeof b.cwd !== "string" || !b.cwd || typeof b.at !== "string") return { status: 400, body: { error: "cwd and at are text" } };
		const at = Date.parse(b.at);
		if (!ISO_TIME.test(b.at) || !Number.isFinite(at)) return { status: 400, body: { error: "at is not an ISO time" } };
		if (at > Date.now() + SEEN_AHEAD_MS) return { status: 400, body: { error: "at is in the future" } };
		if (!knownProject(b.cwd)) return { status: 404, body: { error: "no such project" } };
		const since = markProjectSeen(LOOPS_DIR, b.cwd, b.at);
		opts.log(`pi-loops web: marked ${plainText(b.cwd)} seen at ${since}`);
		return { status: 200, body: { since } };
	}

	async function clearInboxFromPage(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const keys = Object.keys(b).sort();
		if (keys.length !== 1 || keys[0] !== "cwd") return { status: 400, body: { error: "a clear is a cwd, nothing else" } };
		if (typeof b.cwd !== "string" || !b.cwd) return { status: 400, body: { error: "cwd is text" } };
		const cwd = b.cwd;
		if (!knownProject(cwd)) return { status: 404, body: { error: "no such project" } };
		const inClearedProject = (e: InboxEntry) => belongsToProject(e, cwd, sameProject);
		const dismissed = await answers.clear(inClearedProject, { by: "page", session: "" });
		const left = inbox.listNew().filter((e) => e.ask && inClearedProject(e)).length;
		opts.log(`pi-loops web: cleared ${dismissed.length} new finding(s) in ${plainText(cwd)}; ${left} question(s) left`);
		return { status: 200, body: { ok: true, dismissed: dismissed.length, left, line: clearPageLine(dismissed.length, left) } };
	}

	async function inboxBody(req: http.IncomingMessage, max = INBOX_BODY_MAX): Promise<{ ok: Record<string, unknown> } | { status: number; error: string }> {
		let b: unknown;
		try {
			b = await body(req, max);
		} catch (err: any) {
			return err?.status === 413 ? { status: 413, error: "request too large" } : { status: 400, error: "the body is not JSON" };
		}
		if (!b || typeof b !== "object" || Array.isArray(b)) return { status: 400, error: "the body is not a JSON object" };
		return { ok: b as Record<string, unknown> };
	}

	function findingNamed(id: unknown): { entry: InboxEntry } | { status: number; body: Record<string, unknown> } {
		if (typeof id !== "string" || !isId("inb", id)) return { status: 400, body: { error: "bad id" } };
		const entry = inbox.list().find((e) => e.id === id);
		if (!entry) return { status: 404, body: { error: "no such finding" } };
		if (entry.status !== "new") return { status: 409, body: { error: `already ${entry.status}`, status: entry.status } };
		return { entry };
	}

	function exactly(b: Record<string, unknown>, keys: string[], booleanKeys: string[] = []): { status: number; body: Record<string, unknown> } | undefined {
		const extra = Object.keys(b).filter((k) => !keys.includes(k));
		if (extra.length) return { status: 400, body: { error: `unknown field ${JSON.stringify(extra[0].slice(0, 40))}` } };
		const missing = keys.find((k) => typeof b[k] !== "string" && !(booleanKeys.includes(k) && typeof b[k] === "boolean"));
		if (missing) return { status: 400, body: { error: `${missing} must be a string` } };
		return undefined;
	}

	function stopLoopRun(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const refused = exactly(b, ["runId"]);
		if (refused) return refused;
		const runId = b.runId as string;
		if (!isId("run", runId)) return { status: 400, body: { error: "bad run id" } };
		const answer = opts.stopRun(runId);
		return { status: 200, body: "stopping" in answer ? { ok: true, stopping: answer.stopping } : { ok: false, finished: true } };
	}

	function clearLoopWake(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const refused = exactly(b, ["jobId"]);
		if (refused) return refused;
		const jobId = b.jobId as string;
		if (!PAGE_ID.test(jobId)) return { status: 400, body: { error: "bad job id" } };
		try {
			const job = jobStore.load().find((j) => j.id === jobId);
			if (!job || !job.stateful || typeof job.cwd !== "string" || !job.cwd || !knownProject(job.cwd)) return { status: 404, body: { error: "no such loop" } };
			return { status: 200, body: { ok: true, removed: clock.clearWake(job.id) } };
		} catch (err: any) {
			opts.log(`pi-loops web: wake ${jobId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the loop" } };
		}
	}

	async function setLoopState(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const enabled = b.enabled;
		if (typeof enabled !== "boolean") return { status: 400, body: { error: "enabled is true or false" } };
		const refused = exactly(b, ["jobId", "enabled"], ["enabled"]);
		if (refused) return refused;
		const jobId = b.jobId as string;
		if (!PAGE_ID.test(jobId)) return { status: 400, body: { error: "bad job id" } };
		try {
			const job = jobStore.load().find((j) => j.id === jobId);
			if (!job || typeof job.cwd !== "string" || !job.cwd || !knownProject(job.cwd)) return { status: 404, body: { error: "no such loop" } };
			if (job.proposed) return { status: 409, body: { error: "the loop is proposed: answer the proposal" } };
			if (job.enabled === enabled) return { status: 200, body: { ok: true, enabled, line: enabled ? "already on" : "already paused" } };
			const after = await switchJob({ jobs: jobStore, clock }, job.id, enabled);
			if (!after) return { status: 404, body: { error: "no such loop" } };
			if (after.enabled !== enabled) return { status: 409, body: { error: "the loop is proposed: answer the proposal" } };
			const row = scheduleAudit(job, after, { sourceLabel: "page" });
			if (row) audit.appendAudit({ ...row, traceId: newTraceId() });
			return { status: 200, body: { ok: true, enabled: after.enabled, line: after.enabled ? "resumed" : "paused" } };
		} catch (err: any) {
			opts.log(`pi-loops web: loop state ${jobId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the loop" } };
		}
	}

	async function tuneLoop(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const refused = exactly(b, ["jobId", "key", "choice"]);
		if (refused) return refused;
		const { jobId, key, choice } = b as { jobId: string; key: string; choice: string };
		if (!PAGE_ID.test(jobId)) return { status: 400, body: { error: "bad job id" } };
		if (choice !== "apply" && choice !== "keep") return { status: 400, body: { error: "choice is apply or keep" } };
		if (key.length > TUNE_KEY_MAX) return { status: 400, body: { error: "bad key" } };
		try {
			return await tuneJob(jobId, key, choice);
		} catch (err: any) {
			opts.log(`pi-loops web: tune ${jobId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the loop" } };
		}
	}

	async function tuneJob(jobId: string, key: string, choice: "apply" | "keep"): Promise<{ status: number; body: Record<string, unknown> }> {
		const job = jobStore.load().find((j) => j.id === jobId);
		if (!job || typeof job.cwd !== "string" || !job.cwd || !knownProject(job.cwd)) return { status: 404, body: { error: "no such loop" } };
		const now = Date.now();
		const suggestion = suggestTune(listed([job])[0], signalOf(job.id, now), now);
		const changed ={ status: 409, body: { error: "the suggestion changed" } };
		if (!suggestion || suggestion.key !== key) return changed;
		const sameSchedule = (j: LoopJob) => j.enabled && !listed([j])[0].status.run && j.tuneKept !== key && formatSchedule(j.schedule) === formatSchedule(job.schedule);
		if (choice === "keep") {
			let kept = false;
			await jobStore.update(job.id, (j) => {
				if (!sameSchedule(j)) return;
				j.tuneKept = key;
				kept = true;
			});
			return kept ? { status: 200, body: { ok: true, kept: true } } : changed;
		}
		const applied = applyTune(job, clock.read().jobs[job.id], suggestion, { now, maxPromptBytes: MAX_PROMPT_BYTES, checkName: () => undefined, others: [] });
		let after: LoopJob | undefined;
		await jobStore.update(job.id, (j) => {
			if (!sameSchedule(j)) return;
			Object.assign(j, applied.patch);
			after = { ...j };
		});
		if (!after) return changed;
		if (applied.slot !== undefined) clock.reset(job.id, applied.slot);
		const row = scheduleAudit(job, after, { sourceLabel: "page", suggestion: key });
		if (row) audit.appendAudit({ ...row, traceId: newTraceId() });
		if (applied.op === "disable") return { status: 200, body: { ok: true, op: applied.op, line: "paused" } };
		const next = applied.nextRun.kind === "at" ? { nextAt: stamp(applied.nextRun.at) } : applied.nextRun.kind === "due" ? { due: true } : {};
		return { status: 200, body: { ok: true, op: applied.op, line: `now ${scheduleWords(after.schedule)}`, schedule: scheduleWords(after.schedule), ...next } };
	}

	function refusedAnswer(refusal: StepRefusal): { status: number; body: Record<string, unknown> } {
		if (refusal.refused === "missing") return { status: 404, body: { error: "no such finding" } };
		if (refusal.refused === "already") return { status: 409, body: { error: `already ${refusal.status}`, status: refusal.status } };
		return { status: 409, body: { error: "already answered" } };
	}

	const whoOf = (e: InboxEntry, lane: string | undefined): string => answerWho(e, lane as InboxEntry["lane"], (id) => jobNames().get(id)?.name);

	async function claimFinding(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const named = findingNamed(b.id);
		if (!("entry" in named)) return named;
		const from = typeof b.from === "string" ? conversationThere(idFrom(b.from))?.sessionId : undefined;
		const said = await answers.say(named.entry.id, "yes", { by: "page", session: from ?? "" });
		if (said.said === "nothing") return refusedAnswer(said.refusal);
		if (said.said !== "Y1" && said.said !== "Y2") return { status: 500, body: { error: `a yes from the page came to ${said.said}` } };
		const entry = said.finding;
		const lane = said.said === "Y1" ? said.lane : entry.lane;
		const kept = !!entry.transcript && fs.existsSync(entry.transcript);
		audit.appendAudit({ cwd: entry.cwd, type: "request", traceId: entry.id, state: "claimed", sourceLabel: entry.source, eventLabel: lane, details: { finding: entry.id, from: "page", said: said.said, ...(said.said === "Y1" && !said.queued ? { queued: false } : {}) } });
		return { status: 200, body: { ok: true, id: entry.id, said: said.said, ...(lane ? { lane } : {}), line: yesPageLine(said, whoOf(entry, lane), kept, questionWindowOpen(entry, leaseOf)) } };
	}

	async function dismissFinding(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		if (b.reason !== undefined && b.reason !== null && typeof b.reason !== "string") return { status: 400, body: { error: "a reason is text" } };
		const reason = typeof b.reason === "string" ? screenText(b.reason).replace(/\s+/g, " ").trim() : "";
		if (Array.from(reason).length > INBOX_TEXT_MAX_CHARS) return { status: 400, body: { error: `reason is longer than ${INBOX_TEXT_MAX_CHARS} characters` } };
		const named = findingNamed(b.id);
		if (!("entry" in named)) return named;
		const said = await answers.say(named.entry.id, "no", { by: "page", session: "" }, reason ? { reason } : {});
		if (said.said === "nothing") return refusedAnswer(said.refusal);
		if (said.said !== "N1") return { status: 500, body: { error: `a no from the page came to ${said.said}` } };
		const entry = said.finding;
		const told = dismissOutcome(entry, entry.job_id ? jobNames().get(entry.job_id) : undefined, reason);
		audit.appendAudit({ cwd: entry.cwd, type: "request", traceId: entry.id, state: "dismissed", sourceLabel: entry.source, eventLabel: entry.session_id, details: { finding: entry.id, from: "page", reason: reason ? redact(reason) : null, chip: ([...DISMISS_CHIPS, ...DECISION_CHIPS] as readonly string[]).includes(reason) } });
		const line = entry.ask ? noQuestionLine("page", whoOf(entry, entry.ask.lane), entry.ask.lane) : dismissLine(told);
		return { status: 200, body: { ok: true, id: entry.id, told, line } };
	}

	async function cancelAnswer(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		if (typeof b.id !== "string" || !isId("inb", b.id)) return { status: 400, body: { error: "bad id" } };
		const out = await answers.cancel(b.id);
		if ("refusal" in out) return out.refusal.refused === "missing" ? { status: 404, body: { error: "no such finding" } } : { status: 409, body: { error: cancelRefusal(out.refusal) } };
		return { status: 200, body: { ok: true, id: out.cancelled.id, line: CANCELLED_LINE } };
	}

	function proposals(): Proposal[] {
		return [...jobStore.load().filter((j) => j.proposed).map((job): Proposal => ({ kind: "schedule", job })), ...audit.load().filter((r) => r.proposed).map((rule): Proposal => ({ kind: "rule", rule }))];
	}

	function watchListing(cwdAsked: string | null = null, sessionAsked: string | null = null): { status: number; body: Record<string, unknown> } {
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const ctx = { now: Date.now(), pollSecs: loadConfig(LOOPS_DIR).triggerPollIntervalSecs, home: process.env.HOME };
		try {
			const session = sessionAsked ? idFrom(sessionAsked) : undefined;
			const cwd = cwdAsked || (session ? (leaseOf(session)?.cwd ?? conversationThere(session)?.cwd) : undefined) || undefined;
			const asked = cwdAsked !== null || sessionAsked !== null;
			const cards = proposals().flatMap((p) => {
				const card = proposalCard(p, ctx);
				if (!card) return [];
				if (!asked) return [card];
				const at = p.kind === "schedule" ? p.job.cwd : p.rule.cwd;
				return [{ ...card, here: !!cwd && typeof at === "string" && at !== "" && sameProject(at, cwd) }];
			});
			return { status: 200, body: { proposals: cards } };
		} catch (err: any) {
			opts.log(`pi-loops web: watch: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not read the watches" } };
		}
	}

	async function answerWatch(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const refused = exactly(b, ["kind", "id", "answer"]);
		if (refused) return refused;
		const { kind, id, answer } = b as { kind: string; id: string; answer: string };
		if (kind !== "schedule" && kind !== "rule") return { status: 400, body: { error: "kind is schedule or rule" } };
		if (!(kind === "schedule" ? PAGE_ID.test(id) : isId("dyn", id))) return { status: 400, body: { error: "bad id" } };
		try {
			const p = proposals().find((x) => (x.kind === "schedule" ? x.job.id : x.rule.id) === id && x.kind === kind);
			const offered = p ? watchOptions(planOf(p)).includes(answer) : answer === WATCH_CANCEL || watchChoice(answer).verdict === "set";
			if (!offered) return { status: 400, body: { error: "not one of the watch's options" } };
			const done = await answerProposal({ jobs: jobStore, rules: audit, requests }, { kind, id }, watchChoice(answer), {
				now: Date.now,
				by: { pid: process.pid, instance: "page", procStart: procStart(process.pid), version: VERSION },
				actor: "page",
				auditJob: (op, before, after) => {
					audit.appendAudit({ cwd: before.cwd, type: "cron_control_plane", traceId: newTraceId(), state: op, sourceLabel: "page", eventLabel: before.id, summary: `${before.name ?? before.id}: ${op === "enable" ? "set up" : "cancelled"}`, details: { before_enabled: before.enabled, after_enabled: after?.enabled, removed: !after } });
				},
			});
			return { status: 200, body: done.outcome === "already" ? { outcome: done.outcome, was: done.was, line: done.line } : { outcome: done.outcome, line: done.line } };
		} catch (err: any) {
			opts.log(`pi-loops web: watch answer ${id}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not answer the watch" } };
		}
	}

	function runTranscript(id: unknown): { status: number; body: Record<string, unknown> } {
		if (typeof id !== "string" || !isId("inb", id)) return { status: 400, body: { error: "bad id" } };
		const entry = inbox.list().find((e) => e.id === id);
		if (!entry) return { status: 404, body: { error: "no such finding" } };
		if (entry.source.startsWith("trigger:")) return { status: 404, body: { error: "a rule check keeps no run transcript" } };
		const gone = { status: 404, body: { error: "the run's transcript is gone (pruned, or its loop was removed)" } };
		const named = findingTranscript(entry, jobStore.allRuns());
		if (!named) return gone;
		const file = readableRun(named);
		if (!file) return gone;
		return { status: 200, body: { id: entry.id, runId: entry.run_id, lines: summarizeSessionFile(file, { maxLines: 200 }) } };
	}

	function readableRun(named: string): string | undefined {
		try {
			const file = fs.realpathSync(named);
			return isInsideDir(path.join(LOOPS_DIR, "sessions"), file) && fs.statSync(file).isFile() ? file : undefined;
		} catch {
			return undefined;
		}
	}

	function plainScript(secret: string | undefined, more = "") {
		if (!secret && !more) return undefined;
		const nonce = randomBytes(16).toString("hex");
		const keep = secret ? `const DEVICE_SECRET = "${secret}";\ntry { localStorage.setItem(${JSON.stringify(DEVICE_STORAGE_KEY)}, DEVICE_SECRET); } catch (e) {}\n` : "";
		return { csp: `script-src 'nonce-${nonce}'; connect-src 'self'`, html: `<script nonce="${nonce}">\n${keep}${more}</script>` };
	}

	function plainPage(res: http.ServerResponse, status: number, body: string, opts: { refresh?: boolean; secret?: string; script?: string } = {}) {
		const script = plainScript(opts.secret, opts.script);
		res.writeHead(status, {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${script ? `${script.csp}; ` : ""}form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
			"x-pi-loops-web": "1",
		});
		res.end(
			`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${opts.refresh ? '<meta http-equiv="refresh" content="5">' : ""}<title>pi-loops</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;background:#8881;padding:.5rem}</style></head><body>${body}${script?.html ?? ""}</body></html>`,
		);
	}

	function tokenShell(res: http.ServerResponse, then: string): void {
		plainPage(res, 200, '<p id="said">Opening…</p>', {
			script: `(async () => {
  const said = (text) => { document.getElementById("said").textContent = text; };
  let secret = "";
  try { secret = localStorage.getItem(${JSON.stringify(DEVICE_STORAGE_KEY)}) || ""; } catch (e) {}
  const t = await fetch("/token", { method: "POST", headers: { "x-pi-web-device-secret": secret } }).then((r) => r.json()).catch(() => ({}));
  if (!t.token) return said("This browser is not signed in any more. Open the address pi-loops prints (pi-loops status --url).");
  const token = t.token;
  const post = (url, body) => fetch(url, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({}));
  ${then}
})();`,
		});
	}
	const backgroundShell = (pathname: "/background" | "/background.json") => `const k = await post("/key", { for: "background" });
  if (k.key) location.replace(${JSON.stringify(`${pathname}?key=`)} + encodeURIComponent(k.key)); else said(k.error || "The Background view is not available.");`;
	const START_SHELL = `const r = await post("/conversations/new", {});
  if (r.url) location.replace(r.url); else said(r.error || "Could not start a conversation.");`;

	const stopScript = (sessionId: string) => {
		const base = `/c/${encodeURIComponent(sessionId)}/`;
		return `document.getElementById("stop").onclick = async () => {
  let secret = "";
  try { secret = localStorage.getItem(${JSON.stringify(DEVICE_STORAGE_KEY)}) || ""; } catch (e) {}
  const t = await fetch(${JSON.stringify(`${base}token`)}, { method: "POST", headers: { "x-pi-web-device-secret": secret } }).then((r) => r.json()).catch(() => ({}));
  if (t.token) await fetch(${JSON.stringify(`${base}stop-turn`)}, { method: "POST", headers: { "x-pi-web-token": t.token } }).catch(() => {});
  location.reload();
};
`;
	};

	function rootPage(): { sessionId: string } | { newIn: string } | undefined {
		const last = opts.lastPage?.();
		const lease = last === undefined ? undefined : opts.sessions.known(last);
		if (last !== undefined && (pool.get(last) || (lease?.sessionFile && (fs.existsSync(lease.sessionFile) || (lease.holder && holderAlive(lease.holder)))))) return { sessionId: last };
		const open = pool.views().sort((a, b) => b.lastClientAt - a.lastClientAt)[0]?.sessionId;
		if (open !== undefined) return { sessionId: open };
		const cwd = lease?.cwd;
		let isDirectory = false;
		try {
			isDirectory = !!cwd && fs.statSync(cwd).isDirectory();
		} catch {
			/* the project directory is gone: nothing to start a conversation in */
		}
		return cwd && isDirectory ? { newIn: cwd } : undefined;
	}

	function background(res: http.ServerResponse, read: () => HostStatus, as: "html" | "json", secret?: string) {
		let status: HostStatus;
		try {
			status = read();
		} catch (err: any) {
			opts.log(`pi-loops web: background view: ${errorText(err)}`);
			return void res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("status unavailable\n");
		}
		const script = as === "html" ? plainScript(secret, THEME_SCRIPT + CLOCK_SCRIPT + PLACE_SCRIPT) : undefined;
		const headers: Record<string, string> = {
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${script ? `${script.csp}; ` : ""}base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
			"x-pi-loops-web": "1",
		};
		if (as === "json") return void res.writeHead(200, { ...headers, "content-type": "application/json; charset=utf-8" }).end(`${JSON.stringify(status, null, 2)}\n`);
		res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" }).end(script ? renderHostPage(status).replace("<style>", () => `${script.html}<style>`) : renderHostPage(status));
	}

	async function servePage(res: http.ServerResponse, url: URL, facts: RequestFacts, pathId: string | null | undefined) {
		const trusted = !placeRefused(facts, CHECK);
		const verdict = checkRequest(facts, CHECK);
		const tokened = "ok" in verdict;
		const known = trusted && devices.known(facts.device);
		let keyed: string | undefined;
		let paired = false;
		if (trusted || (hostAllowed(facts, CHECK) && topLevelNavigation(facts))) {
			keyed = spendOpenKey(url.searchParams.get("open"));
			if (keyed !== undefined && pathId !== undefined && pathId !== keyed) keyed = undefined;
		}
		if (trusted && keyed === undefined && !tokened && !known) paired = spendPairCode(url.searchParams.get("pair"));
		const first = keyed !== undefined || paired || (tokened && !(known && verdict.via === "header"));
		if (!first && !known) return void res.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-pi-loops-web": "1" }).end(DOOR);
		let secret: string | undefined;
		if (first) {
			const device = devices.enroll(facts.device);
			secret = device.secret;
			res.appendHeader("set-cookie", deviceCookie(device.id));
		}
		const noSuch = () => plainPage(res, 404, '<p>No such conversation.</p><p><a href="/">Back</a></p>', { secret });
		if (pathId === null) return void noSuch();

		const mayAct = first || tokened;
		let sessionId = pathId ?? keyed;
		if (sessionId === undefined) {
			const root = rootPage();
			if (root && "newIn" in root) {
				if (!mayAct) return void tokenShell(res, START_SHELL);
				const fresh = await startConversation(pool, root.newIn, argsFor(undefined, root.newIn)).catch((err: any) => ({ error: errorText(err) }));
				if ("error" in fresh) return void plainPage(res, 503, `<p>${escapeHtml(fresh.error)}.</p><p><a href="/">Back</a></p>`, { secret });
				sessionId = fresh.sessionId;
			} else sessionId = root?.sessionId;
		}
		if (sessionId === undefined) {
			if (opts.background && !mayAct) return void tokenShell(res, backgroundShell("/background"));
			if (opts.background) return void background(res, opts.background, "html", secret);
			return void plainPage(res, 404, "<p>No conversation is open in the page yet.</p>", { secret });
		}
		if (url.searchParams.get("again") === "1") pool.clearCrashes(sessionId);
		const opened = await conversation(sessionId);
		if ("status" in opened) {
			const d = opened.decision;
			if (d?.kind === "wait-background") {
				if (d.label === DELIVERY_LABEL) return void plainPage(res, 200, `<p>${escapeHtml(waitingLine(d.label))}</p>`, { refresh: true, secret });
				return void plainPage(res, 200, `<p>${escapeHtml(waitingLine(d.label))}</p><p><button id="stop">Stop it</button></p>`, { refresh: true, secret, script: stopScript(sessionId) });
			}
			if (d?.kind === "wait-terminal") return void plainPage(res, 200, `<p>${escapeHtml(unsavedLine)}.</p>`, { refresh: true, secret });
			if (d?.kind === "crash-looping") {
				const words = pool.lastWords(sessionId);
				return void plainPage(res, 503, `<p>${escapeHtml(crashLine)}.</p>${words ? `<pre>${escapeHtml(words)}</pre>` : ""}<p><a href="/c/${encodeURIComponent(sessionId)}/?again=1">Start again</a></p>`, { secret });
			}
			if (opened.status === 404) return void noSuch();
			return void plainPage(res, opened.status, `<p>${escapeHtml(opened.body.error)}.</p><p><a href="/">Back</a></p>`, { secret });
		}
		pool.touch(sessionId);
		opts.rememberPage?.(sessionId);
		res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"referrer-policy": "no-referrer",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"content-security-policy":
				"default-src 'none'; connect-src 'self'; img-src 'self' data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
			"x-pi-loops-web": "1",
		});
		const id = sessionId;
		const filled: Record<string, string> = { TOKEN: first ? TOKEN : "", DEVICE_SECRET: secret ?? "", DEVICE_KEY: DEVICE_STORAGE_KEY, VERSION, SESSION: id };
		res.end((process.env.PI_LOOPS_PAGE_DEV === "1" ? readPage() : PAGE).replace(/__(TOKEN|DEVICE_SECRET|DEVICE_KEY|VERSION|SESSION)__/g, (_, name: string) => filled[name]));
	}

	const server = http.createServer(
		guard(opts.log, "http", async (req: http.IncomingMessage, res: http.ServerResponse) => {
			let url;
			try {
				url = new URL(req.url as string, "http://127.0.0.1");
			} catch {
				res.writeHead(400).end();
				return;
			}
			try {
				const facts = requestFacts(req, url);
				if (facts.legacyCookie) res.appendHeader("set-cookie", LEGACY_TOKEN_CLEAR);
				const prefixed = /^\/c\/([^/]*)(\/.*)?$/.exec(url.pathname);
				const pathId = prefixed ? (idFrom(prefixed[1]) ?? null) : undefined;
				const route = prefixed ? (prefixed[2] ?? "/") : url.pathname;
				if (req.method === "GET" && route === "/") return void (await servePage(res, url, facts, pathId));
				if ((url.pathname === "/manifest.webmanifest" || url.pathname === "/icon.svg") && placeRefused(facts, CHECK)) {
					return void res.writeHead(403).end();
				}
				if (url.pathname === "/manifest.webmanifest") {
					res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8" });
					return void res.end(
						JSON.stringify({
							name: "pi-loops",
							short_name: "pi-loops",
							start_url: "/",
							scope: "/",
							display: "standalone",
							background_color: "#000000",
							theme_color: "#000000",
							icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
						}),
					);
				}
				if (url.pathname === "/icon.svg") {
					res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "max-age=86400" });
					return void res.end(ICON);
				}
				if (route === "/token" && req.method === "POST") {
					const refused = placeRefused(facts, CHECK);
					if (refused) return void json(res, { error: refused.why }, refused.status);
					if (pathId === null) return void json(res, NO_SUCH, 404);
					const secret = req.headers["x-pi-web-device-secret"];
					const traded = devices.trade(facts.device, typeof secret === "string" ? secret : undefined);
					if ("ok" in traded) return void json(res, { token: TOKEN });
					res.appendHeader("set-cookie", `${DEVICE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
					return void json(res, { error: traded.why }, traded.status);
				}
				const keyed: KeyKind | undefined =
					req.method !== "GET" ? undefined : prefixed && route === "/events" ? "events" : prefixed && route === "/file" ? "file" : !prefixed && url.pathname.startsWith("/preview/") ? "preview" : undefined;
				if (keyed) {
					const refused = placeRefused(facts, CHECK);
					if (refused) return void json(res, { error: refused.why }, refused.status);
					const key = url.searchParams.get("key");
					if (!key) return void json(res, { error: "no key" }, 401);
					const ask = keyed === "preview" ? { kind: keyed, path: url.pathname.slice("/preview/".length) } : { kind: keyed, sessionId: pathId ?? undefined, path: keyed === "file" ? (url.searchParams.get("path") ?? "") : undefined };
					if (!urlKeys.spend(key, ask)) return void json(res, { error: "bad key" }, 403);
				}
				const view = !prefixed && req.method === "GET" && (url.pathname === "/background" || url.pathname === "/background.json");
				const viewKeyed = view && !placeRefused(facts, CHECK) && urlKeys.spend(url.searchParams.get("key"), { kind: "background" });
				const verdict = keyed || viewKeyed ? undefined : checkRequest(facts, CHECK);
				if (verdict && !("ok" in verdict)) {
					if (view && (url.pathname === "/background" || facts.secFetchDest === "document") && !placeRefused(facts, CHECK) && devices.known(facts.device)) return void tokenShell(res, backgroundShell(url.pathname as "/background" | "/background.json"));
					return void json(res, { error: verdict.why }, verdict.status);
				}
				if (req.method === "POST" && route !== "/stop-turn" && !/^application\/json\s*(;|$)/i.test(String(req.headers["content-type"] ?? "")))
					return void json(res, { error: "a post must be application/json" }, 415);

				if (!prefixed && url.pathname === "/key" && req.method === "POST") {
					const b = await body(req);
					if (b?.for !== "background") return void json(res, { error: "a key here is for the Background view" }, 400);
					return void json(res, { key: urlKeys.mint("", "background") });
				}
				if (route === "/preview" && req.method === "POST") {
					const { html } = await body(req);
					const text = String(html ?? "");
					if (text.length > PREVIEW_MAX_BYTES) return void json(res, { success: false, error: "too big to preview" }, 413);
					const id = randomBytes(9).toString("hex");
					previews.set(id, { html: text, at: Date.now() });
					for (const [key, v] of previews) if (Date.now() - v.at > PREVIEW_TTL_MS) previews.delete(key);
					while (previews.size > PREVIEW_KEEP) previews.delete(previews.keys().next().value as string);
					return void json(res, { success: true, id });
				}
				if (url.pathname.startsWith("/preview/") && req.method === "GET") {
					const found = previews.get(url.pathname.slice("/preview/".length));
					if (!found) return void res.writeHead(404).end("that preview has expired");
					res.writeHead(200, {
						"content-type": "text/html; charset=utf-8",
						"x-content-type-options": "nosniff",
						"cache-control": "no-store",
						"content-security-policy": "sandbox allow-scripts",
						"referrer-policy": "no-referrer",
					});
					return void res.end(found.html);
				}
				if (route === "/pair" && req.method === "POST") {
					if ((await body(req)).cancel) {
						// The dialog was closed. A code left armed and forgotten is the thing to avoid.
						clearPairCode();
						return void json(res, { success: true });
					}
					const port = (server.address() as AddressInfo | null)?.port ?? PORT;
					const addresses = LOOPBACK ? [] : lanAddresses(port);
					return void json(res, { success: true, code: newPairCode(), expiresIn: Math.round(PAIR_TTL_MS / 1000), addresses });
				}
				if (route === "/stop-turn" && req.method === "POST") {
					if (!pathId) return void json(res, NO_SUCH, 404);
					const held = opts.heldTurn?.(pathId);
					const holder = held ? undefined : opts.sessions.known(pathId)?.holder;
					const runId = held?.runId ?? (holder?.kind === "host" && holder.busy && holder.busy.jobId !== DELIVERY_JOB_ID ? holder.busy.runId : undefined);
					if (runId) opts.stopRun(runId);
					return void res.writeHead(204, { "cache-control": "no-store" }).end();
				}
				if (view) {
					if (!opts.background) return void json(res, { error: "not found" }, 404);
					return void background(res, opts.background, url.pathname === "/background" ? "html" : "json");
				}
				if (!prefixed && url.pathname === "/conversations" && req.method === "GET") {
					const listed = await conversationList(url.searchParams.get("cwd"), url.searchParams.get("session"));
					return void json(res, listed.body, listed.status);
				}
				if (!prefixed && url.pathname === "/conversations/new" && req.method === "POST") {
					const b = await inboxBody(req);
					if (!("ok" in b)) return void json(res, { error: b.error }, b.status);
					const done = await newConversation(b.ok);
					return void json(res, done.body, done.status);
				}
				if (!prefixed && url.pathname === "/inbox" && req.method === "GET") {
					const listed = inboxListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
					return void json(res, listed.body, listed.status);
				}
				if (!prefixed && url.pathname === "/activity" && req.method === "GET") {
					const listed = activityListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
					return void json(res, listed.body, listed.status);
				}
				if (!prefixed && url.pathname === "/watch" && req.method === "GET") {
					const listed = watchListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
					return void json(res, listed.body, listed.status);
				}
				if (!prefixed && url.pathname === "/watch/answer" && req.method === "POST") {
					const b = await inboxBody(req);
					if (!("ok" in b)) return void json(res, { error: b.error }, b.status);
					const done = await answerWatch(b.ok);
					return void json(res, done.body, done.status);
				}
				if (!prefixed && url.pathname === "/inbox/run" && req.method === "GET") {
					const read = runTranscript(url.searchParams.get("id"));
					return void json(res, read.body, read.status);
				}
				if (!prefixed && (url.pathname === "/loops/stop" || url.pathname === "/loops/tune" || url.pathname === "/loops/wake" || url.pathname === "/loops/state") && req.method === "POST") {
					const b = await inboxBody(req, LOOPS_BODY_MAX);
					if (!("ok" in b)) return void json(res, { error: b.error }, b.status);
					const done = url.pathname === "/loops/stop" ? stopLoopRun(b.ok) : url.pathname === "/loops/wake" ? clearLoopWake(b.ok) : url.pathname === "/loops/state" ? await setLoopState(b.ok) : await tuneLoop(b.ok);
					return void json(res, done.body, done.status);
				}
				if (!prefixed && url.pathname === "/resume" && req.method === "POST") {
					const done = resumeUpgrade(LOOPS_DIR);
					return void json(res, done.resumed ? { ok: true, held: done.held } : { error: olderRunningLine(done.olderPids) }, done.resumed ? 200 : 409);
				}
				if (!prefixed && url.pathname === "/inbox/seen" && req.method === "POST") {
					const b = await inboxBody(req, SEEN_BODY_MAX);
					if (!("ok" in b)) return void json(res, { error: b.error }, b.status);
					const done = markSeenFromPage(b.ok);
					return void json(res, done.body, done.status);
				}
				if (!prefixed && url.pathname === "/inbox/clear" && req.method === "POST") {
					const b = await inboxBody(req, SEEN_BODY_MAX);
					if (!("ok" in b)) return void json(res, { error: b.error }, b.status);
					const done = await clearInboxFromPage(b.ok);
					return void json(res, done.body, done.status);
				}
				if (!prefixed && (url.pathname === "/inbox/claim" || url.pathname === "/inbox/dismiss" || url.pathname === "/inbox/cancel") && req.method === "POST") {
					const b = await inboxBody(req);
					if (!("ok" in b)) return void json(res, { error: b.error }, b.status);
					const done = url.pathname === "/inbox/claim" ? await claimFinding(b.ok) : url.pathname === "/inbox/dismiss" ? await dismissFinding(b.ok) : await cancelAnswer(b.ok);
					return void json(res, done.body, done.status);
				}
				if (pathId == null) return void json(res, prefixed ? NO_SUCH : { error: "not found" }, 404);
				if (route === "/key" && req.method === "POST") {
					const b = await body(req);
					const kind = b?.for;
					if (!KEY_KINDS.includes(kind)) return void json(res, { error: "a key is for events, a file or a preview" }, 400);
					if (kind !== "events" && (typeof b.path !== "string" || !b.path)) return void json(res, { error: `a ${kind} key needs its path` }, 400);
					return void json(res, { key: urlKeys.mint(pathId, kind, kind === "events" ? undefined : b.path) });
				}
				const opened = await conversation(pathId);
				if ("status" in opened) return void json(res, opened.body, opened.status);
				const child = opened.child;
				const touch = () => {
					const key = pool.keyOf(child);
					if (key !== undefined) pool.touch(key);
				};
				touch();
				if (route === "/events" && req.method === "GET") {
					if (child.clients.size >= PAGE_STREAMS_PER_CHILD || clients() >= PAGE_STREAMS_TOTAL) return void json(res, { error: "too many event streams open" }, 429);
					res.on("error", guard(opts.log, "stream error", () => child.clients.delete(res)));
					res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
					res.write(": connected\n\n");
					for (const e of child.backlog) {
						const ask = isDialog(e) ? child.live.pendingAsks.get(e.id) : undefined;
						if (isDialog(e) && !ask) continue;
						const out = ask?.expiresAt === undefined ? e : { ...e, timeout: Math.max(1, ask.expiresAt - Date.now()) };
						res.write(`data: ${JSON.stringify(out)}\n\n`);
					}
					child.clients.add(res);
					const keepAlive = setInterval(
						guard(opts.log, "keep-alive", () => res.write(": ping\n\n")),
						25_000,
					);
					req.on(
						"close",
						guard(opts.log, "stream closed", () => {
							clearInterval(keepAlive);
							child.clients.delete(res);
							touch();
						}),
					);
					return;
				}
				if (route === "/state" && req.method === "GET") return void json(res, await snapshot(child));
				if (route === "/history" && req.method === "GET") {
					const holder = child.sessionId ? holderNow(child.sessionId, child) : undefined;
					if (holder?.kind === "terminal" && !holder.mine && child.sessionFile) {
						const seq = child.eventSeq;
						const read = readHeldConversation(child.sessionFile);
						if (read) {
							viewerMarks.set(child, read.mark);
							return void json(res, { messages: read.messages, seq, epoch: child.epoch });
						}
					}
					const r = await child.rpc({ type: "get_messages" }, 20_000);
					const seq = child.eventSeq;
					const messages = r?.success ? (r.data?.messages ?? []) : [];
					const e = child.entriesReadable() ? await child.rpc({ type: "get_entries" }, 20_000) : undefined;
					const entries = e?.success ? e.data?.entries : undefined;
					return void json(res, { messages: Array.isArray(entries) && Array.isArray(messages) ? historyWithCards(entries, e.data?.leafId, messages) : messages, seq, epoch: child.epoch });
				}
				if (route === "/prompt" && req.method === "POST") {
					const { text, images, mode } = await body(req);
					if (!text && !(images ?? []).length) return void json(res, { success: false, error: "empty prompt" }, 400);
					const guard = commandRefusal(text ?? "", child);
					if (guard) return void json(res, guard, 400);
					const message = expandMentions(text ?? "", child.sessionCwd);
					if (message.trimStart().startsWith("/") || mode === "steer") {
						const patience = mode === "steer" ? undefined : 15 * 60_000;
						const answer = await child.rpc({ type: "prompt", message, streamingBehavior: mode === "steer" ? "steer" : "followUp", ...(images?.length ? { images } : {}) }, patience);
						if (mode !== "steer") child.refreshCommands().catch((err) => opts.log(`pi-loops web: commands: ${errorText(err)}`));
						return void json(res, answer);
					}
					if (child.catalog.piLoopsLoaded === undefined || Date.now() - child.catalog.commandsAt > COMMANDS_TTL_MS) await child.refreshCommands();
					if (!child.catalog.piLoopsLoaded) return void json(res, await child.rpc({ type: "prompt", message, streamingBehavior: "followUp", ...(images?.length ? { images } : {}) }));
					if (!child.sessionId) await snapshot(child);
					if (!child.sessionId) return void json(res, { success: false, error: "pi is not running" }, 503);
					const attached = Array.isArray(images) && images.length ? images : undefined;
					if (attached && !attached.every((i) => i && typeof i === "object" && i.type === "image" && typeof i.data === "string" && typeof i.mimeType === "string")) return void json(res, { success: false, error: "bad image" }, 400);
					const row = personRow(randomUUID(), message, attached, { sessionId: child.sessionId, cwd: child.sessionCwd, createdBy: signed(child) });
					requests.append(row, attached);
					const holder = holderNow(child.sessionId, child);
					ring(child, row.id, requestFingerprint(row)).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
					const where = holder && !holder.mine && holder.delivers ? { elsewhere: { pid: holder.pid } } : holder?.mine && holder.aside ? { aside: { pid: holder.pid } } : {};
					return void json(res, { success: true, queued: row.id, ...where });
				}
				if (route === "/model" && req.method === "POST") {
					const { model } = await body(req);
					const cut = String(model ?? "").indexOf("/");
					if (cut < 1) return void json(res, { success: false, error: "model must be provider/id" }, 400);
					const answer = await child.rpc({ type: "set_model", provider: model.slice(0, cut), modelId: model.slice(cut + 1) }, 20_000);
					if (answer?.success) {
						await child.refreshCatalog();
						rememberPref("model", String(model));
					}
					return void json(res, answer);
				}
				if (route === "/thinking" && req.method === "POST") {
					const { level } = await body(req);
					const answer = await child.rpc({ type: "set_thinking_level", level });
					if (answer?.success) rememberPref("thinking", String(level));
					return void json(res, answer);
				}
				if (route === "/complete" && req.method === "POST") {
					const { text } = await body(req);
					return void json(res, { items: complete(text, child.sessionCwd, child) });
				}
				if (route === "/file" && req.method === "GET") {
					const wanted = url.searchParams.get("path") ?? "";
					const file = path.resolve(child.sessionCwd, wanted.startsWith("~/") ? path.join(os.homedir(), wanted.slice(2)) : wanted);
					const root = previewRoot(file, child);
					if (!root) return void res.writeHead(403).end("outside the session directory and your home directory");
					const real = realpathish(file);
					const rel = path.relative(realpathish(root), real);
					if (rel.split(path.sep).some((seg) => seg.startsWith(".")) || isInsideDir(LOOPS_DIR, file)) {
						return void res.writeHead(403).end("not a file this previews");
					}
					const type = PREVIEW_TYPES[path.extname(real).toLowerCase()];
					if (!type) return void res.writeHead(415).end("not a kind of file this previews");
					const inSessionDir = isInsideDir(child.sessionCwd, file);
					if (!inSessionDir && !VISUAL_TYPES.has(path.extname(real).toLowerCase())) {
						return void res.writeHead(415).end("outside the session directory, only pictures, PDFs and pages are shown");
					}
					let fd;
					try {
						fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
					} catch {
						return void res.writeHead(404).end("no such file");
					}
					const stat = fs.fstatSync(fd);
					if (!stat.isFile()) {
						fs.closeSync(fd);
						return void res.writeHead(404).end("not a file");
					}
					if (stat.size > PREVIEW_MAX_BYTES) {
						fs.closeSync(fd);
						return void res.writeHead(413).end("too big to preview");
					}
					res.writeHead(200, {
						"content-type": type,
						"content-length": stat.size,
						"x-content-type-options": "nosniff",
						"cache-control": "no-store",
						"content-security-policy": [
							inSessionDir ? "sandbox allow-scripts" : "sandbox",
							"default-src 'none'",
							"img-src data: blob:",
							"style-src 'unsafe-inline'",
							inSessionDir ? "script-src 'unsafe-inline'" : "script-src 'none'",
							"font-src data:",
						].join("; "),
						"referrer-policy": "no-referrer",
						"content-disposition": "inline",
					});
					return void fs
						.createReadStream(file, { fd })
						.on("error", (err) => {
							opts.log(`pi-loops web: reading ${file}: ${err.message}`);
							res.destroy();
						})
						.pipe(res);
				}
				if (route === "/abort" && req.method === "POST") {
					return void json(res, await child.rpc({ type: "abort" }));
				}
				if (route === "/compact" && req.method === "POST") {
					const { instructions } = await body(req);
					const custom = String(instructions ?? "").trim();
					return void json(res, await child.rpc({ type: "compact", ...(custom ? { customInstructions: custom.slice(0, 2000) } : {}) }, 300_000));
				}
				if (route === "/sessions" && req.method === "GET") {
					await snapshot(child);
					return void json(res, { sessions: child.listSessionsHere(), dir: child.sessionsDir() });
				}
				if (route === "/session/new" && req.method === "POST") {
					await snapshot(child);
					const answer = await child.swapSession(child.newSessionPath());
					await snapshot(child);
					return void json(res, { ...answer, sessionId: child.sessionId });
				}
				if (route === "/session/switch" && req.method === "POST") {
					const { file } = await body(req);
					await snapshot(child);
					const wanted = typeof file === "string" ? path.resolve(file) : "";
					const match = child.listSessionsHere().find((s) => path.resolve(s.file) === wanted);
					if (!match) return void json(res, { success: false, error: "no session of this project has that path" }, 400);
					const other = typeof match.id === "string" ? pool.get(match.id) : undefined;
					if (other && other !== child) return void json(res, { success: false, error: "that conversation is already open in the page", url: `/c/${encodeURIComponent(match.id)}/` }, 409);
					const answer = await child.swapSession(path.resolve(match.file), { restoreModel: true });
					await snapshot(child);
					return void json(res, { ...answer, sessionId: child.sessionId });
				}
				if (route === "/queue/clear" && req.method === "POST") {
					const sid = child.sessionId;
					if (sid && child.catalog.piLoopsLoaded !== false) {
						for (const row of requests.list(sid)) if (row.kind === "input") requests.append(cancelRow(sid, { id: row.id }, "person", signed(child)));
						ring(child).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
					}
					return void json(res, await child.rpc({ type: "clear_queue" }));
				}
				if (route === "/queue/send-here" && req.method === "POST") {
					const { id } = await body(req);
					if (child.catalog.piLoopsLoaded === false) return void json(res, { success: false, error: NO_PI_LOOPS }, 400);
					if (!PAGE_ID.test(id ?? "") || !child.sessionId) return void json(res, { success: false, error: "bad id" }, 400);
					const row = requests.list(child.sessionId).find((r) => r.id === id && r.kind === "input" && r.source === "person" && mine(r, child));
					if (!row) return void json(res, { success: false, error: "not queued" }, 404);
					const holder = holderNow(child.sessionId, child);
					if (holder?.mine && holder.aside) return void json(res, { success: false, error: "this page's pi shows an older copy of this conversation and reads it again once it is idle; send it then" }, 409);
					const images = imagesOf(row);
					const taken = requests.removeIf(child.sessionId, row.id, (r) => r.handed_at === undefined && mine(r, child));
					if (taken.outcome !== "removed") return void json(res, { success: false, error: taken.outcome === "kept" ? "already handed to pi" : "not queued" }, taken.outcome === "kept" ? 409 : 404);
					audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "cancelled", sourceLabel: row.source, eventLabel: child.sessionId, details: { session_id: child.sessionId, kind: row.kind, sent: "over rpc, from the page" } });
					return void json(res, await child.rpc({ type: "prompt", message: row.payload?.text ?? "", streamingBehavior: "followUp", ...(images.length ? { images } : {}) }));
				}
				if (route === "/queue/cancel" && req.method === "POST") {
					const { id } = await body(req);
					if (child.catalog.piLoopsLoaded === false) return void json(res, { success: false, error: NO_PI_LOOPS }, 400);
					if (!PAGE_ID.test(id ?? "") || !child.sessionId) return void json(res, { success: false, error: "bad id" }, 400);
					if (!requests.list(child.sessionId).some((row) => row.id === id && row.kind === "input")) return void json(res, { success: false, error: "not queued" }, 404);
					requests.append(cancelRow(child.sessionId, { id }, "person", signed(child)));
					ring(child).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
					return void json(res, { success: true });
				}
				if (route === "/queue/send" && req.method === "POST") {
					const { id } = await body(req);
					if (child.catalog.piLoopsLoaded === false) return void json(res, { success: false, error: NO_PI_LOOPS }, 400);
					if (!PAGE_ID.test(id ?? "") || !child.sessionId) return void json(res, { success: false, error: "bad id" }, 400);
					const sid = child.sessionId;
					const person = (row: any) => row.kind === "input" && row.source === "person" && row.id === id;
					if (requests.list(sid).some(person)) requests.update(sid, id, { created_by: signed(child) });
					const row = requests.list(sid).find(person);
					if (!row) return void json(res, { success: false, error: "not queued" }, 404);
					ring(child, row.id, requestFingerprint(row)).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
					return void json(res, { success: true, sent: row.id });
				}
				if (route === "/trigger/immediate" && req.method === "POST") {
					const { id } = await body(req);
					if (!PAGE_ID.test(id ?? "")) return void json(res, { success: false, error: "bad id" }, 400);
					const command = id.startsWith("dyn-") ? `/triggers run ${id}` : `/cron run ${id}`;
					return void json(res, await child.rpc({ type: "prompt", message: command }));
				}
				if (route === "/stats" && req.method === "GET") {
					const r = await child.rpc({ type: "get_session_stats" }, 20_000);
					return void json(res, r?.success ? r.data : { error: r?.error });
				}
				if (route === "/find" && req.method === "POST") {
					const { q } = await body(req);
					const needle = String(q ?? "").toLowerCase();
					if (needle.length < 2) return void json(res, { hits: [] });
					const r = await child.cachedEntries();
					const hits = [];
					for (const e of r?.success ? (r.data?.entries ?? []) : []) {
						const m = e?.message;
						if (!m) continue;
						const text = typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? c.thinking ?? "").join(" ");
						const at = text.toLowerCase().indexOf(needle);
						if (at === -1) continue;
						hits.push({ role: m.role, when: e.timestamp, excerpt: text.slice(Math.max(0, at - 60), at + 140) });
						if (hits.length >= 50) break;
					}
					return void json(res, { hits });
				}
				if (route === "/undo" && req.method === "POST") {
					const r = await child.cachedEntries();
					if (!r?.success) return void json(res, { success: false, error: r?.error ?? "cannot read the session" }, 500);
					const entries = r.data?.entries ?? [];
					const last = [...entries].reverse().find((e) => e?.type === "message" && e.message?.role === "user");
					if (!last) return void json(res, { success: false, error: "nothing to undo" }, 400);
					const forked = await child.rpc({ type: "fork", entryId: last.id }, 30_000);
					child.entriesCache = { at: 0, value: undefined };
					return void json(res, forked);
				}
				if (route === "/share" && req.method === "POST") {
					const { public: isPublic } = await body(req);
					if (!child.catalog.commandList.some((c) => c.name === "session-share")) return void json(res, { success: false, error: "pi-loops is not loaded in this session" }, 400);
					return void json(res, await child.rpc({ type: "prompt", message: isPublic ? "/session-share --public" : "/session-share" }, 600_000));
				}
				if (route === "/export" && req.method === "POST") {
					return void json(res, await child.rpc({ type: "export_html" }, 60_000));
				}
				if (route === "/ui-response" && req.method === "POST") {
					const { id, value, confirmed, cancelled } = await body(req);
					if (typeof id !== "string" || !id) return void json(res, { error: "id required" }, 400);
					child.live.pendingAsks.delete(id);
					const answer: Record<string, unknown> = { type: "extension_ui_response", id };
					if (cancelled === true) answer.cancelled = true;
					else if (typeof confirmed === "boolean") answer.confirmed = confirmed;
					else if (value !== undefined) answer.value = String(value);
					child.writeToPi(`${JSON.stringify(answer)}\n`);
					return void json(res, { ok: true });
				}
				if (route === "/rpc" && req.method === "POST") {
					const command = await body(req);
					const type = String(command?.type ?? "");
					if (OWN_ROUTES.has(type)) return void json(res, { success: false, error: `${type} has a route of its own` }, 400);
					if (NO_ROUTE_AT_ALL.has(type)) return void json(res, { success: false, error: `${type} would replace the session the attached browsers are watching; switch sessions with /switch_session` }, 400);
					return void json(res, await child.rpc(command));
				}
				json(res, { error: "not found" }, 404);
			} catch (err: any) {
				json(res, { error: errorText(err) }, 500);
			}
		}),
	);

	function lastCheckIn(cwd: string) {
		for (const r of tailRecords(audit.auditFile, 64 * 1024).reverse()) {
			if (r.type === "trigger_result" && r.sourceLabel === "local:dynamic" && r.state !== "running" && typeof r.cwd === "string" && sameProject(r.cwd, cwd)) return { state: String(r.state), at: r.ts ?? r.at };
		}
		return undefined;
	}

	function tailRecords(file: string, bytes = 256 * 1024): any[] {
		let text = "";
		try {
			const fd = fs.openSync(file, "r");
			try {
				const size = fs.fstatSync(fd).size;
				const len = Math.min(size, bytes);
				const buf = Buffer.alloc(len);
				fs.readSync(fd, buf, 0, len, size - len);
				text = buf.toString("utf8");
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			return [];
		}
		return text.split("\n").flatMap((line) => {
			try {
				const r = JSON.parse(line);
				return r && typeof r === "object" && !Array.isArray(r) ? [r] : [];
			} catch {
				return [];
			}
		});
	}

	function pageOwnerView(currentSession: string | undefined, child: PageChild, paused: string | undefined): OwnerView {
		const holder = (id: string) => {
			if (parseLane(id)?.kind !== "conversation") return undefined;
			const lease = leaseOf(id);
			return lease?.holder && holderAlive(lease.holder) ? lease.holder : undefined;
		};
		const own = currentSession ? holder(currentSession) : undefined;
		return {
			sessionId: currentSession,
			holdsOwn: !own || own.pid === child.pid,
			standsAside: own?.pid === child.pid && own.aside === true,
			holderOf: (id) => holder(id)?.pid,
			holderKind: (id) => {
				const h = holder(id);
				return h && holderKind(h);
			},
			hostRuns: (id) => parseLane(id)?.kind === "conversation" && hostMayHold(leases, id, (sessionId) => pool.has(sessionId)),
			...(paused ? { hostPaused: paused } : {}),
		};
	}

	const port = () => (server.address() as AddressInfo | null)?.port ?? PORT;
	const api: PageServer = {
		url: () => pageLocalUrl(HOST_BIND, port()),
		port,
		newPairCode,
		openKeyFor,
		openFileFor,
		clients,
		close: () => {
			server.close();
			for (const key of [...openKeys.keys()]) dropOpenKey(key);
		},
	};
	return new Promise((resolve) => {
		server.on("error", guard(opts.log, "listen", opts.onListenError));
		server.listen(PORT, HOST_BIND, () => resolve(api));
	});
}
