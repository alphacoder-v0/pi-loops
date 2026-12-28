/**
 * Recipes: a packaged way of running a project on loops (`CONTEXT.md` has the vocabulary,
 * `docs/design.md` §15–18 the decisions).
 *
 * Everything `/recipe` decides is here, as functions that take state and return the change; the
 * command handler in `pi-loops.ts` reads arguments, asks the person, writes the store and prints.
 * Nothing in this module touches `jobs.json` or the UI. The one rule that matters most: a
 * manifest's `[[job]]` is checked by building the `/cron add` line it stands for and handing that
 * to `parseAddArgs` — the same parser, the same refusals — so a recipe can never create a job a
 * person could not have typed.
 */
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { comparisonSpec } from "./file-spec.ts";
import { fileURLToPath } from "node:url";
import { parseAddArgs, type AddArgs } from "./args.ts";
import { gateCommandWhy } from "./gate.ts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.ts";
import { computeNext, formatSchedule, stamp } from "./schedule.ts";
import { PI_LOOPS_VERSION as VERSION } from "./version.ts";
import { errorText } from "./error-text.ts";
import { plural } from "./plural.ts";

export const AUTONOMY_LEVELS = ["report", "propose", "act"] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export interface RecipeJob {
	name: string;
	/** The schedule text exactly as `/cron add` would take it. */
	schedule: string;
	/** The playbook this job's runs read, relative to the recipe directory. */
	playbook: string;
	/** Optional `/cron add` flags. Absent = the flag is not passed. */
	verify?: boolean;
	timeout?: string;
	thinking?: string;
	tools?: string[];
	/** Prompt override; the default is the pointer sentence built by `promptFor`. */
	prompt?: string;
	/** The loop's gate (`--gate`, design 3.3): one command looked at before each run; no model call while it prints the same. */
	gate?: string;
}

export interface RecipeManifest {
	name: string;
	summary: string;
	/** One sentence of at most twelve words: what the loop does, as a starter card shows it. */
	line?: string;
	starterOrder?: number;
	needsTracker: boolean;
	levels: AutonomyLevel[];
	/**
	 * Where the recipe sits in `/recipe list`: a `starter` reads and files findings and is the
	 * one to install first; an `advanced` one writes somewhere — a worktree, a pull request, a
	 * tracker — and wants the playbooks read before the level question is answered.
	 */
	tier: RecipeTier;
	/** One sentence each, for `/recipe show`: the situations this recipe is for. */
	usefulWhen: string[];
	/** What the project must have for a run to work, checked before the install (`PREFLIGHT_CHECKS`). */
	needs: PreflightCheck[];
	/** The same, for `propose` and `act` — the levels whose runs push, open pull requests, or write. */
	needsPropose: PreflightCheck[];
	/** A script run once per project, with confirmation, before the jobs exist. */
	setup?: string;
	/** Files copied beside the playbooks (templates a playbook tells the run to create from). */
	files: string[];
	budgetHintUsd?: number;
	jobs: RecipeJob[];
}

export interface Recipe {
	manifest: RecipeManifest;
	/** Absolute path of the directory `recipe.toml` was read from. */
	dir: string;
}

/** What `/recipe add` leaves beside the playbooks so `list`, `remove` and `update` know what happened. */
export interface InstallRecord {
	recipe: string;
	/** The pi-loops version whose packaged files were installed. */
	version: string;
	level: AutonomyLevel;
	installedAt: string;
	/** Relative names of every file written (playbooks and extra files), for `update`. */
	files: string[];
	/** Where the files came from: a packaged recipe by name, or a path. */
	source: string;
}

/**
 * The checks a manifest may ask for before the install (`needs`, `needs_propose`). Each is one
 * deterministic look at the project — a command on the PATH, a file, a remote — and none blocks:
 * the point is that "the first sign of credentials that do not work should not be an empty inbox
 * tomorrow morning" (README), so the confirmation says it tonight instead.
 */
export const PREFLIGHT_CHECKS = ["gh", "git-remote", "ci-workflows", "lockfile", "tracker-github"] as const;
export type PreflightCheck = (typeof PREFLIGHT_CHECKS)[number];

export const RECIPE_TIERS = ["starter", "advanced"] as const;
export type RecipeTier = (typeof RECIPE_TIERS)[number];
/**
 * Who owns the loops an install creates. pi writes a conversation's session file only once it holds
 * a user or assistant message, and `/recipe add` is neither (a starter's Add in a new page
 * conversation is the usual case): a loop named after that conversation would name one that never
 * exists. Such an install's loops belong to the project instead, with no creating conversation.
 */
export function installScope(sessionFile: string | undefined, exists: (p: string) => boolean = fs.existsSync): { projectOwned?: true } {
	return sessionFile && exists(sessionFile) ? {} : { projectOwned: true };
}

/** How many starters an empty project is offered. */
export const STARTERS_SHOWN = 3;

/** A starter as the page offers it: `Add` installs it with `--level report`, so it reads only. */
export interface Starter {
	name: string;
	summary: string;
	/** The card's one line: the manifest's `line`, or its summary when it has none. */
	line: string;
	readsOnly: boolean;
	needsTracker: boolean;
}

/** Report starters appear in manifest order, then by name. */
export function starters(recipes: readonly Recipe[]): Starter[] {
	const rank = (m: RecipeManifest) => m.starterOrder ?? Infinity;
	return recipes
		.map((r) => r.manifest)
		.filter((m) => m.tier === "starter" && m.levels.includes("report"))
		.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
		.slice(0, STARTERS_SHOWN)
		.map((m) => ({ name: m.name, summary: m.summary, line: m.line ?? m.summary, readsOnly: true, needsTracker: m.needsTracker }));
}

export const MANIFEST_FILE = "recipe.toml";
export const RECORD_FILE = ".recipe.json";
/** Where a recipe's files land in a project, relative to the project root. */
export const INSTALL_ROOT = path.join(".agents", "skills");
/** A setup script longer than this cannot be shown whole in a confirmation, so it is not run at all. */
export const MAX_SETUP_SHOWN = 6000;

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** A packaged recipe name, and the only thing `/recipe update|remove <name>` accept as a name. */
export function isRecipeName(s: string): boolean {
	return NAME_RE.test(s);
}


function str(t: TomlTable, key: string, where: string): string | undefined {
	const v = t[key];
	if (v === undefined) return undefined;
	if (typeof v !== "string") throw new Error(`${where}: ${key} must be a string`);
	return v;
}
function requireStr(t: TomlTable, key: string, where: string): string {
	const v = str(t, key, where);
	if (v === undefined || !v.trim()) throw new Error(`${where}: ${key} is required`);
	return v;
}
function bool(t: TomlTable, key: string, where: string): boolean | undefined {
	const v = t[key];
	if (v === undefined) return undefined;
	if (typeof v !== "boolean") throw new Error(`${where}: ${key} must be true or false`);
	return v;
}
function strList(t: TomlTable, key: string, where: string): string[] | undefined {
	const v = t[key];
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || !v.every((x: TomlValue) => typeof x === "string")) throw new Error(`${where}: ${key} must be a list of strings`);
	return v as string[];
}

/** The keys a table carries beyond the ones the manifest knows, refused as the typo they almost always are: a misspelled optional key is not a smaller recipe, it is a different one the author never hears about. */
function unknownKeys(t: TomlTable, known: string[], where: string): void {
	const extra = Object.keys(t).filter((k) => !known.includes(k));
	if (extra.length) throw new Error(`${where}: unknown key ${extra.map((k) => `"${k}"`).join(", ")} (keys are ${known.join(", ")})`);
}

const MANIFEST_KEYS = [
	"name", "summary", "line", "tier", "starter_order", "useful_when", "needs_tracker", "levels",
	"needs", "needs_propose", "budget_hint_usd", "setup", "files", "job",
];
const JOB_KEYS = ["name", "schedule", "playbook", "verify", "timeout", "thinking", "tools", "prompt", "gate"];

/** The sentence a recipe job's prompt is, unless the manifest says otherwise. */
export function promptFor(job: RecipeJob, installDir: string): string {
	return job.prompt ?? `Read ${path.join(installDir, job.playbook)} and do what it says for this repository.`;
}

/**
 * The `/cron add` line a recipe job stands for. Building the text and parsing it back is not
 * indirection for its own sake: it is what makes "a recipe can only do what a person could type"
 * true, and it is the line `/recipe add` shows before asking for a yes.
 */
export function addLineFor(job: RecipeJob, installDir: string): string {
	const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
	const parts = ["--stateful", "--name", q(job.name)];
	if (job.verify) parts.push("--verify");
	if (job.timeout) parts.push("--timeout", q(job.timeout));
	if (job.thinking) parts.push("--thinking", q(job.thinking));
	if (job.tools?.length) parts.push("--tools", q(job.tools.join(",")));
	// Keep each field whole even when the prompt starts with a time.
	const quote = (s: string) => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
	if (job.gate !== undefined) parts.push("--gate", quote(job.gate));
	parts.push(quote(job.schedule), promptFor(job, installDir));
	return parts.join(" ");
}

/** The arguments `/cron add` would have parsed from that line; throws exactly what it would. */
export function addArgsFor(job: RecipeJob, installDir: string, now: number = Date.now()): AddArgs {
	return parseAddArgs(addLineFor(job, installDir), now);
}

function manifestLevels(doc: TomlTable, where: string): AutonomyLevel[] {
	const levelsRaw = strList(doc, "levels", where);
	if (!levelsRaw?.length) throw new Error(`${where}: levels must list at least one of ${AUTONOMY_LEVELS.join(", ")}`);
	const levels: AutonomyLevel[] = [];
	for (const l of levelsRaw) {
		if (!(AUTONOMY_LEVELS as readonly string[]).includes(l)) throw new Error(`${where}: unknown level "${l}" (levels are ${AUTONOMY_LEVELS.join(", ")})`);
		levels.push(l as AutonomyLevel);
	}
	// Declared order is not trusted: the wizard defaults to the lowest, and "lowest" is a fact
	// about the vocabulary, not about how someone typed the list.
	levels.sort((a, b) => AUTONOMY_LEVELS.indexOf(a) - AUTONOMY_LEVELS.indexOf(b));
	return levels;
}

function manifestSetupFiles(doc: TomlTable, where: string): { setup?: string; files: string[] } {
	const setup = str(doc, "setup", where);
	if (setup !== undefined && !safeRelative(setup)) throw new Error(`${where}: setup must be a file inside the recipe directory`);
	const files = strList(doc, "files", where) ?? [];
	for (const f of files) if (!safeRelative(f)) throw new Error(`${where}: files entry "${f}" must be inside the recipe directory`);
	return { ...(setup === undefined ? {} : { setup }), files };
}

function manifestBudget(doc: TomlTable, where: string): number | undefined {
	const budget = doc.budget_hint_usd;
	if (budget !== undefined && (typeof budget !== "number" || budget < 0)) throw new Error(`${where}: budget_hint_usd must be a non-negative number`);
	return budget as number | undefined;
}

function starterOrderOf(doc: TomlTable, where: string): number | undefined {
	const rank = doc.starter_order;
	if (rank === undefined) return undefined;
	if (typeof rank !== "number" || !Number.isSafeInteger(rank) || rank < 1) {
		throw new Error(`${where}: starter_order must be a positive integer`);
	}
	return rank;
}

function manifestTier(doc: TomlTable, where: string): RecipeTier {
	const tierRaw = str(doc, "tier", where) ?? "advanced";
	if (!(RECIPE_TIERS as readonly string[]).includes(tierRaw)) throw new Error(`${where}: tier must be ${RECIPE_TIERS.join(" or ")} (got "${tierRaw}")`);
	return tierRaw as RecipeTier;
}

function manifestChecks(doc: TomlTable, key: string, where: string): PreflightCheck[] {
	const out: PreflightCheck[] = [];
	for (const c of strList(doc, key, where) ?? []) {
		if (!(PREFLIGHT_CHECKS as readonly string[]).includes(c)) throw new Error(`${where}: ${key} entry "${c}" is not a check (checks are ${PREFLIGHT_CHECKS.join(", ")})`);
		if (!out.includes(c as PreflightCheck)) out.push(c as PreflightCheck);
	}
	return out;
}

function manifestJobShape(raw: TomlValue, i: number, where: string, seen: Set<string>): { job: RecipeJob; jw: string } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${where}: [[job]] #${i + 1} is not a table`);
	const t = raw as TomlTable;
	const jw = `${where} [[job]] #${i + 1}`;
	unknownKeys(t, JOB_KEYS, jw);
	const job: RecipeJob = {
		name: requireStr(t, "name", jw),
		schedule: requireStr(t, "schedule", jw),
		playbook: requireStr(t, "playbook", jw),
		verify: bool(t, "verify", jw),
		timeout: str(t, "timeout", jw),
		thinking: str(t, "thinking", jw),
		tools: strList(t, "tools", jw),
		prompt: str(t, "prompt", jw),
		gate: str(t, "gate", jw),
	};
	if (seen.has(job.name)) throw new Error(`${jw}: job name "${job.name}" is used twice`);
	seen.add(job.name);
	if (!safeRelative(job.playbook) || !job.playbook.endsWith(".md")) throw new Error(`${jw}: playbook must be a .md file inside the recipe directory`);
	return { job, jw };
}

// The one validation that matters: what /cron add would say.
function validateManifestJob(job: RecipeJob, jw: string, recipeName: string, opts: { now?: number }): void {
	try {
		const parsed = addArgsFor(job, path.join(INSTALL_ROOT, recipeName), opts.now);
		comparisonSpec({ ...parsed, recipe: recipeName });
		if (parsed.schedule.kind === "once") throw new Error("a recipe job must recur (`in`/`at` schedules fire once and are then removed)");
		// What createLoopJob refuses at creation, refused here, so a manifest is bad before it is installed.
		const t = opts.now ?? Date.now();
		if (parsed.schedule.kind === "cron" && computeNext({ schedule: parsed.schedule, createdAt: t }, t) === undefined) throw new Error(`${formatSchedule(parsed.schedule)} has no next run`);
		const gateWhy = parsed.gate === undefined ? undefined : gateCommandWhy(parsed.gate);
		if (gateWhy) throw new Error(gateWhy);
	} catch (e) {
		throw new Error(`${jw} (${job.name}): ${errorText(e)}`);
	}
}

function manifestJobs(doc: TomlTable, where: string, recipeName: string, opts: { now?: number }): RecipeJob[] {
	const jobsRaw = doc.job;
	if (!Array.isArray(jobsRaw) || jobsRaw.length === 0) throw new Error(`${where}: at least one [[job]] is required`);
	const jobs: RecipeJob[] = [];
	const seen = new Set<string>();
	for (const [i, raw] of jobsRaw.entries()) {
		const { job, jw } = manifestJobShape(raw, i, where, seen);
		validateManifestJob(job, jw, recipeName, opts);
		jobs.push(job);
	}
	return jobs;
}

export function parseManifest(text: string, opts: { now?: number } = {}): RecipeManifest {
	const doc = parseToml(text);
	const where = MANIFEST_FILE;
	unknownKeys(doc, MANIFEST_KEYS, where);
	const name = requireStr(doc, "name", where);
	if (!NAME_RE.test(name)) throw new Error(`${where}: name must be lowercase letters, digits and dashes (got "${name}")`);
	const summary = requireStr(doc, "summary", where);
	const line = str(doc, "line", where);
	const levels = manifestLevels(doc, where);
	const { setup, files } = manifestSetupFiles(doc, where);
	const budget = manifestBudget(doc, where);
	const tier = manifestTier(doc, where);
	const usefulWhen = strList(doc, "useful_when", where) ?? [];
	const needs = manifestChecks(doc, "needs", where);
	const needsPropose = manifestChecks(doc, "needs_propose", where);
	const jobs = manifestJobs(doc, where, name, opts);
	return {
		name, summary, line, needsTracker: bool(doc, "needs_tracker", where) ?? false, levels, tier,
		...(doc.starter_order === undefined ? {} : { starterOrder: starterOrderOf(doc, where) }),
		usefulWhen, needs, needsPropose, setup, files, budgetHintUsd: budget, jobs,
	};
}

/** Relative, inside the directory, and a single file: no `..`, no absolute path, no trailing slash. */
function safeRelative(p: string): boolean {
	if (!p || path.isAbsolute(p) || p.endsWith("/")) return false;
	const norm = path.posix.normalize(p);
	return !norm.startsWith("../") && norm !== ".." && !norm.startsWith("/");
}

/** `/recipe add <ref> [--level <l>]` and `pi-loops recipe add`: which word is the recipe, which the level. */
export function parseAddWords(words: string[]): { ref?: string; level?: string } {
	let ref: string | undefined;
	let level: string | undefined;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (w === "--level") {
			level = words[++i];
			continue;
		}
		if (w.startsWith("--level=")) {
			level = w.slice("--level=".length);
			continue;
		}
		if (!w.startsWith("--") && ref === undefined) ref = w;
	}
	return { ref, level };
}


/** The recipes shipped with this package. */
export function packagedRecipesDir(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "recipes");
}

export function loadRecipe(dir: string, now?: number): Recipe {
	const file = path.join(dir, MANIFEST_FILE);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		throw new Error(`no ${MANIFEST_FILE} in ${dir}`);
	}
	const manifest = parseManifest(text, { now });
	for (const f of playbookFiles(manifest)) {
		if (!fs.existsSync(path.join(dir, f))) throw new Error(`${manifest.name}: ${f} is named in ${MANIFEST_FILE} but is not in ${dir}`);
	}
	if (manifest.setup && !fs.existsSync(path.join(dir, manifest.setup))) throw new Error(`${manifest.name}: setup script ${manifest.setup} is not in ${dir}`);
	return { manifest, dir: path.resolve(dir) };
}

/** Every file `install` writes: each job's playbook once, then the extra files. */
export function playbookFiles(manifest: RecipeManifest): string[] {
	const out: string[] = [];
	for (const j of manifest.jobs) if (!out.includes(j.playbook)) out.push(j.playbook);
	for (const f of manifest.files) if (!out.includes(f)) out.push(f);
	return out;
}

/**
 * `/recipe add <ref>`: a name is looked up among the packaged recipes; anything with a slash or
 * a dot is a directory. A directory is taken as typed (relative to `cwd`), never searched for.
 */
export function resolveRecipeRef(ref: string, opts: { packaged?: string; cwd: string }): { dir: string; source: string } {
	const packaged = opts.packaged ?? packagedRecipesDir();
	if (NAME_RE.test(ref)) {
		const dir = path.join(packaged, ref);
		if (fs.existsSync(path.join(dir, MANIFEST_FILE))) return { dir, source: ref };
		const known = listRecipes(packaged).map((r) => r.manifest.name);
		throw new Error(`no packaged recipe named "${ref}"${known.length ? ` (have: ${known.join(", ")})` : ""}; a directory works too: /recipe add ./path/to/recipe`);
	}
	const dir = path.resolve(opts.cwd, ref);
	if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) throw new Error(`no ${MANIFEST_FILE} in ${dir}`);
	return { dir, source: dir };
}

export function listRecipes(packaged: string = packagedRecipesDir()): Recipe[] {
	let names: string[];
	try {
		names = fs.readdirSync(packaged).filter((n) => !n.startsWith("_") && !n.startsWith("."));
	} catch {
		return [];
	}
	const out: Recipe[] = [];
	for (const n of names.sort()) {
		const dir = path.join(packaged, n);
		if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) continue;
		out.push(loadRecipe(dir));
	}
	return out;
}


// Spaces and tabs only: `\s` would swallow the newlines after the line and drag the next line up.
const LEVEL_LINE = /^Autonomy:[ \t]*(\S+)[ \t]*$/m;

/**
 * The installed level is the first line of the playbook body: `Autonomy: propose`. Text the
 * model reads and a person edits; the wizard writes it, and `update` keeps it.
 */
export function setLevelLine(text: string, level: AutonomyLevel): string {
	if (LEVEL_LINE.test(text)) return text.replace(LEVEL_LINE, `Autonomy: ${level}`);
	// No line yet: after the frontmatter if there is one, else at the top.
	const fm = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
	if (fm) return `${fm[0]}\nAutonomy: ${level}\n${text.slice(fm[0].length).replace(/^\r?\n/, "")}`;
	return `Autonomy: ${level}\n\n${text}`;
}

export function readLevelLine(text: string): AutonomyLevel | undefined {
	const m = text.match(LEVEL_LINE);
	const l = m?.[1];
	return l && (AUTONOMY_LEVELS as readonly string[]).includes(l) ? (l as AutonomyLevel) : undefined;
}

/**
 * What a playbook forbids, for `/recipe show` and the install confirmation: the non-empty lines
 * under every `## Never…` heading (`## Never`, `## Never bump`), up to the next `## ` heading.
 * The section is the packaged recipes' convention for the safety envelope of a run, and the one
 * place a person can read it before the playbook is installed and followed unattended.
 */
export function neverSection(text: string): string[] {
	const out: string[] = [];
	let inside = false;
	for (const line of text.split("\n")) {
		if (/^## /.test(line)) {
			inside = /^## Never\b/.test(line);
			continue;
		}
		if (inside && line.trim()) out.push(line.trimEnd());
	}
	return out;
}


/**
 * Which checks apply to an install of `manifest` at `level`: the declared ones, `needs_propose`
 * above `report`, and — for a recipe that reads the tracker — `gh` when the tracker description
 * uses it. That last rule is what keeps a local Markdown tracker out of it: its description has
 * no `gh` in it, so nothing is asked for that the project was never going to use. Returned in
 * `PREFLIGHT_CHECKS` order, each once.
 */
export function preflightChecks(manifest: RecipeManifest, level: AutonomyLevel, trackerText: string | undefined): PreflightCheck[] {
	const wanted = new Set<PreflightCheck>(manifest.needs);
	if (level !== "report") for (const c of manifest.needsPropose) wanted.add(c);
	if (manifest.needsTracker && trackerText && /\bgh\b/.test(trackerText)) wanted.add("gh");
	return PREFLIGHT_CHECKS.filter((c) => wanted.has(c));
}

export interface PreflightLine {
	check: PreflightCheck;
	/** true = there; false = not there; undefined = could not tell (a timeout, an unreadable file). */
	ok: boolean | undefined;
	/** What was found, and for a miss what it means for the runs. */
	detail: string;
}

const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "go.sum", "Gemfile.lock", "composer.lock"];

type PreflightRun = (file: string, args: string[]) => Promise<{ code: number | "missing" | "timeout"; out: string }>;

async function checkGh(run: PreflightRun): Promise<PreflightLine> {
	const r = await run("gh", ["auth", "status"]);
	if (r.code === 0) return { check: "gh", ok: true, detail: "gh: logged in" };
	if (r.code === "missing") return { check: "gh", ok: false, detail: "gh: not on the PATH — install the GitHub CLI and run `gh auth login`; runs that use it fail until then" };
	if (r.code === "timeout") return { check: "gh", ok: undefined, detail: "gh: could not check (`gh auth status` took more than 10s)" };
	return { check: "gh", ok: false, detail: "gh: not logged in — run `gh auth login`; runs that use it fail until then" };
}

async function checkGitRemote(run: PreflightRun): Promise<PreflightLine> {
	const r = await run("git", ["remote", "get-url", "origin"]);
	if (r.code === 0) return { check: "git-remote", ok: true, detail: `git remote: origin is ${r.out.trim().replace(/(:\/\/)[^/@\s]+@/, "$1")}` };
	if (r.code === "missing") return { check: "git-remote", ok: undefined, detail: "git remote: could not check (git is not on the PATH)" };
	if (r.code === "timeout") return { check: "git-remote", ok: undefined, detail: "git remote: could not check (git took more than 10s)" };
	return { check: "git-remote", ok: false, detail: "git remote: no origin — runs that fetch from it, push to it or open pull requests fail" };
}

function checkCiWorkflows(project: string): PreflightLine {
	let names: string[];
	try {
		names = fs.readdirSync(path.join(project, ".github", "workflows")).filter((n) => /\.ya?ml$/.test(n));
	} catch {
		names = [];
	}
	return names.length ? { check: "ci-workflows", ok: true, detail: `CI workflows: ${names.length} under .github/workflows` } : { check: "ci-workflows", ok: false, detail: "CI workflows: none under .github/workflows — runs that read the default branch's checks find no runs" };
}

function checkLockfile(project: string): PreflightLine {
	const found = LOCKFILES.find((f) => fs.existsSync(path.join(project, f)));
	return found ? { check: "lockfile", ok: true, detail: `lockfile: ${found}` } : { check: "lockfile", ok: false, detail: "lockfile: none found — the audit and outdated commands need one to name the package manager" };
}

function checkTrackerGithub(project: string): PreflightLine {
	let text: string | undefined;
	try {
		text = fs.readFileSync(path.join(project, TRACKER_FILE), "utf8");
	} catch {
		text = undefined;
	}
	if (text === undefined) return { check: "tracker-github", ok: false, detail: `tracker: ${TRACKER_FILE} is missing` };
	if (/\bgh\b/.test(text)) return { check: "tracker-github", ok: true, detail: "tracker: GitHub" };
	return { check: "tracker-github", ok: false, detail: "tracker: local Markdown, which has no pull requests — this recipe has nothing to watch" };
}

/**
 * Runs the checks against `project`. Never throws: a check that cannot run says so in its line.
 * The commands run off the turn (`gh auth status` reaches the network), so a slow one holds the
 * confirmation, not the whole window.
 */
export async function runPreflight(checks: PreflightCheck[], project: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<PreflightLine[]> {
	const env = opts.env ?? process.env;
	const run: PreflightRun = (file, args) =>
		new Promise((resolve) => {
			execFile(file, args, { cwd: project, env, encoding: "utf8", timeout: 10_000, windowsHide: true }, (err: any, stdout, stderr) => {
				if (!err) return resolve({ code: 0, out: String(stdout) });
				if (err.code === "ENOENT") return resolve({ code: "missing", out: "" });
				if (err.killed || err.code === "ETIMEDOUT") return resolve({ code: "timeout", out: "" });
				resolve({ code: typeof err.code === "number" ? err.code : 1, out: `${stdout ?? ""}${stderr ?? ""}` });
			});
		});
	const lines: PreflightLine[] = [];
	for (const check of checks) {
		switch (check) {
			case "gh":
				lines.push(await checkGh(run));
				break;
			case "git-remote":
				lines.push(await checkGitRemote(run));
				break;
			case "ci-workflows":
				lines.push(checkCiWorkflows(project));
				break;
			case "lockfile":
				lines.push(checkLockfile(project));
				break;
			case "tracker-github":
				lines.push(checkTrackerGithub(project));
				break;
		}
	}
	return lines;
}

/** The lines the confirmation and `show` print: one per check, or one line when every check passed. */
export function renderPreflight(lines: PreflightLine[]): string[] {
	if (!lines.length) return [];
	if (lines.every((l) => l.ok)) return ["  all checks pass"];
	return lines.map((l) => `  ${l.ok ? "✓" : l.ok === false ? "✗" : "?"} ${l.detail}`);
}


export interface InstallPlan {
	/** Absolute path the files go to. */
	targetDir: string;
	/** Files that would be written, relative to targetDir. */
	files: string[];
	/** Files at targetDir that already exist and differ from what would be written. */
	changed: string[];
	/** The `/cron add` line per job, with the project-relative playbook path. */
	addLines: string[];
	record?: InstallRecord;
}

export function installDirFor(projectDir: string, recipeName: string): string {
	return path.join(projectDir, INSTALL_ROOT, recipeName);
}

/** What would be written and created, computed without writing anything. */
export function planInstall(recipe: Recipe, projectDir: string, level: AutonomyLevel): InstallPlan {
	const targetDir = installDirFor(projectDir, recipe.manifest.name);
	const files = playbookFiles(recipe.manifest);
	const changed: string[] = [];
	for (const f of files) {
		const dest = path.join(targetDir, f);
		if (fs.existsSync(dest) && editedBeyondLevel(fs.readFileSync(dest, "utf8"), renderFile(recipe, f, level), level, isPlaybook(recipe, f)) && !untouchedCopy(targetDir, f, fs.readFileSync(dest, "utf8"), level, isPlaybook(recipe, f))) changed.push(f);
	}
	const rel = path.join(INSTALL_ROOT, recipe.manifest.name);
	return { targetDir, files, changed, addLines: recipe.manifest.jobs.map((j) => addLineFor(j, rel)), record: readRecord(targetDir) };
}

/** The packaged file as it is installed: playbooks get the level line, other files are copied as they are. */
function renderFile(recipe: Recipe, f: string, level: AutonomyLevel): string {
	const text = fs.readFileSync(path.join(recipe.dir, f), "utf8");
	return isPlaybook(recipe, f) ? setLevelLine(text, level) : text;
}

/**
 * Does the installed copy differ from what would be written, other than in the level line? The
 * level line is the wizard's, not the person's: reinstalling at another level is not an edit.
 */
function editedBeyondLevel(existing: string, rendered: string, level: AutonomyLevel, isPlaybook: boolean): boolean {
	return (isPlaybook ? setLevelLine(existing, level) : existing) !== rendered;
}

function isPlaybook(recipe: Recipe, f: string): boolean {
	return f.endsWith(".md") && recipe.manifest.jobs.some((j) => j.playbook === f);
}

/** The untouched copy `update` merges against: under `.orig/`, so `cp -r` of a subdirectory carries no debris. */
function origPath(targetDir: string, f: string): string {
	const p = path.join(targetDir, ".orig", f);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	return p;
}

/**
 * Refuse to write through a symlink. `.agents/skills/` is a committed directory in many
 * repositories, so a clone can ship `.agents/skills/<name>` — or one of the files inside — as a
 * link to anywhere; every write here must land inside the project's own tree.
 */
function refuseSymlinks(projectDir: string, targetDir: string, files: string[]): void {
	const root = fs.realpathSync(projectDir);
	const check = (p: string) => {
		try {
			if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`${p} is a symbolic link; refusing to write through it`);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
			throw e;
		}
	};
	// Every existing ancestor from the project down to the install directory, then every destination.
	const rel = path.relative(projectDir, targetDir).split(path.sep);
	for (let i = 1; i <= rel.length; i++) check(path.join(projectDir, ...rel.slice(0, i)));
	check(path.join(targetDir, ".orig"));
	check(path.join(targetDir, RECORD_FILE));
	for (const file of files) {
		const parts = file.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const prefix = parts.slice(0, i);
			check(path.join(targetDir, ...prefix));
			check(path.join(targetDir, ".orig", ...prefix));
		}
	}
	if (fs.existsSync(targetDir)) {
		const real = fs.realpathSync(targetDir);
		if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`${targetDir} resolves outside the project (${real}); refusing to write there`);
	}
}

/**
 * The installed copy is exactly what the install wrote, other than the level line: the person never
 * touched it, so a difference from what would be written now is the source's, not theirs — a person
 * iterating on their own recipe expects re-`add` to land the edit, as a copy they never touched is
 * replaced silently in an update merge. No untouched copy, no proof: a file installed by hand is
 * kept, as the update names it.
 */
function untouchedCopy(targetDir: string, f: string, existing: string, level: AutonomyLevel, playbook: boolean): boolean {
	const orig = origPath(targetDir, f);
	if (!fs.existsSync(orig)) return false;
	return !editedBeyondLevel(existing, fs.readFileSync(orig, "utf8"), level, playbook);
}

/** The copy is the person's own edit, kept: only the level line moves, in it and in the merge base. */
function keptAsEdited(recipe: Recipe, targetDir: string, f: string, level: AutonomyLevel, overwrite: boolean, content: string): boolean {
	const dest = path.join(targetDir, f);
	if (overwrite || !fs.existsSync(dest)) return false;
	const existing = fs.readFileSync(dest, "utf8");
	if (!editedBeyondLevel(existing, content, level, isPlaybook(recipe, f))) return false;
	if (untouchedCopy(targetDir, f, existing, level, isPlaybook(recipe, f))) return false;
	if (!isPlaybook(recipe, f)) return true;
	const relevelled = setLevelLine(existing, level);
	if (relevelled !== existing) fs.writeFileSync(dest, relevelled);
	const orig = origPath(targetDir, f);
	if (fs.existsSync(orig)) fs.writeFileSync(orig, setLevelLine(fs.readFileSync(orig, "utf8"), level));
	return true;
}

/** One playbook file installed, or kept as edited: the level line is the wizard's, so it still
 * moves, in the copy and in the base the next update merges against. */
function installFile(recipe: Recipe, targetDir: string, f: string, level: AutonomyLevel, overwrite: boolean): void {
	const dest = path.join(targetDir, f);
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const content = renderFile(recipe, f, level);
	if (keptAsEdited(recipe, targetDir, f, level, overwrite, content)) return;
	fs.writeFileSync(dest, content);
	fs.writeFileSync(origPath(targetDir, f), content);
}

/**
 * Write the files and the untouched copies `update` merges against. Existing files are
 * overwritten only when `overwrite` says so — `planInstall().changed` is what the wizard shows
 * before asking.
 */
export function installFiles(recipe: Recipe, projectDir: string, level: AutonomyLevel, opts: { overwrite: boolean; source: string }): InstallRecord {
	const targetDir = installDirFor(projectDir, recipe.manifest.name);
	const files = playbookFiles(recipe.manifest);
	refuseSymlinks(projectDir, targetDir, [...files, ...(recipe.manifest.setup ? [recipe.manifest.setup] : [])]);
	fs.mkdirSync(targetDir, { recursive: true });
	for (const f of files) installFile(recipe, targetDir, f, level, opts.overwrite);
	if (recipe.manifest.setup) {
		// The setup script is copied too, so what ran is what is there to read afterwards — and its
		// untouched copy is kept the way a playbook's is, so `--purge` can tell an edit from the original.
		const dest = path.join(targetDir, recipe.manifest.setup);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.copyFileSync(path.join(recipe.dir, recipe.manifest.setup), dest);
		fs.writeFileSync(origPath(targetDir, recipe.manifest.setup), fs.readFileSync(dest));
	}
	const record: InstallRecord = { recipe: recipe.manifest.name, version: VERSION, level, installedAt: stamp(), files, source: opts.source };
	fs.writeFileSync(path.join(targetDir, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
	return record;
}

/**
 * The record is a file in a directory a clone can ship, so nothing in it is trusted: the name must
 * be a recipe name, the level one of ours, the source a packaged name or an absolute path.
 */
export function readRecord(targetDir: string): InstallRecord | undefined {
	try {
		const r = JSON.parse(fs.readFileSync(path.join(targetDir, RECORD_FILE), "utf8")) as Partial<InstallRecord>;
		if (typeof r?.recipe !== "string" || !NAME_RE.test(r.recipe)) return undefined;
		if (typeof r.level !== "string" || !(AUTONOMY_LEVELS as readonly string[]).includes(r.level)) return undefined;
		if (typeof r.source !== "string" || !(NAME_RE.test(r.source) || path.isAbsolute(r.source))) return undefined;
		if (!Array.isArray(r.files) || !r.files.every((f) => typeof f === "string" && safeRelative(f))) return undefined;
		return { recipe: r.recipe, level: r.level as AutonomyLevel, source: r.source, files: r.files, version: typeof r.version === "string" ? r.version : "?", installedAt: typeof r.installedAt === "string" ? r.installedAt : "?" };
	} catch {
		return undefined;
	}
}

/** `update` and `remove` name a recipe; anything else is a path, and paths do not go under `.agents/skills`. */
export function requireRecipeName(name: string): string {
	if (!NAME_RE.test(name)) throw new Error(`"${name}" is not a recipe name (lowercase letters, digits, dashes)`);
	return name;
}

/**
 * `--purge`: only what the install wrote — a recorded file or the setup script, and each only while
 * it still matches its untouched copy, plus the untouched copies and the record — then the directory
 * if that emptied it. A file the person edited, or one with no `.orig` to compare against, is kept
 * and named. `.agents/skills/<name>/` may also hold a project's own files, and those are not ours to
 * delete.
 */
export function purgeInstall(targetDir: string, record: InstallRecord, setup?: string): { removed: string[]; kept: string[] } {
	const removed: string[] = [];
	const kept: string[] = [];
	for (const f of [...record.files, ...(setup ? [setup] : [])]) {
		const dest = path.join(targetDir, f);
		if (!fs.existsSync(dest)) continue;
		let untouched = false;
		try {
			untouched = fs.readFileSync(path.join(targetDir, ".orig", f)).equals(fs.readFileSync(dest));
		} catch {
			untouched = false; // no untouched copy: leave the file alone
		}
		if (untouched) {
			fs.rmSync(dest, { force: true });
			removed.push(f);
		} else {
			kept.push(f);
		}
	}
	fs.rmSync(path.join(targetDir, ".orig"), { recursive: true, force: true });
	fs.rmSync(path.join(targetDir, RECORD_FILE), { force: true });
	// Empty subdirectories the files lived in, deepest first, then the directory itself.
	const dirs = [...new Set([...record.files, ...(setup ? [setup] : [])].map((f) => path.dirname(f)).filter((d) => d !== "."))].sort((a, b) => b.length - a.length);
	for (const d of dirs) {
		try {
			fs.rmdirSync(path.join(targetDir, d));
		} catch {
			// not empty, or already gone: either way, not ours
		}
	}
	try {
		fs.rmdirSync(targetDir);
	} catch {
		// something else lives here; leave it
	}
	return { removed, kept };
}

/** Every recipe installed in a project: the directories under `.agents/skills/` that carry a record. */
export function installedRecipes(projectDir: string): InstallRecord[] {
	const root = path.join(projectDir, INSTALL_ROOT);
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch {
		return [];
	}
	const out: InstallRecord[] = [];
	for (const n of names.sort()) {
		const r = readRecord(path.join(root, n));
		if (r) out.push(r);
	}
	return out;
}

/** The project's tracker description: written with the person by `/recipe add`, and kept out of the repository too. */
export const TRACKER_FILE = path.join("docs", "agents", "issue-tracker.md");

/**
 * Keep the install out of the project's history without touching its `.gitignore`:
 * `.git/info/exclude` is git's own place for a rule that belongs to this clone. Returns what it
 * did, so the wizard can say it. Not a repository → nothing to exclude from.
 */
export function ensureExcluded(projectDir: string, rel: string, kind: "dir" | "file" = "dir"): "added" | "present" | "no-git" {
	const gitDir = resolveGitDir(projectDir);
	if (!gitDir) return "no-git";
	const file = path.join(gitDir, "info", "exclude");
	const line = `/${rel.split(path.sep).join("/").replace(/\/+$/, "")}${kind === "dir" ? "/" : ""}`;
	let text = "";
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		// absent: git does not create it until something writes it
	}
	if (text.split(/\r?\n/).some((l) => l.trim() === line)) return "present";
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${text.length && !text.endsWith("\n") ? "\n" : ""}# pi-loops recipes (installed copies; not part of the repository)\n${line}\n`);
	return "added";
}

/** `.git` may be a directory or, in a worktree, a file pointing at one. */
function resolveGitDir(projectDir: string): string | undefined {
	const dot = path.join(projectDir, ".git");
	try {
		const st = fs.statSync(dot);
		if (st.isDirectory()) return dot;
		const m = fs.readFileSync(dot, "utf8").match(/^gitdir:\s*(.+)$/m);
		if (!m) return undefined;
		const target = path.resolve(projectDir, m[1].trim());
		if (!fs.existsSync(target)) return undefined;
		// A linked worktree's gitdir is <main>/.git/worktrees/<name>, and git reads info/exclude
		// through the *common* dir, never from there: a rule written beside the worktree is ignored.
		try {
			const common = fs.readFileSync(path.join(target, "commondir"), "utf8").trim();
			if (common) return path.resolve(target, common);
		} catch {
			// no commondir: an ordinary gitdir file (a submodule), which is its own common dir
		}
		return target;
	} catch {
		return undefined;
	}
}


export interface UpdateResult {
	/** Files identical to what is installed: nothing to do. */
	unchanged: string[];
	/** Files the person had not edited, or whose edits merged cleanly: written. */
	updated: string[];
	/** Files with overlapping edits: the installed copy is not written; the merge with markers is at `mergePath`. */
	conflicts: Array<{ file: string; mergePath: string; basePath: string; packagedPath: string }>;
	/** Files without an `.orig` (installed by hand, or by an older build): left alone. */
	noBase: string[];
}

/**
 * Three-way merge of the installed copy against the packaged one, with the untouched copy from
 * install time as the base. Silent when the person changed nothing; a file with conflicts is not
 * written — the caller hands it to the session, because markers in a playbook are text the next
 * run would follow.
 */
export function updateFiles(recipe: Recipe, projectDir: string, level: AutonomyLevel, opts: { git?: string } = {}): UpdateResult {
	const targetDir = installDirFor(projectDir, recipe.manifest.name);
	const out: UpdateResult = { unchanged: [], updated: [], conflicts: [], noBase: [] };
	refuseSymlinks(projectDir, targetDir, playbookFiles(recipe.manifest));
	for (const f of playbookFiles(recipe.manifest)) {
		const theirs = renderFile(recipe, f, level);
		const dest = path.join(targetDir, f);
		if (!fs.existsSync(dest)) {
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.writeFileSync(dest, theirs);
			fs.writeFileSync(origPath(targetDir, f), theirs);
			out.updated.push(f);
			continue;
		}
		const ours = fs.readFileSync(dest, "utf8");
		if (ours === theirs) {
			fs.writeFileSync(origPath(targetDir, f), theirs);
			out.unchanged.push(f);
			continue;
		}
		let base: string;
		try {
			base = fs.readFileSync(origPath(targetDir, f), "utf8");
		} catch {
			out.noBase.push(f);
			continue;
		}
		if (ours === base) {
			// Not edited by hand: take the new version outright.
			fs.writeFileSync(dest, theirs);
			fs.writeFileSync(origPath(targetDir, f), theirs);
			out.updated.push(f);
			continue;
		}
		if (base === theirs) {
			// Edited by hand, package unchanged: nothing to merge.
			out.unchanged.push(f);
			continue;
		}
		const merged = mergeThreeWay(base, ours, theirs, opts.git);
		if (merged.conflicts) {
			// Written beside the untouched copy, never over the playbook: markers in a playbook are
			// text the next run would follow, and a prompt is not a place to keep a file.
			const mergePath = `${origPath(targetDir, f)}.merge`;
			fs.writeFileSync(mergePath, merged.text);
			out.conflicts.push({ file: f, mergePath, basePath: origPath(targetDir, f), packagedPath: path.join(recipe.dir, f) });
			continue;
		}
		fs.writeFileSync(dest, merged.text);
		fs.writeFileSync(origPath(targetDir, f), theirs);
		out.updated.push(f);
	}
	const record = readRecord(targetDir);
	if (record) {
		record.version = VERSION;
		record.files = playbookFiles(recipe.manifest);
		fs.writeFileSync(path.join(targetDir, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
	}
	return out;
}

/** `git merge-file -p`: exit status is the number of conflicts, 0 for a clean merge. */
export function mergeThreeWay(base: string, ours: string, theirs: string, git = "git"): { text: string; conflicts: boolean } {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loops-merge-"));
	try {
		const b = path.join(tmp, "base");
		const o = path.join(tmp, "ours");
		const t = path.join(tmp, "theirs");
		fs.writeFileSync(b, base);
		fs.writeFileSync(o, ours);
		fs.writeFileSync(t, theirs);
		try {
			const text = execFileSync(git, ["merge-file", "-p", "-L", "yours", "-L", "installed", "-L", "packaged", o, b, t], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			return { text, conflicts: false };
		} catch (e) {
			const err = e as { status?: number | null; stdout?: string; message?: string };
			// A positive status is a conflict count and stdout still holds the merged text with markers.
			if (typeof err.status === "number" && err.status > 0 && typeof err.stdout === "string") return { text: err.stdout, conflicts: true };
			throw new Error(`git merge-file failed: ${errorText(e)}`);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** Which autonomy level `/recipe add` installs: the one `--level` names (refused when the recipe has no such level), the recipe's only level, or `ask` the person. */
export function chooseLevel(manifest: Pick<RecipeManifest, "name" | "levels">, flag: string | undefined): AutonomyLevel | "ask" {
	if (flag) {
		if (!manifest.levels.includes(flag as AutonomyLevel)) throw new Error(`${manifest.name} supports ${manifest.levels.join(", ")}, not "${flag}"`);
		return flag as AutonomyLevel;
	}
	return manifest.levels.length === 1 ? manifest.levels[0] : "ask";
}

/**
 * The jobs already on this machine whose names a recipe's jobs would take, and what `/recipe add`
 * says about them: each, where it came from, and the removal to make first. A name is how a job is
 * referred to, so a recipe never installs a second job of a name in use. `where` labels a project.
 */
export function nameClashes<J extends { name?: string; recipe?: string; cwd: string }>(manifest: Pick<RecipeManifest, "name" | "jobs">, existing: readonly J[], ref: string, where: (cwd: string) => string): { clash: J[]; title: string; lines: string[] } {
	const clash = manifest.jobs.map((j) => existing.find((e) => e.name === j.name)).filter((e): e is J => !!e);
	return {
		clash,
		title: `not installed: ${plural(clash.length, "job name")} already in use`,
		lines: [
			...clash.map((e) => `  "${e.name}" — ${e.recipe ? `from recipe ${e.recipe}` : "created with /cron add"}, in ${where(e.cwd)}`),
			"",
			`  ${clash.some((e) => e.recipe === manifest.name) ? `/recipe remove ${manifest.name}` : `/cron remove <name>`} first, then /recipe add ${ref} again`,
		],
	};
}
