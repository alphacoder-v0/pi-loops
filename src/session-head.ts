import * as fs from "node:fs";
import * as path from "node:path";
import type { DynamicTriggerRule } from "./triggers.ts";
import type { LoopJob } from "./store.ts";
import { TURN_TYPE } from "./mark.ts";
import { firstChars } from "./redact.ts";

export interface SessionHead {
	id: string;
	cwd: string;
	startedAt?: string;
	name?: string;
	first?: string;
	messages: number;
	truncated: boolean;
}

const HEAD_BYTES = 64 * 1024;

export function readSessionHead(file: string, bytes: number = HEAD_BYTES): SessionHead | undefined {
	try {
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

export function laneTranscripts(dir: string, sessionId?: string): Map<string, string | undefined> {
	const out = new Map<string, string | undefined>();
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return out;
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

export function headerId(file: string): string | undefined {
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile()) return undefined;
		const fd = fs.openSync(file, NO_FOLLOW_NO_WAIT);
		try {
			const opened = fs.fstatSync(fd);
			if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev) return undefined;
			return headOf(fd, HEAD_BYTES)?.id;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

export function ownTranscript(file: string, sessionId: string): string | undefined {
	return headerId(file) === sessionId ? file : undefined;
}

export function piSessionFileName(startedAt: string, sessionId: string): string {
	return `${startedAt.replace(/[:.]/g, "-")}_${sessionId}.jsonl`;
}

const namedFor = (name: string, sessionId: string): boolean => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);

export function laneTranscript(dir: string, sessionId: string): string | undefined {
	return laneTranscripts(dir, sessionId).get(sessionId);
}

function headOf(fd: number, bytes: number): SessionHead | undefined {
	const buf = Buffer.alloc(bytes);
	const readBytes = fs.readSync(fd, buf, 0, bytes, 0);
	const text = buf.toString("utf8", 0, readBytes);
	const lines = text.split("\n");
	let header: { type?: unknown; id?: unknown; cwd?: unknown; timestamp?: unknown };
	try {
		header = JSON.parse(lines[0] ?? "");
	} catch {
		return undefined;
	}
	if (header?.type !== "session" || typeof header.id !== "string") return undefined;
	const truncated = readBytes >= bytes;
	let name: string | undefined;
	let first: string | undefined;
	let messages = 0;
	for (const line of lines.slice(1, truncated ? -1 : undefined)) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type === "session_info" && typeof entry.name === "string") name = firstChars(entry.name, 200);
		const userMessage = entry?.type === "message" && entry.message?.role === "user";
		const turnMessage = entry?.type === "custom_message" && entry.customType === TURN_TYPE;
		if (entry?.type === "message" || turnMessage) messages++;
		if (first || (!userMessage && !turnMessage)) continue;
		const content = userMessage ? entry.message.content : entry.content;
		const said = typeof content === "string" ? content : (content ?? []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ");
		if (said.trim()) first = firstChars(said.trim().replace(/^\[Trigger [^\]]+\]\s*/, ""), 200);
	}
	return { id: header.id, cwd: typeof header.cwd === "string" ? header.cwd : "", startedAt: typeof header.timestamp === "string" ? header.timestamp : undefined, name, first, messages, truncated };
}

export function previewText(text: string, max = 80): string {
	const flat = text.replace(/\s*\n\s*/g, " ").trim();
	const chars = [...flat];
	return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

export function sessionTitle(file: string): string | undefined {
	const head = readSessionHead(file);
	const title = head?.name ?? head?.first;
	return title ? previewText(title, 40) : undefined;
}

export function shortSessionId(sessionId: string): string {
	return sessionId.slice(0, 13);
}

export function conversationLabel(sessionId: string, title?: string): string {
	return title ? `${shortSessionId(sessionId)} "${title}"` : shortSessionId(sessionId);
}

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
