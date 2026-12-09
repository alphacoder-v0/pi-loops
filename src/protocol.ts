import { hashId } from "./id.ts";
import * as path from "node:path";
import { formatDuration } from "./schedule.ts";

export const LOOP_STATE_MAX_CHARS = 2000;
export const INBOX_TEXT_MAX_CHARS = 500;
export const INBOX_TAGS_PER_RUN = 16;
const MAX_INBOX_TAGS_SCANNED = 1000;
export const FIRST_RUN_MARKER = "(first run)";
export const LOOP_STATE_CLOSE = "[/loop-state]";
export const OUTPUT_PROTOCOL_HEADING = "Output protocol (mandatory):";
export const NOTES_FILES_OPEN = "[notes-files]";
export const NOTES_FILES_CLOSE = "[/notes-files]";
export const REPORTED_OPEN = "[reported]";
export const REPORTED_CLOSE = "[/reported]";
export const ASKED_OPEN = "[asked]";
export const ASKED_CLOSE = "[/asked]";
export const WOKEN_OPEN = "[woken]";
export const WOKEN_CLOSE = "[/woken]";
export const GATE_OPEN = "[gate]";
export const GATE_CLOSE = "[/gate]";
export const WAKE_ME_LINE = "- To be woken before your next scheduled run, or to skip scheduled runs until a time, call wake_me.";
const DATA_BLOCKS: ReadonlyArray<readonly [string, string]> = [
	[NOTES_FILES_OPEN, NOTES_FILES_CLOSE],
	[REPORTED_OPEN, REPORTED_CLOSE],
	[ASKED_OPEN, ASKED_CLOSE],
	["[dismissed]", "[/dismissed]"],
	[WOKEN_OPEN, WOKEN_CLOSE],
	[GATE_OPEN, GATE_CLOSE],
];

export type FindingKind = "checkpoint" | "news";

export interface RunFinding {
	kind: FindingKind;
	text: string;
}

export function capChars(text: string, max: number): string {
	const chars = Array.from(text.trim());
	if (chars.length <= max) return chars.join("");
	return `${chars.slice(0, max).join("")}…`;
}

function dataBlock(open: string, close: string, note: string, lines: readonly string[] | undefined): string[] {
	if (!lines?.length) return [];
	const closes = new RegExp(String.raw`\[\/(\s*)(${DATA_BLOCKS.map(([, c]) => c.slice(2, -1)).join("|")})\]`, "gi");
	return [`${open} (${note})`, ...lines.map((line) => line.replace(closes, (_, _space, tag: string) => `[/ ${tag.toLowerCase()}]`)), close, ""];
}

export interface LoopPromptMeta {
	name?: string;
	runAt?: string;
	timeoutMs?: number;
	notesDir?: string;
	notesFiles?: readonly string[];
	reported?: readonly string[];
	asked?: readonly string[];
	woken?: readonly string[];
	gate?: readonly string[];
}

export function composeLoopPrompt(action: string, previousState: string | undefined, meta?: LoopPromptMeta): string {
	const state = previousState && previousState.trim() ? previousState.trim() : FIRST_RUN_MARKER;
	const dir = meta?.notesDir ? `${meta.notesDir.replace(/[\\/]+$/, "")}${path.sep}` : undefined;
	const files = dataBlock(NOTES_FILES_OPEN, NOTES_FILES_CLOSE, `longer notes you keep as files in ${dir ?? "your notes directory"}; read one when you need it`, meta?.notesFiles);
	const reported = dataBlock(REPORTED_OPEN, REPORTED_CLOSE, "what this loop already told a person, and what they did with it; do not report these again unless what they describe has changed", meta?.reported);
	const asked = dataBlock(ASKED_OPEN, ASKED_CLOSE, "questions of yours that wait for a person; do not ask them again", meta?.asked);
	const woken = dataBlock(WOKEN_OPEN, WOKEN_CLOSE, "why this run started", meta?.woken?.map((note) => `you asked to be woken: ${note}`));
	const gate = dataBlock(GATE_OPEN, GATE_CLOSE, "what this loop's gate reads now, which your last run that ended well did not see", meta?.gate);
	const header = meta?.name ? `You are running the recurring loop "${meta.name}"` : "You are running a recurring loop";
	const when = meta?.runAt ? ` (current run started ${meta.runAt}; write any time in your notes with its offset, as that one has)` : "";
	const limit = meta?.timeoutMs ? ` The run is stopped after ${formatDuration(meta.timeoutMs)} and counted as a failure, so finish inside that time.` : "";
	return [
		`${header}${when}. This is a background run: nobody is watching, and your final reply is parsed by a program.${limit}`,
		"",
		...woken,
		"[loop-state] (your notes from the previous run of this recurring job)",
		state,
		LOOP_STATE_CLOSE,
		"",
		...files,
		...reported,
		...asked,
		...gate,
		action.trim(),
		"",
		OUTPUT_PROTOCOL_HEADING,
		`- End your reply with <loop-state>notes for the next run</loop-state>: it REPLACES the saved notes; keep it under ${LOOP_STATE_MAX_CHARS} characters and make it what your next run needs and cannot look up again (baselines, watermarks, decisions). What you reported is listed for you under [reported]: do not keep ids of reported things here.${dir ? ` Put anything longer in a file under ${dir} and name the file in your notes.` : ""}`,
		`- For news, recommendations and failures, emit <inbox>one concise line</inbox>, at most ${INBOX_TAGS_PER_RUN} per run and ${INBOX_TEXT_MAX_CHARS} characters each. No findings → no inbox tags; do not invent work.`,
		"- Only when the task explicitly requires approval or cannot continue without a specific decision, emit <decision>the question · waits: the next action · if not: what stays pending</decision>. Both tags share the same limit. Do not turn a refused tool call or an approval that pi-loops already filed into a decision.",
		WAKE_ME_LINE,
		"- Keep everything after the last tool call short so the tags are not truncated.",
	].join("\n");
}

export function extractTagBlock(text: string, tag: string): string | undefined {
	const open = `<${tag}>`;
	const close = `</${tag}>`;
	const start = text.lastIndexOf(open);
	if (start < 0) return undefined;
	const rest = text.slice(start + open.length);
	const end = rest.indexOf(close);
	if (end < 0) return undefined;
	return rest.slice(0, end).trim();
}

export function stripProtocolTags(text: string): string {
	let out = text;
	for (const tag of ["loop-state", "inbox", "decision"]) {
		const re = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "g");
		out = out.replace(re, "");
	}
	return out
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l, i, arr) => !(l.trim() === "" && (i === 0 || arr[i - 1].trim() === "")))
		.join("\n")
		.trim();
}

export function jobTextOf(prompt: string): string {
	let rest = prompt.split(LOOP_STATE_CLOSE).pop()?.split(OUTPUT_PROTOCOL_HEADING)[0] ?? prompt;
	for (const [open, close] of DATA_BLOCKS) if (rest.trimStart().startsWith(open)) rest = rest.split(close).slice(1).join(close);
	return rest;
}


export const CHECKER_MARKER = "You are the checker for a recurring loop";

export function composeCheckerPrompt(action: string, makerState: string | undefined, findings: string[], meta?: { name?: string }): string {
	const list = findings.map((f, i) => `${i + 1}. ${f}`).join("\n");
	return [
		`${CHECKER_MARKER}${meta?.name ? ` "${meta.name}"` : ""}. A separate agent (the maker) just ran this loop and reported the findings below. Your job is adversarial: assume each finding may be wrong, stale, duplicated, trivial, or unsupported, and verify it independently with the tools available (read files, run commands, query APIs) before you decide. Do not trust the maker's notes as evidence.`,
		"",
		"[loop-goal]",
		action.trim(),
		"[/loop-goal]",
		"",
		"[maker-notes]",
		makerState?.trim() || FIRST_RUN_MARKER,
		"[/maker-notes]",
		"",
		"[findings]",
		list,
		"[/findings]",
		"",
		OUTPUT_PROTOCOL_HEADING,
		'- For EVERY numbered finding emit exactly one <verdict n="i">keep — reason</verdict> or <verdict n="i">drop — reason</verdict>. keep = a human should still act on it; drop = false, stale, duplicate, not actionable, or not worth attention.',
		'- If a kept finding is imprecise, add <rewrite n="i">one corrected line</rewrite> to replace its text.',
		"- Do not invent new findings. Do not emit <inbox>, <decision> or <loop-state> tags.",
		"- Keep everything after the last tool call short so the tags are not truncated.",
	].join("\n");
}

export interface CheckerVerdict {
	n: number;
	verdict: "keep" | "drop";
	reason: string;
	rewrite?: string;
}

export function parseCheckerOutput(text: string): Map<number, CheckerVerdict> {
	const out = new Map<number, CheckerVerdict>();
	for (const m of text.matchAll(/<verdict\s+n="?(\d+)"?\s*>([\s\S]*?)<\/verdict>/g)) {
		const n = Number(m[1]);
		const body = m[2].trim();
		const word = /^(keep|drop)\b/i.exec(body);
		if (!n || !word) continue;
		const reason = body
			.slice(word[0].length)
			.replace(/^[\s—:\-–]+/, "")
			.replace(/\s+/g, " ")
			.trim();
		out.set(n, { n, verdict: word[1].toLowerCase() as "keep" | "drop", reason });
	}
	for (const m of text.matchAll(/<rewrite\s+n="?(\d+)"?\s*>([\s\S]*?)<\/rewrite>/g)) {
		const v = out.get(Number(m[1]));
		const body = m[2].replace(/\s+/g, " ").trim();
		if (v && v.verdict === "keep" && body) v.rewrite = capChars(body, INBOX_TEXT_MAX_CHARS);
	}
	return out;
}

export interface ParsedRunOutput {
	state?: string;
	findings: RunFinding[];
	droppedFindings: number;
}

export function parseRunOutput(text: string): ParsedRunOutput {
	const stateRaw = extractTagBlock(text, "loop-state");
	const findings: RunFinding[] = [];
	let count = 0;
	const openings = /<(loop-state|inbox|decision)>/g;
	let open: RegExpExecArray | null;
	while ((open = openings.exec(text)) !== null) {
		const tag = open[1];
		const boundary = new RegExp(`</?${tag}>`, "g");
		boundary.lastIndex = openings.lastIndex;
		const next = boundary.exec(text);
		if (!next || next[0] === open[0]) continue;
		const body = text.slice(openings.lastIndex, next.index).trim();
		openings.lastIndex = boundary.lastIndex;
		if (tag === "loop-state" || !body) continue;
		if (++count <= INBOX_TAGS_PER_RUN) {
			findings.push({ kind: tag === "decision" ? "checkpoint" : "news", text: capChars(body.replace(/\s+/g, " "), INBOX_TEXT_MAX_CHARS) });
		}
		if (count >= MAX_INBOX_TAGS_SCANNED) break;
	}
	return {
		state: stateRaw,
		findings,
		droppedFindings: Math.max(0, count - INBOX_TAGS_PER_RUN),
	};
}

export function findingId(seed: string): string {
	return hashId("inb", seed);
}
