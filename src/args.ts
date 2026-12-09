import { normalizeScheduleAlias, parseDuration, parseSchedule, type Schedule } from "./schedule.ts";
import { requireThinkingLevel } from "./thinking.ts";

export interface Token {
	value: string;
	quoted: boolean;
	end: number;
}

export function tokenize(input: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < input.length) {
		while (i < input.length && /\s/.test(input[i])) i++;
		if (i >= input.length) break;
		const quote = input[i] === '"' || input[i] === "'" ? input[i] : undefined;
		if (quote) {
			let j = i + 1;
			let value = "";
			while (j < input.length && input[j] !== quote) {
				if (input[j] === "\\" && j + 1 < input.length) j++;
				value += input[j++];
			}
			tokens.push({ value, quoted: true, end: Math.min(j + 1, input.length) });
			i = j + 1;
		} else {
			let j = i;
			while (j < input.length && !/\s/.test(input[j])) j++;
			tokens.push({ value: input.slice(i, j), quoted: false, end: j });
			i = j;
		}
	}
	return tokens;
}

export interface AddArgs {
	schedule: Schedule;
	scheduleText: string;
	prompt: string;
	stateful: boolean;
	name?: string;
	cwd?: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	timeoutMs?: number;
	catchUp?: boolean;
	verify: boolean;
	checkerModel?: string;
	gate?: string;
}

const VALUE_FLAGS = new Set(["--name", "--cwd", "--model", "--thinking", "--tools", "--timeout", "--checker-model", "--gate"]);

export const CRON_ADD_USAGE = 'usage: /cron add [--stateful] [--verify] "<minute hour dom month dow>" <prompt>; more flags: /cron help';

export function parseAddArgs(input: string, now: number = Date.now()): AddArgs {
	const tokens = tokenize(input);
	let idx = 0;
	const out: Partial<AddArgs> & { stateful: boolean; catchUp?: boolean; verify: boolean } = { stateful: false, verify: false };
	while (idx < tokens.length && tokens[idx].value.startsWith("--") && !tokens[idx].quoted) {
		const flag = tokens[idx].value;
		if (flag === "--inject") out.stateful = false;
		else if (flag === "--no-catchup") out.catchUp = false;
		else if (flag === "--catchup") out.catchUp = true;
		else if (flag === "--verify") {
			out.verify = true;
			out.stateful = true;
		}
		else if (flag === "--stateful" || flag === "--loop") out.stateful = true;
		else if (VALUE_FLAGS.has(flag)) {
			const val = tokens[idx + 1]?.value;
			if (val === undefined) throw new Error(`${flag} needs a value`);
			idx++;
			if (flag === "--name") out.name = val;
			else if (flag === "--cwd") out.cwd = val;
			else if (flag === "--model") out.model = val;
			else if (flag === "--thinking") out.thinking = requireThinkingLevel(val);
			else if (flag === "--tools") out.tools = val.split(",").map((s) => s.trim()).filter(Boolean);
			else if (flag === "--timeout") out.timeoutMs = parseDuration(val);
			else if (flag === "--checker-model") out.checkerModel = val;
			else if (flag === "--gate") {
				out.gate = val;
				out.stateful = true;
			}
		} else throw new Error(`unknown flag ${flag}`);
		idx++;
	}
	if (out.gate !== undefined && !out.stateful) throw new Error("--gate is for a loop: drop --inject");
	if (idx >= tokens.length) throw new Error(`missing schedule; ${CRON_ADD_USAGE}`);

	let scheduleTokens: Token[];
	const head = tokens[idx];
	const lower = head.value.toLowerCase();
	const singleAlias = normalizeScheduleAlias(head.value) !== undefined && !["every"].includes(lower);
	if (head.quoted || lower.startsWith("@") || singleAlias) scheduleTokens = [head];
	else if (lower === "every" || lower === "in" || lower === "at") scheduleTokens = tokens.slice(idx, idx + 2);
	else scheduleTokens = tokens.slice(idx, idx + 5);
	if (scheduleTokens.length < (head.quoted || lower.startsWith("@") || singleAlias ? 1 : lower === "every" || lower === "in" || lower === "at" ? 2 : 5)) {
		throw new Error(`incomplete schedule (quote cron expressions: "0 9 * * *"); ${CRON_ADD_USAGE}`);
	}
	const scheduleText = scheduleTokens.map((t) => t.value).join(" ");
	const schedule = parseSchedule(scheduleText, now);
	const promptStart = scheduleTokens[scheduleTokens.length - 1].end;
	const prompt = input.slice(promptStart).trim();
	if (!prompt) throw new Error(`missing prompt after the schedule; ${CRON_ADD_USAGE}`);
	return { ...out, schedule, scheduleText, prompt } as AddArgs;
}

export function splitCommand(input: string): { sub: string; rest: string } {
	const trimmed = input.trim();
	const m = /^(\S+)\s*([\s\S]*)$/.exec(trimmed);
	if (!m) return { sub: "", rest: "" };
	return { sub: m[1].toLowerCase(), rest: m[2] };
}

export interface SetArgs {
	ref: string;
	model?: string | null;
	cwd?: string;
	thinking?: string | null;
	timeoutMs?: number | null;
	name?: string | null;
	tools?: string[] | null;
	prompt?: string;
	schedule?: Schedule;
	wake?: null;
	gate?: string | null;
}

export interface SetOptions {
	job?: boolean;
}

export function parseSetArgs(input: string, opts: SetOptions = {}): SetArgs {
	const usage = `usage: /cron|/triggers set <id> [--model <provider/id>|-] [--thinking <level>|-] [--timeout <dur>|-] [--name <n>|-] [--cwd <dir>]${opts.job ? ' [--tools a,b|-] [--prompt "<text>"] [--schedule "<expr>"] [--wake -] [--gate \'<command>\'|-]' : ""}`;
	const tokens = tokenize(input);
	const out: SetArgs = { ref: "" };
	let touched = 0;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i].value;
		if (!t.startsWith("--")) {
			if (out.ref && (out.prompt !== undefined || out.schedule !== undefined)) throw new Error(`quote a value that contains spaces: --prompt "check the CI and report only what changed"`);
			if (out.ref) throw new Error(usage);
			out.ref = t;
			continue;
		}
		const arg = tokens[++i];
		const val = arg?.value;
		if (val === undefined) throw new Error(`${t} needs a value (or - to clear)`);
		const clear = val === "-" || val.toLowerCase() === "current";
		touched++;
		if (t === "--model") out.model = clear ? null : val;
		else if (t === "--cwd") {
			if (clear) throw new Error("--cwd cannot be cleared: every job and rule has a directory");
			out.cwd = val;
		}
		else if (t === "--thinking") out.thinking = clear ? null : requireThinkingLevel(val);
		else if (t === "--timeout") out.timeoutMs = clear ? null : parseDuration(val);
		else if (t === "--name") out.name = clear ? null : val;
		else if (opts.job && t === "--tools") out.tools = clear ? null : val.split(",").map((s) => s.trim()).filter(Boolean);
		else if (opts.job && t === "--wake") {
			if (val !== "-") throw new Error("--wake takes - : it removes the wake a loop set for itself (a loop sets one with wake_me)");
			out.wake = null;
		}
		else if (opts.job && t === "--gate") out.gate = val === "-" && !arg.quoted ? null : val;
		else if (opts.job && (t === "--prompt" || t === "--schedule")) {
			if (clear && !arg.quoted) throw new Error(`${t} cannot be cleared: every job has one (quote the value to pass it literally)`);
			if (t === "--prompt") {
				if (!val.trim()) throw new Error("--prompt cannot be empty");
				out.prompt = val;
			} else {
				const schedule = parseSchedule(val);
				if (schedule.kind === "once") throw new Error("--schedule takes a recurring schedule (5-field cron, an alias, or `every <dur>`); `/cron run <id>` fires this job once");
				out.schedule = schedule;
			}
		} else throw new Error(`unknown flag ${t}`);
	}
	if (!out.ref) throw new Error(usage);
	if (!touched) throw new Error(`nothing to change; ${usage}`);
	return out;
}

export function parseInboxTarget(sub: "claim" | "dismiss" | "open", rest: string): { target: string; reason: string; machineWide: boolean } {
	const ALL = /(^|\s)--all(\s|$)/;
	if (sub !== "dismiss") return { target: rest.replace(ALL, " ").trim(), reason: "", machineWide: ALL.test(rest) };
	const words = rest.split(/\s+/).filter(Boolean);
	let machineWide = words[0] === "--all";
	if (machineWide) words.shift();
	const target = words.shift() ?? "";
	if (words[0] === "--all") {
		machineWide = true;
		words.shift();
	}
	return { target, reason: words.join(" "), machineWide };
}

export function parseTraceArgs(rest: string): { ref: string; k: number; checker: boolean } {
	const parts = rest.split(/\s+/).filter(Boolean);
	const checker = parts[parts.length - 1]?.toLowerCase() === "checker";
	if (checker) parts.pop();
	const k = parts.length > 1 ? Number(parts[parts.length - 1]) : 1;
	const ref = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0] ?? "";
	return { ref, k, checker };
}
