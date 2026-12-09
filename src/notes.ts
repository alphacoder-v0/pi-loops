import * as fs from "node:fs";
import * as path from "node:path";
import type { InboxEntry } from "./inbox.ts";
import { LOOP_STATE_MAX_CHARS, capChars } from "./protocol.ts";
import { cardText } from "./redact.ts";
import { stamp } from "./schedule.ts";

export const OVERFLOW_FILE = "overflow.md";
export const REPORTED_DAYS = 14;
export const REPORTED_PER_KIND = 12;
export const REPORTED_WORDS = `lists your findings that are still new (the newest ${REPORTED_PER_KIND}) and the ones a person claimed or dismissed in the last ${REPORTED_DAYS} days (the newest ${REPORTED_PER_KIND}), with what they did`;

export const REPORTED_TEXT_CHARS = 200;
export const NOTES_FILES_LISTED = 50;

export function notesDirOf(loopsDir: string, jobId: string): string {
	return path.join(loopsDir, "state", jobId);
}

export interface NotesWrite {
	index: string;
	overflow?: string;
	cut?: { from: number; to: number };
}

export function cutLine(from: number, to: number, cap = LOOP_STATE_MAX_CHARS): string {
	return `(cut by pi-loops: you wrote ${from} characters and ${to} are kept here. The whole text is in ${OVERFLOW_FILE}. Move what matters into files and keep these notes under ${cap} characters.)`;
}

export function notesWrite(text: string, cap = LOOP_STATE_MAX_CHARS): NotesWrite {
	const from = Array.from(text).length;
	if (from <= cap) return { index: text };
	const budget = cap - Array.from(cutLine(from, from, cap)).length - 1;
	const kept: string[] = [];
	let used = 0;
	for (const line of text.split("\n")) {
		const cost = Array.from(line).length + (kept.length ? 1 : 0);
		if (used + cost > budget) break;
		kept.push(line);
		used += cost;
	}
	const keptText = kept.join("\n");
	const to = Array.from(keptText).length;
	const last = cutLine(from, to, cap);
	return { index: kept.length ? `${keptText}\n${last}` : last, overflow: text, cut: { from, to } };
}

function decidedAt(f: InboxEntry): string {
	if (f.status === "dismissed" && f.dismissed_at) return f.dismissed_at;
	const answer = f.answer;
	if (answer && "at" in answer && typeof answer.at === "string") return answer.at;
	if (f.status === "claimed" && f.claimed_at) return f.claimed_at;
	return f.created_at;
}

export function reportedFor(findings: readonly InboxEntry[], jobId: string, now: number): string[] {
	const mine = findings.filter((f) => f.job_id === jobId && !f.ask && f.re === undefined);
	const newest = (list: InboxEntry[], at: (f: InboxEntry) => string) =>
		list.map((f) => ({ f, at: at(f) })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, REPORTED_PER_KIND);
	const open = newest(mine.filter((f) => f.status === "new"), (f) => f.created_at);
	const since = now - REPORTED_DAYS * 86_400_000;
	const decided = newest(mine.filter((f) => f.status !== "new" && Date.parse(decidedAt(f)) >= since), decidedAt);
	const cut = (text: string) => capChars(cardText(text), REPORTED_TEXT_CHARS);
	return [...open, ...decided]
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
		.map(({ f, at }) => {
			const why = f.status === "dismissed" && f.dismiss_reason ? ` ("${cut(f.dismiss_reason)}")` : "";
			return `- ${at.slice(5, 10)} ${f.status}${why}: ${cut(f.text)}`;
		});
}

export interface NotesFile {
	name: string;
	bytes: number;
	changedMs: number;
}

export function notesFiles(dir: string): NotesFile[] {
	let entries: fs.Dirent[];
	try {
		entries = walkNoLinks(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw err;
	}
	const files: NotesFile[] = [];
	for (const e of entries) {
		if (!e.isFile()) continue;
		const full = path.join(e.parentPath, e.name);
		try {
			const st = fs.lstatSync(full);
			files.push({ name: path.relative(dir, full), bytes: st.size, changedMs: st.mtimeMs });
		} catch {
			/* a file removed between the listing and the stat is not listed */
		}
	}
	return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function size(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function notesFileLines(files: readonly NotesFile[]): string[] {
	const lines = files.slice(0, NOTES_FILES_LISTED).map((f) => cardText(`- ${f.name} · ${size(f.bytes)} · changed ${stamp(f.changedMs).slice(0, 10)}`));
	const more = files.length - NOTES_FILES_LISTED;
	return more > 0 ? [...lines, `- … and ${more} more`] : lines;
}

export function walkNoLinks(dir: string): fs.Dirent[] {
	const out: fs.Dirent[] = [];
	const visit = (d: string, top: boolean): void => {
		let here: fs.Dirent[];
		try {
			here = fs.readdirSync(d, { withFileTypes: true });
		} catch (err) {
			if (top) throw err;
			return;
		}
		for (const e of here) {
			out.push(e);
			if (e.isDirectory() && !e.isSymbolicLink()) visit(path.join(d, e.name), false);
		}
	};
	visit(dir, true);
	return out;
}
