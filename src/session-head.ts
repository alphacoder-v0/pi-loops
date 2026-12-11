/**
 * What a session listing needs from a session file without reading the whole file: the header,
 * the name someone gave it, the first thing the person or pi-loops said, and how many messages there are.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { DynamicTriggerRule } from "./triggers.ts";
import type { LoopJob } from "./store.ts";
import { TURN_TYPE } from "./mark.ts";
import { firstChars } from "./redact.ts";

export interface SessionHead {
	id: string;
	cwd: string;
	/** The header's timestamp, as written. */
	startedAt?: string;
	/** `/name`, when someone set one. */
	name?: string;
	/** The first user message, as typed, bounded. */
	first?: string;
	messages: number;
	/** The file was longer than the window read; `messages` is a floor. */
	truncated: boolean;
}

const HEAD_BYTES = 64 * 1024;

export function readSessionHead(file: string, bytes: number = HEAD_BYTES): SessionHead | undefined {
	try {
		// Never waits: a FIFO named `*.jsonl` would hold a plain open until something writes to it (opened
		// without waiting, a FIFO's read at an offset then fails). A link is followed, as pi follows it
		// for `--session`; what it leads to is read only when it is a regular file, not a device.
		const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		try {
			if (!fs.fstatSync(fd).isFile()) return undefined;
			return headOf(fd, bytes);
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

const NO_FOLLOW_NO_WAIT = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * The transcripts of one lane's own directory, by the session id each header names. Only an entry
 * that `lstat` gives as a regular file is opened, without following a link and without waiting, and
 * only for its header: a symlink, a FIFO or a directory is never opened. An id that two files name
 * maps to undefined: it proves neither. `dir` is the lane's directory as pi-loops derives it from the
 * lane, never a path from a finding. With `sessionId`, only the entries whose name is pi's name for
 * that session are opened: a conversation's directory holds every conversation of its project.
 */
export function laneTranscripts(dir: string, sessionId?: string): Map<string, string | undefined> {
	const out = new Map<string, string | undefined>();
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return out; // no directory: no transcript
	}
	for (const name of names) {
		if (sessionId !== undefined && !namedFor(name, sessionId)) continue;
		const file = path.join(dir, name);
		const id = headerId(file);
		if (id === undefined) continue;
		out.set(id, out.has(id) ? undefined : file);
	}
	return out;
}

/** The session id the header of `file` names, read only when `lstat` gives a regular file, opened without following a link and without waiting; as far into the file as `readSessionHead` reads, so a conversation the list shows can be found by its id. */
export function headerId(file: string): string | undefined {
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile()) return undefined;
		const fd = fs.openSync(file, NO_FOLLOW_NO_WAIT);
		try {
			// The entry changed between lstat and open: not the file lstat saw.
			const opened = fs.fstatSync(fd);
			if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev) return undefined;
			return headOf(fd, HEAD_BYTES)?.id;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined; // gone or unreadable: no transcript
	}
}

/**
 * `file` when it is the transcript of `sessionId`: a regular file whose header names that id. A
 * conversation's file is the one its lease names, whatever pi called it (`pi --session ./notes.jsonl`
 * names it after nothing), so it is read by that path and proved by its header, and its directory is
 * not listed.
 */
export function ownTranscript(file: string, sessionId: string): string | undefined {
	return headerId(file) === sessionId ? file : undefined;
}

/** The name pi gives a session's file (`SessionManager`): its start as an ISO time with `:` and `.` as `-`, then `_<session id>.jsonl`. */
export function piSessionFileName(startedAt: string, sessionId: string): string {
	return `${startedAt.replace(/[:.]/g, "-")}_${sessionId}.jsonl`;
}

/** pi names a session's file `<timestamp>_<session id>.jsonl` (`piSessionFileName`) in a loop's or a check's directory; `<session id>.jsonl` is the same session's file without the stamp. The header still decides. */
const namedFor = (name: string, sessionId: string): boolean => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);

/** The one transcript in `dir` whose name and header name `sessionId`; undefined when none or more than one does. */
export function laneTranscript(dir: string, sessionId: string): string | undefined {
	return laneTranscripts(dir, sessionId).get(sessionId);
}

/** The session header line, or undefined when it is not one pi wrote. */
function validSessionHeader(line: string): { id: string; cwd?: unknown; timestamp?: unknown } | undefined {
	let header: { type?: unknown; id?: unknown; cwd?: unknown; timestamp?: unknown };
	try {
		header = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (header?.type !== "session" || typeof header.id !== "string") return undefined;
	return header as { id: string; cwd?: unknown; timestamp?: unknown };
}

/** What one entry is for the scan: counted as a message, and the kind whose text can title the conversation. */
function classifyEntry(entry: any): { message: boolean; firstable: "user" | "turn" | undefined } {
	const userMessage = entry?.type === "message" && entry.message?.role === "user";
	const turnMessage = entry?.type === "custom_message" && entry.customType === TURN_TYPE;
	return { message: entry?.type === "message" || turnMessage, firstable: userMessage ? "user" : turnMessage ? "turn" : undefined };
}

/** The text of a user or turn entry: its string content, or its parts joined. */
function saidOf(entry: any, kind: "user" | "turn"): string {
	const content = kind === "user" ? entry.message.content : entry.content;
	return typeof content === "string" ? content : (content ?? []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ");
}

/** The scan of the entry lines: the session's name, the first thing said, and the message count. */
function scanLines(lines: readonly string[]): { name: string | undefined; first: string | undefined; messages: number } {
	let name: string | undefined;
	let first: string | undefined;
	let messages = 0;
	for (const line of lines) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type === "session_info" && typeof entry.name === "string") name = firstChars(entry.name, 200);
		const kind = classifyEntry(entry);
		if (kind.message) messages++;
		if (first || kind.firstable === undefined) continue;
		const said = saidOf(entry, kind.firstable);
		// pi-loops' own prompts start with their row's `[Trigger <id>] `: a conversation a claim began is titled by the claim's words.
		if (said.trim()) first = firstChars(said.trim().replace(/^\[Trigger [^\]]+\]\s*/, ""), 200);
	}
	return { name, first, messages };
}

function headOf(fd: number, bytes: number): SessionHead | undefined {
	const buf = Buffer.alloc(bytes);
	// `bytes` is a byte window, so the decision to cut is the byte count read, not the
	// decoded string's length: a multi-byte character makes those differ.
	const readBytes = fs.readSync(fd, buf, 0, bytes, 0);
	const text = buf.toString("utf8", 0, readBytes);
	const lines = text.split("\n");
	const header = validSessionHeader(lines[0] ?? "");
	if (!header) return undefined;
	const truncated = readBytes >= bytes;
	// The last line of a partial read is half a line; a file that fitted has no such line.
	const scan = scanLines(lines.slice(1, truncated ? -1 : undefined));
	return { id: header.id, cwd: typeof header.cwd === "string" ? header.cwd : "", startedAt: typeof header.timestamp === "string" ? header.timestamp : undefined, name: scan.name, first: scan.first, messages: scan.messages, truncated };
}

/**
 * One line of preview: newlines become spaces, and it is cut at `max` *characters* — not bytes,
 * so a CJK character or an emoji at the edge is kept whole — with an ellipsis when something was cut.
 */
export function previewText(text: string, max = 80): string {
	const flat = text.replace(/\s*\n\s*/g, " ").trim();
	const chars = [...flat];
	return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

/** What tells a conversation apart from another started the same minute: its name, else the first thing said. */
export function sessionTitle(file: string): string | undefined {
	const head = readSessionHead(file);
	const title = head?.name ?? head?.first;
	return title ? previewText(title, 40) : undefined;
}

/**
 * A conversation's short form on every surface: its id's first 13 characters (`01a1c183-7467`).
 * The 12 hex digits hold a uuidv7's whole millisecond stamp, so two collide only when they start in
 * the same millisecond; the first 8 collided about every 65 s. A prefix, so `--session` takes it.
 */
export function shortSessionId(sessionId: string): string {
	return sessionId.slice(0, 13);
}

/** A conversation in a listing: its short form, and its title when one is known. */
export function conversationLabel(sessionId: string, title?: string): string {
	return title ? `${shortSessionId(sessionId)} "${title}"` : shortSessionId(sessionId);
}

/**
 * The automation badge of a session listing: the plain jobs bound to this session (`sessionId`)
 * and the jobs and rules it created. `2 cron, 1 trigger`; `automation off` when everything
 * it has is disabled; nothing when it has nothing.
 */
export function automationBadge(sessionId: string, jobs: LoopJob[], rules: DynamicTriggerRule[]): string | undefined {
	const mine = jobs.filter((j) => j.sessionId === sessionId || j.createdBy?.sessionId === sessionId);
	const rulesMine = rules.filter((r) => r.createdBy?.sessionId === sessionId);
	if (!mine.length && !rulesMine.length) return undefined;
	const parts: string[] = [];
	const cron = mine.filter((j) => j.enabled).length;
	const trig = rulesMine.filter((r) => r.enabled).length;
	if (cron) parts.push(`${cron} cron`);
	if (trig) parts.push(`${trig} trigger`);
	return parts.length ? parts.join(", ") : "automation off";
}
