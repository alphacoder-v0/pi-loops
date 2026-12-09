import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { notesDirOf } from "./notes.ts";
import { realpathish } from "./paths.ts";
import { LAUNCH_FLAGS, cliRoute } from "./cli-route.ts";

const SHELL_WORD = /\b(bash|sh|zsh|fish|dash|ksh)\b/;

function curlIntoShell(command: string): boolean {
	const at = command.search(/\b(curl|wget)\b/);
	if (at === -1) return false;
	let pipeEnded = false;
	for (const [run] of command.slice(at).matchAll(/\S+/g)) {
		const from = pipeEnded ? 0 : run.indexOf("|") + 1;
		if ((pipeEnded || from > 0) && SHELL_WORD.test(run.slice(from))) return true;
		pipeEnded = run.endsWith("|");
	}
	return false;
}

function matchesFrom(re: RegExp, text: string, from: number): RegExpExecArray | null {
	re.lastIndex = from;
	return re.exec(text);
}

function ddToBlockDevice(command: string): boolean {
	return command.split("\n").some((line) => {
		const dd = /\bdd\b/g.exec(line);
		return !!dd && !!matchesFrom(/\bof=\/dev\/(disk|sd[a-z]|nvme|hd[a-z])/g, line, dd.index + 2);
	});
}

function chmod777Absolute(command: string): boolean {
	const words = command.split(/\s+/);
	let afterChmod = false;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (afterChmod && /^0?777$/.test(w) && i + 1 < words.length && words[i + 1].startsWith("/")) return true;
		afterChmod = (afterChmod && /^-\S/.test(w)) || /\bchmod$/.test(w);
	}
	return false;
}

function forcePushMain(command: string): boolean {
	const push = /\bgit\s+push\b/g;
	let tried = -1;
	for (let p = push.exec(command); p; p = push.exec(command)) {
		const from = p.index + p[0].length;
		if (from <= tried) continue;
		tried = command.indexOf("\n", from) === -1 ? command.length : command.indexOf("\n", from);
		const force = matchesFrom(/--force|--force-with-lease|\s-f\b|\s\+|\n/g, command, from);
		if (!force || force[0] === "\n") continue;
		const branch = matchesFrom(/\b(main|master)\b|\n/g, command, force.index + force[0].length);
		if (branch && branch[0] !== "\n") return true;
	}
	return false;
}

const PATTERNS: Array<[label: string, re: RegExp | ((scanned: string, command: string) => boolean)]> = [
	["sudo invocation", (scanned, command) => /\b(sudo|doas|pkexec)\b/.test(scanned) && !isSearch(command)],
	["curl/wget piped into a shell", curlIntoShell],
	["dd writing to a block device", ddToBlockDevice],
	["mkfs / format command", /\bmkfs(\.|\s)/],
	["chmod 777 on an absolute path", chmod777Absolute],
	["shutdown / reboot / halt", powersOff],
	["git push --force on main/master", forcePushMain],
	["piping or substituting into eval", /(\|\s*eval\b|\beval\s+["'`]?\$\()/],
	[":(){:|:&};: forkbomb", /:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/],
];

const POWER_OFF = /\b(shutdown|reboot|halt|poweroff)\b/;
const SEARCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "cat", "wc", "head", "tail", "cut", "tr", "cd", "ls"]);
const SEARCH_RUNS = /--pre(?![a-z])|--hostname-bin/;
const NOT_A_SEARCH = /[(){}`$<>\\\n\r]/;

function powersOff(scanned: string, command: string): boolean {
	return POWER_OFF.test(scanned) && !isSearch(command);
}

function isSearch(command: string): boolean {
	const line = command.replace(/(^|[ \t])2>(\/dev\/null|&1)(?=[ \t]|$)/g, " ");
	if (NOT_A_SEARCH.test(line) || SEARCH_RUNS.test(line.replace(/["']/g, ""))) return false;
	let bare = "";
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c !== "'" && c !== '"') {
			bare += c;
			continue;
		}
		const close = line.indexOf(c, i + 1);
		if (close === -1) return false;
		bare += c;
		i = close;
	}
	return bare.split(/&&|\|\||[|;]/).every((sub) => !sub.includes("&") && SEARCH_PROGRAMS.has(sub.replace(/^[ \t]+/, "").split(/[ \t]/)[0]));
}

const PI_LOOPS_STOP = "pi-loops abort / stop / restart";
const PI_LOOPS_NAME = /(?:pi-loops|cli-entry\.mjs)\b/;
const STOP_AFTER = /(?:[\s{,"']|\$\{?IFS\}?)(?:host\s+)?["']?(abort|stop|restart)\b/;
const SUBCOMMANDS = /;|&&|\|\||\||&|\n/;
const TAKES_TEXT = new Set(["git", "grep", "egrep", "fgrep", "rg", "ag", "echo", "printf", "gh", "cat", "cd", "ls", "test", "[", "true", "false", "jq", "npm"]);
const GIT_TEXT = new Set(["commit", "tag", "stash", "notes", "add", "status", "fetch", "log"]);
const GIT_RUNS = /^--(upload-pack|receive-pack|exec)/;
const GIT_LOG_PATCH = /^(-[a-zA-Z]*[puc]|--(patch|ext-diff|textconv|cc|output|function-context))/;
const BLANKED = "\u0001";

function gitTakesText(words: string[]): boolean {
	let i = 1;
	while (i < words.length) {
		if (words[i] === "-C" || words[i] === "--git-dir" || words[i] === "--work-tree") i += 2;
		else if (/^--(git-dir|work-tree)=/.test(words[i])) i++;
		else break;
	}
	const sub = words[i] ?? "";
	const rest = words.slice(i + 1);
	if (!GIT_TEXT.has(sub) || rest.some((w) => GIT_RUNS.test(w))) return false;
	return sub !== "log" || !rest.some((w) => GIT_LOG_PATCH.test(w));
}

function quotesAreText(joined: string, blanked: string): boolean {
	if (/`|[$<>]\(|\$\{|>/.test(joined)) return false;
	for (const sub of blanked.split(SUBCOMMANDS)) {
		const words = sub.trim().split(/\s+/).filter(Boolean);
		if (!words.length) continue;
		const name = words[0].split("/").pop() ?? "";
		const next = words[1] ?? "";
		if (!TAKES_TEXT.has(name) || words.some((w) => w.includes("alias"))) return false;
		if (name === "git" && !gitTakesText(words)) return false;
		if (name === "gh" && (next === "codespace" || next === "cs" || !/^[\w-]+$/.test(next))) return false;
		if (name === "npm" && !((next === "test" || (next === "run" && words.length > 2)) && !/["'\u0001]/.test(sub))) return false;
	}
	return true;
}

function blankQuotedPhrases(s: string): string {
	return readQuotes(s, (head, q, body) => (/\s/.test(body) && !/[\n\r]/.test(body) && !(q === '"' && /`|\$\(/.test(body)) ? BLANKED : head + body + q)).out;
}

function readQuotes(s: string, quoted: (head: string, q: string, body: string) => string): { out: string; open: boolean } {
	let out = "";
	let i = 0;
	while (i < s.length) {
		const c = s[i];
		const ansi = c === "$" && s[i + 1] === "'";
		if (c === "\\" || (c === "$" && s[i + 1] === "$")) {
			out += s.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (c !== "'" && c !== '"' && !ansi) {
			out += c;
			i++;
			continue;
		}
		const open = ansi ? i + 1 : i;
		const q = s[open];
		const escapes = q === '"' || ansi;
		let j = open + 1;
		while (j < s.length && s[j] !== q) j += escapes && s[j] === "\\" ? 2 : 1;
		if (j >= s.length) return { out: out + s.slice(i), open: true };
		out += quoted(s.slice(i, open + 1), q, s.slice(open + 1, j));
		i = j + 1;
	}
	return { out, open: false };
}

export function bashOnlySyntax(command: string): string | undefined {
	const joined = command.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1");
	let ansi = false;
	const { out } = readQuotes(joined, (head) => {
		if (head.startsWith("$")) ansi = true;
		return "Q";
	});
	const read = /`|\$\(/.test(joined) ? joined : out;
	if (ansi || /(?<!\$)\$'/.test(read)) return "a $'…' quote";
	const bare = read.replace(/\\./g, "E");
	if (braceExpansion(bare)) return "a brace expansion";
	if (/[<>]\(/.test(bare)) return "a process substitution";
	if (bare.includes("<<<")) return "a here-string";
	return undefined;
}

const BRACE_SCAN_MAX = 4096;

function braceExpansion(text: string): boolean {
	for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i + 1)) {
		if (text[i - 1] === "$") continue;
		let braces = 0, parens = 0, tick = false, list = false;
		for (let j = i + 1; ; j++) {
			if (j >= text.length) break;
			if (j - i > BRACE_SCAN_MAX) return true;
			const c = text[j];
			if (c === "`") tick = !tick;
			else if (tick) continue;
			else if (c === "(") parens++;
			else if (c === ")") parens = Math.max(0, parens - 1);
			else if (parens > 0) continue;
			else if (c === "'" || c === '"') {
				const close = text.indexOf(c, j + 1);
				if (close < 0) break;
				j = close;
			}
			else if (/\s/.test(c)) break;
			else if (c === "{") braces++;
			else if (c === "}") {
				if (braces === 0) {
					if (list) return true;
					break;
				}
				braces--;
			} else if (braces === 0 && (c === "," || (c === "." && text[j + 1] === "."))) list = true;
		}
	}
	return false;
}

function quoteLeftOpen(s: string): boolean {
	if (severalLines(s)) return false;
	if (/(?<!\$)\$'[^'\\]*\\/.test(s)) return true;
	return readQuotes(s, () => "").open;
}

function severalLines(command: string): boolean {
	return /[\n\r]/.test(command);
}

function flatCommand(command: string): string {
	const joined = command.replace(/\\\r?\n/g, "");
	if (severalLines(command)) return dequote(joined).replace(/["']/g, "");
	const blanked = blankQuotedPhrases(joined);
	return dequote(quotesAreText(joined, blanked) ? blanked.replaceAll(BLANKED, " ") : joined).replace(/["']/g, "");
}

function piLoopsInvocations(flat: string): string[] {
	const found: string[] = [];
	for (const sub of flat.split(SUBCOMMANDS)) {
		const at = sub.search(PI_LOOPS_NAME);
		if (at !== -1) found.push(sub.slice(at));
	}
	return found;
}

function stopsPiLoops(flat: string): boolean {
	for (const rest of piLoopsInvocations(flat)) {
		if (STOP_AFTER.test(rest)) return true;
		if (expandedVerb(rest.split(/\s+/))) return true;
	}
	return false;
}

const BEFORE_PROGRAM = /^(?:[A-Za-z_]\w*=.*|\d*[<>].*|&>.*|then|do|else|!|\{|\()$/;
const PROGRAM_BASENAME = /^(?:pi-loops(?:@\S*)?|cli-entry\.mjs)$/;
const WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "exec", "command", "sudo", "doas", "npx", "bunx", "node", "xargs"]);
const WRAPPER_VALUE_FLAGS = new Set(["-u", "-g", "-C", "-s", "-k", "-n", "-a", "-p", "-I", "-P", "-L", "-d", "-E", "--package", "--signal", "--kill-after", "--chdir", "--user", "--group"]);

const PI_BASENAME = /^(?:pi|pi-coding-agent(?:@\S*)?)$/;

interface ProgramRun {
	rest: string;
	head: boolean;
}

function programRuns(flat: string, anywhere: RegExp | undefined, basename: RegExp): ProgramRun[] {
	const found: ProgramRun[] = [];
	for (const sub of flat.split(SUBCOMMANDS)) {
		const words = [...sub.matchAll(/\S+/g)];
		let head = true;
		let wrapped = false;
		for (let i = 0; i < words.length; i++) {
			const w = words[i][0];
			const at = anywhere ? w.search(anywhere) : -1;
			if (at !== -1 && !w.slice(0, at).includes("/")) {
				found.push({ rest: sub.slice(words[i].index + at), head });
				break;
			}
			if (!head) continue;
			const slash = w.lastIndexOf("/");
			if (basename.test(w.slice(slash + 1))) {
				found.push({ rest: sub.slice(words[i].index + slash + 1), head });
				break;
			}
			const next = words[i + 1]?.[0];
			if (BEFORE_PROGRAM.test(w)) continue;
			if (WRAPPERS.has(w.slice(slash + 1))) wrapped = true;
			else if ((w === "pnpm" && (next === "exec" || next === "dlx")) || (w === "npm" && next === "exec")) {
				wrapped = true;
				i++;
			} else if (wrapped && w.startsWith("-")) {
				if (WRAPPER_VALUE_FLAGS.has(w)) i++;
				if ((w === "-v" || w === "-V") && words[i - 1]?.[0] === "command") head = false;
			} else if (!(wrapped && /^\d+(?:\.\d+)?[smhd]?$/.test(w))) head = false;
		}
	}
	return found;
}

function piLoopsPrograms(flat: string): ProgramRun[] {
	return programRuns(flat, PI_LOOPS_NAME, PROGRAM_BASENAME);
}

export const HUMAN_ONLY = "answers for a person";
const ANSWER_VERBS = new Set(["start", "import", "pair", "open", "web", "tui", "resume"]);
const LAUNCH_FLAG = new RegExp(`^--(?:${[...LAUNCH_FLAGS].filter((f) => f !== "help").join("|")})(?:=|$)`);
const ANSWER_SUBVERBS = new Map<string, ReadonlySet<string>>([
	["inbox", new Set(["claim", "dismiss", "cancel", "clear"])],
	["recipe", new Set(["add"])],
	["events", new Set(["replay"])],
]);
const ANSWER_WORDS = /\$\{?IFS\}?|[\s{},]+/;

function answersForPerson(invocations: readonly ProgramRun[]): boolean {
	return invocations.some(({ rest, head }) => {
		const words = rest.split(ANSWER_WORDS).filter(Boolean);
		const first = words[1];
		if ((head && cliRoute(words.slice(1)) === "launch") || (first !== undefined && LAUNCH_FLAG.test(first))) return true;
		if (words.includes("status") && words.some((w) => /^--url\b/.test(w))) return true;
		let after: ReadonlySet<string> = new Set();
		for (let i = 0; i < words.length; i++) {
			const w = words[i];
			if (ANSWER_VERBS.has(w) || after.has(w)) return true;
			const verbs = ANSWER_SUBVERBS.get(w);
			if (!verbs) continue;
			after = new Set([...after, ...verbs]);
			let k = i + 1;
			while (k < words.length && words[k].startsWith("-")) k++;
			if (/^[$`]/.test(words[k] ?? "")) return true;
		}
		return false;
	});
}

const PI_PRINTS_ONLY = new Set(["--version", "-v", "--help", "-h"]);

function runsPi(flat: string): boolean {
	return programRuns(flat, undefined, PI_BASENAME).some(({ rest }) => {
		const words = rest.split(/\s+/).filter(Boolean).slice(1);
		return !(words.length > 0 && words.every((w) => PI_PRINTS_ONLY.has(w)));
	});
}

export const OWN_FILES = "reads or writes pi-loops' own files";

export const UNREADABLE = "the command's quoting is ambiguous, so it cannot be read safely";

export function bashOnlyReason(what: string): string {
	return `the command holds ${what}, which these rules cannot read through`;
}

export const REWRITTEN = "a verb after pi-loops is spelled so the shell rewrites it, so the command cannot be read";

function piLoopsWordRewritten(flat: string): boolean {
	for (const sub of flat.split(SUBCOMMANDS)) {
		if (!PI_LOOPS_NAME.test(sub)) continue;
		const words = sub.trim().split(/\s+/).filter(Boolean);
		const at = words.findIndex((w) => PI_LOOPS_NAME.test(w));
		if (at === -1) continue;
		if (words.slice(at + 1).some((w) => !literalWord(w))) return true;
	}
	return false;
}

export const GIT_SETUP = "changes a git setting or hook that can run a program";

const GIT_RUNS_PROGRAM: readonly RegExp[] = [
	/^diff\.external$/,
	/^diff\..+\.(?:textconv|command)$/,
	/^merge\..+\.driver$/,
	/^filter\..+\.(?:clean|smudge|process)$/,
	/^core\.(?:pager|editor|sshcommand|fsmonitor|hookspath|askpass|gitproxy|alternaterefscommand)$/,
	/^pager\..+$/,
	/^sequence\.editor$/,
	/^credential\.(?:.+\.)?helper$/,
	/^gpg\.(?:.+\.)?program$/,
	/^gpg\.ssh\.defaultkeycommand$/,
	/^include\.path$/,
	/^includeif\..+\.path$/,
	/^init\.templatedir$/,
	/^remote\..+\.(?:uploadpack|receivepack)$/,
	/^uploadpack\.packobjectshook$/,
	/^interactive\.difffilter$/,
	/^(?:merge|diff)tool\..+\.cmd$/,
	/^sendemail\.(?:sendmailcmd|tocmd|cccmd|headercmd)$/,
	/^trailer\..+\.(?:cmd|command)$/,
	/^(?:merge|diff)tool\..+\.path$/,
	/^protocol\.(?:ext\.)?allow$/,
	/^tar\..+\.command$/,
	/^imap\.tunnel$/,
	/^(?:man|browser)\..+\.(?:cmd|path)$/,
	/^(?:web|help|instaweb)\.browser$/,
	/^instaweb\.httpd$/,
	/^sendemail\.smtpserver$/,
	/^guitool\..+\.cmd$/,
];
const GIT_RUNS_WITH_BANG = /^(?:alias\..+|submodule\..+\.update)$/;
const GIT_RUNS_WITH_EXT = /^(?:remote\..+\.(?:url|pushurl)|url\..+\.(?:insteadof|pushinsteadof))$/;
const GIT_BOOLEAN = /^(?:true|false|yes|no|on|off|1|0)$/;

export function gitSettingRunsProgram(key: string, value: string | undefined): boolean {
	const k = key.toLowerCase();
	const v = value?.trim();
	if (GIT_RUNS_WITH_BANG.test(k)) return v === undefined || v.startsWith("!");
	if (/^url\.ext::/i.test(k)) return true;
	if (GIT_RUNS_WITH_EXT.test(k)) return v === undefined || /^ext::/i.test(v);
	if (k === "core.fsmonitor" && v !== undefined && GIT_BOOLEAN.test(v.toLowerCase())) return false;
	return GIT_RUNS_PROGRAM.some((re) => re.test(k));
}

function isGitWord(w: string): boolean {
	const word = w.replace(/^.*[=(`{]/, "");
	return (word.split("/").pop() ?? "") === "git";
}

function gitWords(w: string): string[] {
	const dashed = /^git-([a-z][\w-]*)$/.exec(w.replace(/^.*[=(`{]/, "").split("/").pop() ?? "");
	return dashed ? [w.replace(/git-[a-z][\w-]*$/, "git"), dashed[1]] : [w];
}

const GIT_GLOBAL_FLAGS = new Set(["--no-pager", "-p", "--paginate", "-P", "--bare", "--no-replace-objects", "--no-lazy-fetch", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-advice", "--exec-path", "--html-path", "--man-path", "--info-path"]);
const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source", "--exec-path"]);
const GIT_CONFIG_FLAGS = new Set(["--global", "--system", "--local", "--worktree", "--add", "--replace-all", "--all", "--bool", "--int", "--bool-or-int", "--path", "--expiry-date", "--no-type", "--null", "-z", "--name-only", "--show-origin", "--show-scope", "--includes", "--no-includes", "--fixed-value"]);
const GIT_CONFIG_WITH_VALUE = new Set(["-f", "--file", "--blob", "--type", "-t", "--default", "--comment", "--value"]);
const GIT_START_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose", "--progress", "--no-progress", "-n", "--no-checkout", "--bare", "--mirror", "-l", "--local", "--no-local", "--no-hardlinks", "-s", "--shared", "--dissociate", "--single-branch", "--no-single-branch", "--tags", "--no-tags", "--recurse-submodules", "--recursive", "--shallow-submodules", "--no-shallow-submodules", "--remote-submodules", "--no-remote-submodules", "--sparse", "--reject-shallow", "--no-reject-shallow", "--also-filter-submodules"]);
const GIT_START_WITH_VALUE = new Set(["-b", "--branch", "--initial-branch", "-o", "--origin", "--depth", "--shallow-since", "--shallow-exclude", "--reference", "--reference-if-able", "-j", "--jobs", "--filter", "--separate-git-dir", "--bundle-uri", "--server-option", "--object-format", "--ref-format", "--revision"]);
const GIT_CONFIG_READS = /^(?:--get(?:-all|-regexp|-urlmatch|-color|-colorbool)?|-l|--list|--unset(?:-all)?|--remove-section|get|list|get-color|get-colorbool|unset|remove-section)$/;
const GIT_READS = new Set(["add", "status", "log", "diff", "show", "commit", "rm", "ls-files", "blame", "grep", "check-attr", "check-ignore", "rev-parse"]);
const GIT_WRITES_FILE = /^(?:--p(?:r(?:e(?:f(?:ix?)?)?)?)?|--o(?:u(?:t(?:p(?:ut?)?)?)?)?|-o)(?:=|$)/;

function literalWord(w: string): boolean {
	return !/[$`\\{}*?[]/.test(w);
}

function optionOf(w: string, flags: ReadonlySet<string>, withValue: ReadonlySet<string>): "flag" | "value" | "attached" | "unknown" {
	if (flags.has(w)) return "flag";
	if (withValue.has(w)) return "value";
	const eq = w.indexOf("=");
	if (eq > 0 && (withValue.has(w.slice(0, eq)) || flags.has(w.slice(0, eq)))) return "attached";
	return "unknown";
}

function readGitCall(words: string[], at: number, templateEnv = false): { writes: boolean; reads: boolean } {
	let end = at + 1;
	while (end < words.length && !isGitWord(words[end])) end++;
	let i = at + 1;
	let template = templateEnv;
	for (; i < end && words[i].startsWith("-"); i++) {
		const kind = optionOf(words[i], GIT_GLOBAL_FLAGS, GIT_GLOBAL_WITH_VALUE);
		const pair = words[i] === "-c" || words[i] === "--config-env" ? words[i + 1] ?? "" : /^-c./.test(words[i]) ? words[i].slice(2) : words[i].startsWith("--config-env=") ? words[i].slice(13) : "";
		if (/^init\.templatedir=/i.test(pair)) template = true;
		if (kind === "value") i++;
		else if (kind === "unknown" && !/^-c./.test(words[i])) return { writes: words.slice(i + 1, end).some((w) => w === "config" || w === "init" || w === "clone"), reads: false };
	}
	const sub = words[i] ?? "";
	const rest = words.slice(i + 1, end);
	if (!literalWord(sub)) return { writes: true, reads: false };
	if (sub === "init" || sub === "clone") {
		if (template) return { writes: true, reads: false };
		for (let j = 0; j < rest.length; j++) {
			const w = rest[j];
			if (!w.startsWith("-")) continue;
			const pair = w === "-c" || w === "--config" ? rest[++j] : w.startsWith("--config=") ? w.slice(9) : /^-c./.test(w) ? w.slice(2) : undefined;
			if (pair !== undefined) {
				const eq = pair.indexOf("=");
				if (gitSettingRunsProgram(eq === -1 ? pair : pair.slice(0, eq), eq === -1 ? undefined : pair.slice(eq + 1))) return { writes: true, reads: false };
				continue;
			}
			const kind = optionOf(w, GIT_START_FLAGS, GIT_START_WITH_VALUE);
			if (kind === "unknown") return { writes: true, reads: false };
			if (kind === "value") j++;
		}
		return { writes: false, reads: false };
	}
	if (sub !== "config") return { writes: false, reads: GIT_READS.has(sub) && !rest.some((w) => GIT_WRITES_FILE.test(w)) };
	const positional: string[] = [];
	for (let j = 0; j < rest.length; j++) {
		const w = rest[j];
		if (w === "edit" || w === "rename-section") return { writes: true, reads: false };
		if (GIT_CONFIG_READS.test(w) && positional.length === 0) return { writes: false, reads: true };
		if (!w.startsWith("-")) {
			positional.push(w);
			continue;
		}
		const kind = optionOf(w, GIT_CONFIG_FLAGS, GIT_CONFIG_WITH_VALUE);
		if (kind === "unknown") return { writes: true, reads: false };
		if (kind === "value") j++;
	}
	if (positional[0] === "set") positional.shift();
	const [key] = positional;
	if (key !== undefined && (!literalWord(key) || (positional[1] !== undefined && !literalWord(positional[1]) && (GIT_RUNS_WITH_BANG.test(key.toLowerCase()) || GIT_RUNS_WITH_EXT.test(key.toLowerCase()))))) return { writes: true, reads: false };
	const judgedByValue = key !== undefined && (GIT_RUNS_WITH_BANG.test(key.toLowerCase()) || GIT_RUNS_WITH_EXT.test(key.toLowerCase()));
	return { writes: key !== undefined && gitSettingRunsProgram(key, judgedByValue ? positional[1] : undefined), reads: false };
}

const GIT_SETUP_PATH = /(?<![\w.-])(?:[\w.-]*\.git\/(?:config(?:\.worktree)?|hooks|info\/attributes|modules|worktrees)|\.gitattributes|\.gitconfig|\.config\/git)(?![\w.-])/i;
const GIT_DIR_WORD = /^(?:\.\/)?[\w.-]*\.git\/?$/i;
const GIT_SETUP_READERS = new Set(["cat", "less", "more", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "ls", "stat", "wc", "file", "test", "[", "diff", "cmp", "cd", "echo", "printf"]);

function writesGitSetup(flat: string): boolean {
	for (const sub of flat.split(SUBCOMMANDS)) {
		if (!/git/i.test(sub)) continue;
		const words = sub.trim().split(/\s+/).filter(Boolean).flatMap(gitWords);
		let gitReads = true;
		let sawGit = false;
		const templateEnv = words.some((w) => /^GIT_TEMPLATE_DIR=/.test(w));
		for (let i = 0; i < words.length; i++) {
			if (!isGitWord(words[i])) continue;
			sawGit = true;
			const call = readGitCall(words, i, templateEnv);
			if (call.writes) return true;
			if (!call.reads) gitReads = false;
		}
		const program = (words.find((w) => !BEFORE_PROGRAM.test(w)) ?? "").split("/").pop() ?? "";
		const last = words[words.length - 1] ?? "";
		if (!GIT_SETUP_PATH.test(sub)) {
			if (GIT_DIR_WORD.test(last) && !GIT_SETUP_READERS.has(program) && program !== "git") return true;
			continue;
		}
		if (/[`(]/.test(sub)) return true;
		if (redirectsInto(sub)) return true;
		if (!gitReads || !(GIT_SETUP_READERS.has(program) || (sawGit && program === "git"))) return true;
	}
	return false;
}

function redirectsInto(sub: string): boolean {
	let i = sub.indexOf(">");
	while (i !== -1) {
		let j = i;
		while (sub[j] === ">" || sub[j] === "|") j++;
		while (sub[j] === " " || sub[j] === "\t") j++;
		let k = j;
		while (k < sub.length && !/[\s;&|<>]/.test(sub[k])) k++;
		if (k > j && GIT_SETUP_PATH.test(sub.slice(j, k))) return true;
		i = sub.indexOf(">", Math.max(k, i + 1));
	}
	return false;
}

function expandToolPath(given: string): string | undefined {
	const p = given.replace(UNICODE_SPACES, " ").replace(/^@/, "");
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	if (!/^file:\/\//.test(p)) return p;
	try {
		return fileURLToPath(p);
	} catch {
		return undefined;
	}
}

export function gitSetupPathReason(call: { toolName: string; input?: unknown }, cwd: string | undefined): string | undefined {
	if (call.toolName !== "write" && call.toolName !== "edit") return undefined;
	const given = (call.input as { path?: unknown } | undefined)?.path;
	if (typeof given !== "string" || !given) return undefined;
	const p = expandToolPath(given);
	if (p === undefined) return GIT_SETUP;
	const resolved = path.resolve(cwd ?? "/", p);
	if (resolved.length > PATH_MAX) return undefined;
	const setup = (q: string) => GIT_SETUP_PATH.test(q.split(path.sep).join("/"));
	return setup(resolved) || setup(realpathish(resolved)) ? GIT_SETUP : undefined;
}

function foldsCase(platform: NodeJS.Platform): boolean {
	return platform === "darwin" || platform === "win32";
}

function literal(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function spelt(dir: string, homes: ReadonlySet<string>): string[] {
	const out = [dir];
	for (const h of homes) {
		const rel = path.relative(h, dir);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
		for (const home of ["~", "$HOME", "${HOME}"]) out.push(`${home}/${rel}`);
	}
	return out;
}

function loopsDirSpellings(loopsDir: string, home: string | undefined): { named: string[]; parents: string[]; holders: string[] } {
	const dirs = new Set([path.resolve(loopsDir), realpathish(loopsDir)]);
	const homes = home ? new Set([path.resolve(home), realpathish(home)]) : new Set<string>();
	for (const h of homes) dirs.add(path.join(h, ".pi", "agent", "loops"));
	const named = new Set(["$PI_LOOPS_DIR", "${PI_LOOPS_DIR}", "$PI_CODING_AGENT_DIR/loops", "${PI_CODING_AGENT_DIR}/loops"]);
	const parents = new Set(["$PI_CODING_AGENT_DIR", "${PI_CODING_AGENT_DIR}"]);
	const holders = new Set(parents);
	for (const dir of dirs) {
		for (const s of spelt(dir, homes)) named.add(s);
		const parent = path.dirname(dir);
		if (parent !== path.dirname(parent)) for (const s of spelt(parent, homes)) parents.add(s);
		for (let up = parent; ; up = path.dirname(up)) {
			for (const s of spelt(up, homes)) holders.add(s);
			if (homes.has(up)) for (const s of ["~", "$HOME", "${HOME}"]) holders.add(s);
			if (up === path.dirname(up)) break;
		}
	}
	const socketDir = `pi-loops-${process.getuid?.() ?? "u"}`;
	for (const tmp of new Set([os.tmpdir(), realpathish(os.tmpdir()), "/tmp", "$TMPDIR", "${TMPDIR}"])) named.add(`${tmp}/${socketDir}`);
	return { named: [...named], parents: [...parents], holders: [...holders] };
}

const RECURSIVE_READERS = new Map<string, RegExp | undefined>([
	["grep", /^(?:-[^-]*[rR]|--recursive$|--dereference-recursive$|--directories=recurse$)/],
	["egrep", /^(?:-[^-]*[rR]|--recursive$|--dereference-recursive$|--directories=recurse$)/],
	["fgrep", /^(?:-[^-]*[rR]|--recursive$|--dereference-recursive$|--directories=recurse$)/],
	["rg", undefined],
	["ag", undefined],
	["find", undefined],
	["tar", undefined],
	["rsync", undefined],
	["cp", /^(?:-[^-]*[rRa]|--recursive$|--archive$)/],
	["zip", /^(?:-[^-]*r|--recurse-paths$)/],
]);
const RECURSIVE_READER_NAME = new RegExp(`^(?:${[...RECURSIVE_READERS.keys()].join("|")})$`);

function readsHolderRecursively(text: string, holders: readonly string[], foldCase: boolean): boolean {
	const fold = (s: string) => (foldCase ? s.toLowerCase() : s);
	const held = new Set(holders.map(fold));
	return programRuns(text, undefined, RECURSIVE_READER_NAME).some(({ rest }) => {
		const words = rest.split(/\s+/).filter(Boolean);
		const option = RECURSIVE_READERS.get(words[0]);
		if (option && !words.some((w) => option.test(w))) return false;
		return words.slice(1).some((w) => {
			const run = /(?:^|\/)\.\.?(?:\/|$)|\/\//.test(w) ? path.posix.normalize(w) : w;
			return held.has(fold(run.length > 1 ? run.replace(/\/+$/, "") : run));
		});
	});
}

const INERT = "\u0002";

function inertQuotes(s: string): string {
	return readQuotes(s, (head, q, body) => head + body.replace(q === "'" ? /[~$]/g : /~/g, INERT) + q).out;
}

function pathText(command: string): string {
	const joined = command.replace(/\\\r?\n/g, "");
	const text = !severalLines(command) && quotesAreText(joined, blankQuotedPhrases(joined)) ? inertQuotes(joined) : joined;
	return dequote(text.replace(/\$(?=['"])/g, "")).replace(/["']/g, "");
}

const PATH_RUN = /[^\s;&|<>()`]+/g;

function reachesLoopsDir(text: string, loopsDir: string, home: string | undefined, platform: NodeJS.Platform): boolean {
	const { named, parents, holders } = loopsDirSpellings(loopsDir, home);
	const flags = foldsCase(platform) ? "i" : "";
	const before = "(?<![\\w.~$-])";
	const seg = "[^\\s/;&|<>()`]";
	const names = new RegExp(`${before}(?:${named.map(literal).join("|")})(?![\\w.-])`, flags);
	const near = new RegExp(`${before}(?:${parents.map(literal).join("|")})(?:[*?[{]|/${seg}*[*?[{]|/\\.\\.(?!${seg}))`, flags);
	const normalised = text.replace(PATH_RUN, (run) => (/(?:^|\/)\.\.?(?:\/|$)|\/\//.test(run) ? path.posix.normalize(run) : run));
	return names.test(normalised) || near.test(text) || readsHolderRecursively(text, holders, flags === "i");
}

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const PATH_DEFAULTS_TO_CWD = new Set(["grep", "find", "ls"]);
const UNICODE_SPACES = /[  -   　]/g;

function within(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

const PATH_MAX = 4096;

export function pathToolReason(call: { toolName: string; input?: unknown }, cwd: string | undefined, loopsDir: string, platform: NodeJS.Platform = process.platform, ownJob?: string): string | undefined {
	if (!PATH_TOOLS.has(call.toolName)) return undefined;
	const given = (call.input as { path?: unknown } | undefined)?.path;
	const written = typeof given === "string" && given ? given : PATH_DEFAULTS_TO_CWD.has(call.toolName) ? "." : undefined;
	if (written === undefined) return undefined;
	const p = expandToolPath(written);
	if (p === undefined) return OWN_FILES;
	if (!path.isAbsolute(p) && cwd === undefined) return undefined;
	const fold = foldsCase(platform) ? (s: string) => s.toLowerCase() : (s: string) => s;
	const resolved = cwd === undefined ? path.resolve(p) : path.resolve(cwd, p);
	if (resolved.length > PATH_MAX) return undefined;
	const real = realpathish(resolved);
	const target = fold(real);
	const root = fold(realpathish(loopsDir));
	if (ownJob !== undefined) {
		const notes = realpathish(notesDirOf(loopsDir, ownJob));
		if (notes === path.join(realpathish(loopsDir), "state", ownJob) && within(real, notes)) return undefined;
	}
	return within(target, root) || (call.toolName === "grep" && within(root, target)) ? OWN_FILES : undefined;
}

function expandedVerb(words: string[]): boolean {
	for (let i = 0; i < words.length; i++) {
		if (!PI_LOOPS_NAME.test(words[i])) continue;
		let k = i + 1;
		while (k < words.length && words[k].startsWith("-")) k++;
		if (words[k] === "host") k++;
		if (/^[$`]/.test(words[k] ?? "")) return true;
		i = Math.max(i, k - 1);
	}
	return false;
}

const CHAINS = /[;&|\n\r`$(){}<>]/;

function allows(entry: string, command: string): boolean {
	const a = entry.trim();
	if (!a) return false;
	if (command === a) return true;
	if (!command.startsWith(`${a}/`)) return false;
	const rest = command.slice(a.length);
	return !rest.includes("..") && !/\s/.test(rest) && !CHAINS.test(rest);
}

function dequote(command: string): string {
	return command.replace(/''|""/g, "").replace(/\\(?=[a-zA-Z])/g, "");
}

function normalizeOperand(token: string, home: string | undefined): string {
	let t = token.trim();
	if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) t = t.slice(1, -1);
	if (!home) return t;
	t = t.replace(/\$\{HOME\}|\$HOME/g, home);
	if (t === "~") return home;
	if (t.startsWith("~/")) return home + t.slice(1);
	return t;
}

const RECURSIVE = /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/;
const FORCE = /^(-[a-zA-Z]*f[a-zA-Z]*|--force)$/;

function rmRecursiveForceOnDangerousTarget(command: string, home: string | undefined): string | undefined {
	for (const cluster of command.split(/;|&&|\|\||\||\n|`|\$\(|\)/)) {
		const tokens = cluster.trim().split(/\s+/).filter(Boolean);
		const rmAt = tokens.findIndex((t) => t === "rm" || t.endsWith("/rm"));
		if (rmAt < 0) continue;
		const args = tokens.slice(rmAt + 1);
		let recursive = false;
		let force = false;
		for (const a of args) {
			if (RECURSIVE.test(a)) recursive = true;
			if (FORCE.test(a)) force = true;
		}
		if (!recursive || !force) continue;
		for (const a of args) {
			if (a.startsWith("-")) continue;
			const target = normalizeOperand(a, home);
			if (target === "/") return "rm recursive+force on /";
			if (home && (target === home || target.startsWith(`${home}/`) || target === "~" || target.startsWith("~/"))) return "rm recursive+force on $HOME or ~";
			if (target.startsWith("/")) return "rm recursive+force on absolute path";
			if (/[$`]/.test(target)) return "rm recursive+force on an unresolved target";
		}
	}
	return undefined;
}

export function dangerousCommandReason(command: string, home: string = process.env.HOME || os.homedir(), allow: readonly string[] = [], loopsDir?: string, platform: NodeJS.Platform = process.platform, context: "gate" | "tool-call" = "gate"): string | undefined {
	if (!command) return undefined;
	const flat = flatCommand(command);
	const humanOnly = answersForPerson(piLoopsPrograms(flat)) || runsPi(flat);
	if (context === "tool-call" && humanOnly) return HUMAN_ONLY;
	const trimmed = command.trim();
	if (allow.some((a) => allows(a, trimmed))) return undefined;
	const scanned = dequote(command);
	for (const [label, re] of PATTERNS) if (typeof re === "function" ? re(scanned, command) : re.test(scanned)) return label;
	if (stopsPiLoops(flat)) return PI_LOOPS_STOP;
	if (humanOnly) return HUMAN_ONLY;
	if (piLoopsWordRewritten(flat)) return REWRITTEN;
	if (loopsDir !== undefined && reachesLoopsDir(pathText(command), loopsDir, home || undefined, platform)) return OWN_FILES;
	if (writesGitSetup(flat)) return GIT_SETUP;
	const rm = rmRecursiveForceOnDangerousTarget(scanned, home || undefined);
	if (rm || quoteLeftOpen(command)) return rm ?? UNREADABLE;
	const bashOnly = context === "tool-call" ? bashOnlySyntax(command) : undefined;
	return bashOnly ? bashOnlyReason(bashOnly) : undefined;
}
