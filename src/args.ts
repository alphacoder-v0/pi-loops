/**
 * Argument parsing for `/cron add`:
 *
 *   /cron add [--stateful|--loop] [--inject] [--name <n>] [--cwd <dir>] [--model <m>] [--thinking <lvl>]
 *             [--tools a,b] [--timeout <dur>] [--catchup|--no-catchup] [--verify] [--checker-model <m>]
 *             [--gate '<command>'] <schedule> <prompt…>
 *
 * `--loop` is `--stateful` said the way the docs say it; `--inject` is the default (a plain job)
 * said out loud, which is what a person reaches for when they are undoing a `--stateful` they typed.
 *
 * <schedule> is one quoted token ("0 9 * * *"), five bare cron tokens, an @alias, or any of the
 * words `parseSchedule` reads — clocked words, the zh shapes, steps, durations — counted as the
 * longest prefix that parses. Everything after it is the prompt, taken verbatim from the original
 * string (so quotes inside the prompt survive).
 */
import { normalizeScheduleAlias, parseDuration, parseSchedule, type Schedule } from "./schedule.ts";
import { requireThinkingLevel } from "./thinking.ts";

export interface Token {
	value: string;
	quoted: boolean;
	end: number;
}

/** One quoted token starting at the opening quote: its unescaped value, and where the scan continues. */
function quotedToken(input: string, start: number, quote: string): { token: Token; next: number } {
	let j = start + 1;
	let value = "";
	while (j < input.length && input[j] !== quote) {
		if (input[j] === "\\" && j + 1 < input.length) j++;
		value += input[j++];
	}
	return { token: { value, quoted: true, end: Math.min(j + 1, input.length) }, next: j + 1 };
}

/** One bare token starting at a non-space character: the input up to the next whitespace. */
function bareToken(input: string, start: number): { token: Token; next: number } {
	let j = start;
	while (j < input.length && !/\s/.test(input[j])) j++;
	return { token: { value: input.slice(start, j), quoted: false, end: j }, next: j };
}

export function tokenize(input: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < input.length) {
		while (i < input.length && /\s/.test(input[i])) i++;
		if (i >= input.length) break;
		const quote = input[i] === '"' || input[i] === "'" ? input[i] : undefined;
		const scanned = quote ? quotedToken(input, i, quote) : bareToken(input, i);
		tokens.push(scanned.token);
		i = scanned.next;
	}
	return tokens;
}

export interface AddArgs {
	schedule: Schedule;
	scheduleText: string;
	prompt: string;
	/** --stateful turns the job into a loop (sub-agent + notes + inbox); default is inject-and-run. */
	stateful: boolean;
	name?: string;
	cwd?: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	timeoutMs?: number;
	/** undefined = default for the job kind (stateful: on, inject: off). */
	catchUp?: boolean;
	verify: boolean;
	checkerModel?: string;
	/** A loop's gate (design 3.3): one command looked at before each run; no model call while it prints the same. */
	gate?: string;
}

type AddArgsDraft = Partial<AddArgs> & { stateful: boolean; catchUp?: boolean; verify: boolean };
type AddBooleanFlagHandler = (out: AddArgsDraft) => void;
type AddValueFlagHandler = (out: AddArgsDraft, value: string) => void;

const markStateful: AddBooleanFlagHandler = (out) => {
	out.stateful = true;
};

const ADD_BOOLEAN_FLAGS: Record<string, AddBooleanFlagHandler> = {
	"--inject": (out) => {
		out.stateful = false;
	},
	"--no-catchup": (out) => {
		out.catchUp = false;
	},
	"--catchup": (out) => {
		out.catchUp = true;
	},
	"--verify": (out) => {
		out.verify = true;
		markStateful(out); // a checker only makes sense for loop findings
	},
	"--stateful": markStateful,
	"--loop": markStateful,
};

const ADD_VALUE_FLAGS: Record<string, AddValueFlagHandler> = {
	"--name": (out, value) => {
		out.name = value;
	},
	"--cwd": (out, value) => {
		out.cwd = value;
	},
	"--model": (out, value) => {
		out.model = value;
	},
	"--thinking": (out, value) => {
		out.thinking = requireThinkingLevel(value);
	},
	"--tools": (out, value) => {
		out.tools = value.split(",").map((s) => s.trim()).filter(Boolean);
	},
	"--timeout": (out, value) => {
		out.timeoutMs = parseDuration(value);
	},
	"--checker-model": (out, value) => {
		out.checkerModel = value;
	},
	"--gate": (out, value) => {
		out.gate = value;
		markStateful(out); // a gate holds a loop's runs; a plain job's turn is not gated
	},
};

function readAddFlags(tokens: Token[]): { index: number; out: AddArgsDraft } {
	const out: AddArgsDraft = { stateful: false, verify: false };
	let index = 0;
	while (index < tokens.length && tokens[index].value.startsWith("--") && !tokens[index].quoted) {
		const flag = tokens[index].value;
		const booleanHandler = ADD_BOOLEAN_FLAGS[flag];
		if (booleanHandler) {
			booleanHandler(out);
			index++;
			continue;
		}
		const valueHandler = ADD_VALUE_FLAGS[flag];
		if (!valueHandler) throw new Error(`unknown flag ${flag}`);
		const value = tokens[index + 1]?.value;
		if (value === undefined) throw new Error(`${flag} needs a value`);
		valueHandler(out, value);
		index += 2;
	}
	return { index, out };
}

/**
 * How many tokens the schedule is: the longest prefix that parses, longest first so the clocked
 * words are not read short — "daily 18:30" is 18:30, not the bare `daily` of 09:00 with "18:30"
 * silently opening the prompt, and "at 2026-09-08 18:00" is that evening, not the midnight UTC of
 * the date alone. The shape count tops out at five, the bare cron's. A quoted first token is the
 * whole schedule by itself: quoting is how a person delimits it.
 */
function scheduleTokenCount(head: Token, tokens: Token[], index: number): number {
	const lower = head.value.toLowerCase();
	if (head.quoted || lower.startsWith("@")) return 1;
	const rest = tokens.length - index;
	for (let count = Math.min(5, rest); count > 1; count--) {
		const text = tokens.slice(index, index + count).map((t) => t.value).join(" ");
		// The loose zh alias reads a sentence's opening as the schedule: "/cron add 每天 看一下
		// issues" means 每天 and then the prompt, and a text that parses only by that fallback is
		// the prompt, not the schedule. A clocked zh shape never hits the fallback — its time
		// characters send it to the strict reading — and the latin aliases are exact matches, so
		// a multi-word one ("every day") is the whole candidate and probes true either way.
		if (text.includes("每") && normalizeScheduleAlias(text) !== undefined) continue;
		try {
			parseSchedule(text);
			return count;
		} catch {
			// a shorter shape may still parse
		}
	}
	return 1;
}

function readScheduleTokens(tokens: Token[], index: number): Token[] {
	const count = scheduleTokenCount(tokens[index], tokens, index);
	const scheduleTokens = tokens.slice(index, index + count);
	if (scheduleTokens.length < count) {
		throw new Error(`incomplete schedule (quote cron expressions: "0 9 * * *"); ${CRON_ADD_USAGE}`);
	}
	return scheduleTokens;
}

/**
 * The usage line for `/cron add`, printed by the errors below — one line, because it arrives as a
 * notification and a line that wraps is read by nobody. Every flag the parser accepts is written
 * down in the block at the top of this file and in `/cron help`; two are on this line, and they are
 * the two that decide *what kind of job this is*: `--stateful` (a loop with notes and an /inbox,
 * instead of a prompt injected into this chat) and `--verify` (a checker reviews its findings), and
 * they are also the two `/cron set` cannot change afterwards. Everything else — `--name --cwd
 * --model --thinking --tools --timeout --catchup|--no-catchup --checker-model` — tunes a job whose
 * shape is already decided (`/cron set` takes `--cwd` to move it in place), and `--loop` / `--inject` are `--stateful` and its absence said out
 * loud, so listing them here would be four spellings of one choice. `test/args.test.ts` holds that
 * split to the parser.
 */
export const CRON_ADD_USAGE = 'usage: /cron add [--stateful] [--verify] "<minute hour dom month dow>" <prompt>; more flags: /cron help';

export function parseAddArgs(input: string, now: number = Date.now()): AddArgs {
	const tokens = tokenize(input);
	const { index, out } = readAddFlags(tokens);
	if (out.gate !== undefined && !out.stateful) throw new Error("--gate is for a loop: drop --inject");
	if (index >= tokens.length) throw new Error(`missing schedule; ${CRON_ADD_USAGE}`);

	const scheduleTokens = readScheduleTokens(tokens, index);
	const scheduleText = scheduleTokens.map((t) => t.value).join(" ");
	const schedule = parseSchedule(scheduleText, now);
	const promptStart = scheduleTokens[scheduleTokens.length - 1].end;
	const prompt = input.slice(promptStart).trim();
	if (!prompt) throw new Error(`missing prompt after the schedule; ${CRON_ADD_USAGE}`);
	return { ...out, schedule, scheduleText, prompt } as AddArgs;
}

/** Split "<subcommand> <rest>" */
export function splitCommand(input: string): { sub: string; rest: string } {
	const trimmed = input.trim();
	const m = /^(\S+)\s*([\s\S]*)$/.exec(trimmed);
	if (!m) return { sub: "", rest: "" };
	return { sub: m[1].toLowerCase(), rest: m[2] };
}

export interface SetArgs {
	ref: string;
	/** `null` = clear the pin (use the running session's value from now on). */
	model?: string | null;
	/** The directory to move the job or rule to; resolved by the caller against the session's project. */
	cwd?: string;
	thinking?: string | null;
	timeoutMs?: number | null;
	name?: string | null;
	/** Jobs only: the tools its turns run with; `null` clears the list. */
	tools?: string[] | null;
	/** Jobs only: the new prompt, verbatim. A loop's notes live under its id, so rewording it here keeps them. */
	prompt?: string;
	/** Jobs only: already parsed, so a typo is rejected before it can be stored. */
	schedule?: Schedule;
	/** Jobs only: `--wake -` removes what a loop set for itself with `wake_me` (its follow-up and its quiet). */
	wake?: null;
	/** Loops only: `--gate '<command>'` sets the loop's gate, `--gate -` removes it. */
	gate?: string | null;
}

export interface SetOptions {
	/** `/cron set` only: a job has a prompt and a schedule, a trigger rule has neither. */
	job?: boolean;
}

/**
 * `/cron set <id> …` and `/triggers set <id> …`: change what a job or rule runs with after it was
 * created (re-reading the parent session's model every run is the alternative; here a pin is explicit and editable).
 * `--model -` (or `current`) removes the pin.
 */
interface SetValue {
	value: string;
	clear: boolean;
	quoted: boolean;
}

type SetFlagHandler = (out: SetArgs, arg: SetValue) => void;

const COMMON_SET_FLAGS: Record<string, SetFlagHandler> = {
	"--model": (out, arg) => {
		out.model = arg.clear ? null : arg.value;
	},
	"--cwd": (out, arg) => {
		if (arg.clear) throw new Error("--cwd cannot be cleared: every job and rule has a directory");
		out.cwd = arg.value;
	},
	"--thinking": (out, arg) => {
		out.thinking = arg.clear ? null : requireThinkingLevel(arg.value);
	},
	"--timeout": (out, arg) => {
		out.timeoutMs = arg.clear ? null : parseDuration(arg.value);
	},
	"--name": (out, arg) => {
		out.name = arg.clear ? null : arg.value;
	},
};

function requireJobValue(flag: string, arg: SetValue): void {
	// `-` clears a *pin*, and there is nothing to fall back to here: a job always has a prompt
	// and a schedule. Refusing beats erasing the prompt of a working loop; a quoted "-" is still
	// available to anyone who really means that text.
	if (arg.clear && !arg.quoted) throw new Error(`${flag} cannot be cleared: every job has one (quote the value to pass it literally)`);
}

const JOB_SET_FLAGS: Record<string, SetFlagHandler> = {
	// A plain job's `--tools` was inert in 0.22 and caps its turns since 0.23: `-` is how such a job
	// is uncapped without remove-and-re-add. A rule has no tools of its own.
	"--tools": (out, arg) => {
		out.tools = arg.clear ? null : arg.value.split(",").map((s) => s.trim()).filter(Boolean);
	},
	// A wake is the loop's to set (`wake_me`); a person can only take it away.
	"--wake": (out, arg) => {
		if (arg.value !== "-") throw new Error("--wake takes - : it removes the wake a loop set for itself (a loop sets one with wake_me)");
		out.wake = null;
	},
	// A gate is a person's to set (design 3.3); `-` unquoted removes it, as `-` clears a pin.
	"--gate": (out, arg) => {
		out.gate = arg.value === "-" && !arg.quoted ? null : arg.value;
	},
	// Rewording a loop or moving it to another hour used to mean remove-and-re-add, which mints a
	// new id — and the notes a stateful loop has been accumulating live at `state/<id>.md`.
	"--prompt": (out, arg) => {
		requireJobValue("--prompt", arg);
		if (!arg.value.trim()) throw new Error("--prompt cannot be empty");
		out.prompt = arg.value;
	},
	"--schedule": (out, arg) => {
		requireJobValue("--schedule", arg);
		const schedule = parseSchedule(arg.value);
		// A one-shot is spent the moment the job has any fired/due stamp, and the scheduler
		// deletes a `once` job after it runs — with the notes this edit exists to preserve.
		if (schedule.kind === "once") throw new Error("--schedule takes a recurring schedule (5-field cron, an alias, or `every <dur>`); `/cron run <id>` fires this job once");
		out.schedule = schedule;
	},
};

function readSetRef(out: SetArgs, value: string, usage: string): void {
	// A prompt or a schedule with spaces has to be one quoted token; unquoted, its second word
	// arrives here looking like a second job ref, and the bare usage line does not explain that.
	if (out.ref && (out.prompt !== undefined || out.schedule !== undefined)) throw new Error(`quote a value that contains spaces: --prompt "check the CI and report only what changed"`);
	if (out.ref) throw new Error(usage);
	out.ref = value;
}

function applySetFlag(tokens: Token[], index: number, out: SetArgs, job: boolean): number {
	const flag = tokens[index].value;
	const arg = tokens[index + 1];
	const val = arg?.value;
	if (val === undefined) throw new Error(`${flag} needs a value (or - to clear)`);
	const handler = COMMON_SET_FLAGS[flag] ?? (job ? JOB_SET_FLAGS[flag] : undefined);
	if (!handler) throw new Error(`unknown flag ${flag}`);
	handler(out, { value: val, clear: val === "-" || val.toLowerCase() === "current", quoted: arg.quoted });
	return index + 1;
}

export function parseSetArgs(input: string, opts: SetOptions = {}): SetArgs {
	const usage = `usage: /cron|/triggers set <id> [--model <provider/id>|-] [--thinking <level>|-] [--timeout <dur>|-] [--name <n>|-] [--cwd <dir>]${opts.job ? ' [--tools a,b|-] [--prompt "<text>"] [--schedule "<expr>"] [--wake -] [--gate \'<command>\'|-]' : ""}`;
	const tokens = tokenize(input);
	const out: SetArgs = { ref: "" };
	let touched = 0;
	for (let i = 0; i < tokens.length; i++) {
		const value = tokens[i].value;
		if (!value.startsWith("--")) {
			readSetRef(out, value, usage);
			continue;
		}
		i = applySetFlag(tokens, i, out, opts.job === true);
		touched++;
	}
	if (!out.ref) throw new Error(usage);
	if (!touched) throw new Error(`nothing to change; ${usage}`);
	return out;
}

/**
 * The finding `/inbox claim|dismiss|open` names, and a dismiss's reason. A claim or an open takes the
 * whole argument as the ref, less its first `--all`, which lists every project. A dismiss takes its
 * first word as the ref and the rest as why (`/inbox dismiss 3 that file is generated`), and `--all`
 * counts only before the reason starts (`dismiss --all 3 …`, `dismiss 3 --all …`): a reason that
 * mentions `--all` in passing must not re-number the list the person is looking at and dismiss
 * another project's finding.
 */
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

/**
 * What `/cron trace [job] [k] [checker]` names: the job (all words but the last when there are two
 * or more), the k-th latest run (1 when only the job or nothing is given; NaN when the last word is no
 * number, which the caller refuses), and whether the checker's run is wanted.
 */
export function parseTraceArgs(rest: string): { ref: string; k: number; checker: boolean } {
	const parts = rest.split(/\s+/).filter(Boolean);
	const checker = parts[parts.length - 1]?.toLowerCase() === "checker";
	if (checker) parts.pop();
	const k = parts.length > 1 ? Number(parts[parts.length - 1]) : 1;
	const ref = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0] ?? "";
	return { ref, k, checker };
}
