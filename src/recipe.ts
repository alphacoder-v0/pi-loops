import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
	schedule: string;
	playbook: string;
	verify?: boolean;
	timeout?: string;
	thinking?: string;
	tools?: string[];
	prompt?: string;
	gate?: string;
}

export interface RecipeManifest {
	name: string;
	summary: string;
	line?: string;
	needsTracker: boolean;
	levels: AutonomyLevel[];
	tier: RecipeTier;
	usefulWhen: string[];
	needs: PreflightCheck[];
	needsPropose: PreflightCheck[];
	setup?: string;
	files: string[];
	budgetHintUsd?: number;
	jobs: RecipeJob[];
}

export interface Recipe {
	manifest: RecipeManifest;
	dir: string;
}

export interface InstallRecord {
	recipe: string;
	version: string;
	level: AutonomyLevel;
	installedAt: string;
	files: string[];
	source: string;
}

export const PREFLIGHT_CHECKS = ["gh", "git-remote", "ci-workflows", "lockfile", "tracker-github"] as const;
export type PreflightCheck = (typeof PREFLIGHT_CHECKS)[number];

export const RECIPE_TIERS = ["starter", "advanced"] as const;
export type RecipeTier = (typeof RECIPE_TIERS)[number];
export function installScope(sessionFile: string | undefined, exists: (p: string) => boolean = fs.existsSync): { projectOwned?: true } {
	return sessionFile && exists(sessionFile) ? {} : { projectOwned: true };
}

export const STARTER_ORDER = ["daily-digest", "pr-watch", "changelog-draft"] as const;
export const STARTERS_SHOWN = 3;

export interface Starter {
	name: string;
	summary: string;
	line: string;
	readsOnly: boolean;
	needsTracker: boolean;
	budgetHintUsd?: number;
}

export function starters(recipes: readonly Recipe[]): Starter[] {
	const rank = (name: string) => {
		const at = (STARTER_ORDER as readonly string[]).indexOf(name);
		return at < 0 ? STARTER_ORDER.length : at;
	};
	return recipes
		.map((r) => r.manifest)
		.filter((m) => m.tier === "starter" && m.levels.includes("report"))
		.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
		.slice(0, STARTERS_SHOWN)
		.map((m) => ({ name: m.name, summary: m.summary, line: m.line ?? m.summary, readsOnly: true, needsTracker: m.needsTracker, ...(m.budgetHintUsd !== undefined ? { budgetHintUsd: m.budgetHintUsd } : {}) }));
}

export const MANIFEST_FILE = "recipe.toml";
export const RECORD_FILE = ".recipe.json";
export const INSTALL_ROOT = path.join(".agents", "skills");
export const MAX_SETUP_SHOWN = 6000;

const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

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

export function promptFor(job: RecipeJob, installDir: string): string {
	return job.prompt ?? `Read ${path.join(installDir, job.playbook)} and do what it says for this repository.`;
}

export function addLineFor(job: RecipeJob, installDir: string): string {
	const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
	const parts = ["--stateful", "--name", q(job.name)];
	if (job.verify) parts.push("--verify");
	if (job.timeout) parts.push("--timeout", q(job.timeout));
	if (job.thinking) parts.push("--thinking", q(job.thinking));
	if (job.tools?.length) parts.push("--tools", q(job.tools.join(",")));
	if (job.gate !== undefined) parts.push("--gate", `"${job.gate.replace(/[\\"]/g, (c) => `\\${c}`)}"`);
	parts.push(q(job.schedule), promptFor(job, installDir));
	return parts.join(" ");
}

export function addArgsFor(job: RecipeJob, installDir: string, now: number = Date.now()): AddArgs {
	return parseAddArgs(addLineFor(job, installDir), now);
}

export function parseManifest(text: string, opts: { now?: number } = {}): RecipeManifest {
	const doc = parseToml(text);
	const where = MANIFEST_FILE;
	const name = requireStr(doc, "name", where);
	if (!NAME_RE.test(name)) throw new Error(`${where}: name must be lowercase letters, digits and dashes (got "${name}")`);
	const summary = requireStr(doc, "summary", where);
	const line = str(doc, "line", where);
	const levelsRaw = strList(doc, "levels", where);
	if (!levelsRaw?.length) throw new Error(`${where}: levels must list at least one of ${AUTONOMY_LEVELS.join(", ")}`);
	const levels: AutonomyLevel[] = [];
	for (const l of levelsRaw) {
		if (!(AUTONOMY_LEVELS as readonly string[]).includes(l)) throw new Error(`${where}: unknown level "${l}" (levels are ${AUTONOMY_LEVELS.join(", ")})`);
		levels.push(l as AutonomyLevel);
	}
	levels.sort((a, b) => AUTONOMY_LEVELS.indexOf(a) - AUTONOMY_LEVELS.indexOf(b));
	const setup = str(doc, "setup", where);
	if (setup !== undefined && !safeRelative(setup)) throw new Error(`${where}: setup must be a file inside the recipe directory`);
	const files = strList(doc, "files", where) ?? [];
	for (const f of files) if (!safeRelative(f)) throw new Error(`${where}: files entry "${f}" must be inside the recipe directory`);
	const budget = doc.budget_hint_usd;
	if (budget !== undefined && (typeof budget !== "number" || budget < 0)) throw new Error(`${where}: budget_hint_usd must be a non-negative number`);
	const tierRaw = str(doc, "tier", where) ?? "advanced";
	if (!(RECIPE_TIERS as readonly string[]).includes(tierRaw)) throw new Error(`${where}: tier must be ${RECIPE_TIERS.join(" or ")} (got "${tierRaw}")`);
	const usefulWhen = strList(doc, "useful_when", where) ?? [];
	const checks = (key: string): PreflightCheck[] => {
		const out: PreflightCheck[] = [];
		for (const c of strList(doc, key, where) ?? []) {
			if (!(PREFLIGHT_CHECKS as readonly string[]).includes(c)) throw new Error(`${where}: ${key} entry "${c}" is not a check (checks are ${PREFLIGHT_CHECKS.join(", ")})`);
			if (!out.includes(c as PreflightCheck)) out.push(c as PreflightCheck);
		}
		return out;
	};
	const needs = checks("needs");
	const needsPropose = checks("needs_propose");
	const jobsRaw = doc.job;
	if (!Array.isArray(jobsRaw) || jobsRaw.length === 0) throw new Error(`${where}: at least one [[job]] is required`);
	const jobs: RecipeJob[] = [];
	const seen = new Set<string>();
	for (const [i, raw] of jobsRaw.entries()) {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${where}: [[job]] #${i + 1} is not a table`);
		const t = raw as TomlTable;
		const jw = `${where} [[job]] #${i + 1}`;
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
		try {
			const parsed = addArgsFor(job, path.join(INSTALL_ROOT, name), opts.now);
			if (parsed.schedule.kind === "once") throw new Error("a recipe job must recur (`in`/`at` schedules fire once and are then removed)");
			const t = opts.now ?? Date.now();
			if (parsed.schedule.kind === "cron" && computeNext({ schedule: parsed.schedule, createdAt: t }, t) === undefined) throw new Error(`${formatSchedule(parsed.schedule)} has no next run`);
			const gateWhy = parsed.gate === undefined ? undefined : gateCommandWhy(parsed.gate);
			if (gateWhy) throw new Error(gateWhy);
		} catch (e) {
			throw new Error(`${jw} (${job.name}): ${errorText(e)}`);
		}
		jobs.push(job);
	}
	return { name, summary, line, needsTracker: bool(doc, "needs_tracker", where) ?? false, levels, tier: tierRaw as RecipeTier, usefulWhen, needs, needsPropose, setup, files, budgetHintUsd: budget as number | undefined, jobs };
}

function safeRelative(p: string): boolean {
	if (!p || path.isAbsolute(p) || p.endsWith("/")) return false;
	const norm = path.posix.normalize(p);
	return !norm.startsWith("../") && norm !== ".." && !norm.startsWith("/");
}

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

export function playbookFiles(manifest: RecipeManifest): string[] {
	const out: string[] = [];
	for (const j of manifest.jobs) if (!out.includes(j.playbook)) out.push(j.playbook);
	for (const f of manifest.files) if (!out.includes(f)) out.push(f);
	return out;
}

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


const LEVEL_LINE = /^Autonomy:[ \t]*(\S+)[ \t]*$/m;

export function setLevelLine(text: string, level: AutonomyLevel): string {
	if (LEVEL_LINE.test(text)) return text.replace(LEVEL_LINE, `Autonomy: ${level}`);
	const fm = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
	if (fm) return `${fm[0]}\nAutonomy: ${level}\n${text.slice(fm[0].length).replace(/^\r?\n/, "")}`;
	return `Autonomy: ${level}\n\n${text}`;
}

export function readLevelLine(text: string): AutonomyLevel | undefined {
	const m = text.match(LEVEL_LINE);
	const l = m?.[1];
	return l && (AUTONOMY_LEVELS as readonly string[]).includes(l) ? (l as AutonomyLevel) : undefined;
}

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


export function preflightChecks(manifest: RecipeManifest, level: AutonomyLevel, trackerText: string | undefined): PreflightCheck[] {
	const wanted = new Set<PreflightCheck>(manifest.needs);
	if (level !== "report") for (const c of manifest.needsPropose) wanted.add(c);
	if (manifest.needsTracker && trackerText && /\bgh\b/.test(trackerText)) wanted.add("gh");
	return PREFLIGHT_CHECKS.filter((c) => wanted.has(c));
}

export interface PreflightLine {
	check: PreflightCheck;
	ok: boolean | undefined;
	detail: string;
}

const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "go.sum", "Gemfile.lock", "composer.lock"];

export async function runPreflight(checks: PreflightCheck[], project: string, opts: { env?: NodeJS.ProcessEnv } = {}): Promise<PreflightLine[]> {
	const env = opts.env ?? process.env;
	const run = (file: string, args: string[]): Promise<{ code: number | "missing" | "timeout"; out: string }> =>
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
			case "gh": {
				const r = await run("gh", ["auth", "status"]);
				if (r.code === 0) lines.push({ check, ok: true, detail: "gh: logged in" });
				else if (r.code === "missing") lines.push({ check, ok: false, detail: "gh: not on the PATH — install the GitHub CLI and run `gh auth login`; runs that use it fail until then" });
				else if (r.code === "timeout") lines.push({ check, ok: undefined, detail: "gh: could not check (`gh auth status` took more than 10s)" });
				else lines.push({ check, ok: false, detail: "gh: not logged in — run `gh auth login`; runs that use it fail until then" });
				break;
			}
			case "git-remote": {
				const r = await run("git", ["remote", "get-url", "origin"]);
				if (r.code === 0) lines.push({ check, ok: true, detail: `git remote: origin is ${r.out.trim().replace(/(:\/\/)[^/@\s]+@/, "$1")}` });
				else if (r.code === "missing") lines.push({ check, ok: undefined, detail: "git remote: could not check (git is not on the PATH)" });
				else if (r.code === "timeout") lines.push({ check, ok: undefined, detail: "git remote: could not check (git took more than 10s)" });
				else lines.push({ check, ok: false, detail: "git remote: no origin — runs that fetch from it, push to it or open pull requests fail" });
				break;
			}
			case "ci-workflows": {
				let names: string[];
				try {
					names = fs.readdirSync(path.join(project, ".github", "workflows")).filter((n) => /\.ya?ml$/.test(n));
				} catch {
					names = [];
				}
				lines.push(names.length ? { check, ok: true, detail: `CI workflows: ${names.length} under .github/workflows` } : { check, ok: false, detail: "CI workflows: none under .github/workflows — runs that read the default branch's checks find no runs" });
				break;
			}
			case "lockfile": {
				const found = LOCKFILES.find((f) => fs.existsSync(path.join(project, f)));
				lines.push(found ? { check, ok: true, detail: `lockfile: ${found}` } : { check, ok: false, detail: "lockfile: none found — the audit and outdated commands need one to name the package manager" });
				break;
			}
			case "tracker-github": {
				let text: string | undefined;
				try {
					text = fs.readFileSync(path.join(project, TRACKER_FILE), "utf8");
				} catch {
					text = undefined;
				}
				if (text === undefined) lines.push({ check, ok: false, detail: `tracker: ${TRACKER_FILE} is missing` });
				else if (/\bgh\b/.test(text)) lines.push({ check, ok: true, detail: "tracker: GitHub" });
				else lines.push({ check, ok: false, detail: "tracker: local Markdown, which has no pull requests — this recipe has nothing to watch" });
				break;
			}
		}
	}
	return lines;
}

export function renderPreflight(lines: PreflightLine[]): string[] {
	if (!lines.length) return [];
	if (lines.every((l) => l.ok)) return ["  all checks pass"];
	return lines.map((l) => `  ${l.ok ? "✓" : l.ok === false ? "✗" : "?"} ${l.detail}`);
}


export interface InstallPlan {
	targetDir: string;
	files: string[];
	changed: string[];
	addLines: string[];
	record?: InstallRecord;
}

export function installDirFor(projectDir: string, recipeName: string): string {
	return path.join(projectDir, INSTALL_ROOT, recipeName);
}

export function planInstall(recipe: Recipe, projectDir: string, level: AutonomyLevel): InstallPlan {
	const targetDir = installDirFor(projectDir, recipe.manifest.name);
	const files = playbookFiles(recipe.manifest);
	const changed: string[] = [];
	for (const f of files) {
		const dest = path.join(targetDir, f);
		if (fs.existsSync(dest) && editedBeyondLevel(fs.readFileSync(dest, "utf8"), renderFile(recipe, f, level), level, isPlaybook(recipe, f))) changed.push(f);
	}
	const rel = path.join(INSTALL_ROOT, recipe.manifest.name);
	return { targetDir, files, changed, addLines: recipe.manifest.jobs.map((j) => addLineFor(j, rel)), record: readRecord(targetDir) };
}

function renderFile(recipe: Recipe, f: string, level: AutonomyLevel): string {
	const text = fs.readFileSync(path.join(recipe.dir, f), "utf8");
	return isPlaybook(recipe, f) ? setLevelLine(text, level) : text;
}

function editedBeyondLevel(existing: string, rendered: string, level: AutonomyLevel, isPlaybook: boolean): boolean {
	return (isPlaybook ? setLevelLine(existing, level) : existing) !== rendered;
}

function isPlaybook(recipe: Recipe, f: string): boolean {
	return f.endsWith(".md") && recipe.manifest.jobs.some((j) => j.playbook === f);
}

function origPath(targetDir: string, f: string): string {
	const p = path.join(targetDir, ".orig", f);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	return p;
}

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
	const rel = path.relative(projectDir, targetDir).split(path.sep);
	for (let i = 1; i <= rel.length; i++) check(path.join(projectDir, ...rel.slice(0, i)));
	const dests = files.flatMap((f) => [path.join(targetDir, f), path.join(targetDir, ".orig", f), ...f.split("/").slice(0, -1).map((_, i, parts) => path.join(targetDir, ...parts.slice(0, i + 1)))]);
	for (const d of [path.join(targetDir, ".orig"), path.join(targetDir, RECORD_FILE), ...dests]) check(d);
	if (fs.existsSync(targetDir)) {
		const real = fs.realpathSync(targetDir);
		if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`${targetDir} resolves outside the project (${real}); refusing to write there`);
	}
}

export function installFiles(recipe: Recipe, projectDir: string, level: AutonomyLevel, opts: { overwrite: boolean; source: string }): InstallRecord {
	const targetDir = installDirFor(projectDir, recipe.manifest.name);
	const files = playbookFiles(recipe.manifest);
	refuseSymlinks(projectDir, targetDir, [...files, ...(recipe.manifest.setup ? [recipe.manifest.setup] : [])]);
	fs.mkdirSync(targetDir, { recursive: true });
	for (const f of files) {
		const dest = path.join(targetDir, f);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		const content = renderFile(recipe, f, level);
		if (fs.existsSync(dest) && !opts.overwrite) {
			const existing = fs.readFileSync(dest, "utf8");
			if (editedBeyondLevel(existing, content, level, isPlaybook(recipe, f))) {
				if (isPlaybook(recipe, f)) {
					const relevelled = setLevelLine(existing, level);
					if (relevelled !== existing) fs.writeFileSync(dest, relevelled);
					const orig = origPath(targetDir, f);
					if (fs.existsSync(orig)) fs.writeFileSync(orig, setLevelLine(fs.readFileSync(orig, "utf8"), level));
				}
				continue;
			}
		}
		fs.writeFileSync(dest, content);
		fs.writeFileSync(origPath(targetDir, f), content);
	}
	if (recipe.manifest.setup) {
		const dest = path.join(targetDir, recipe.manifest.setup);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.copyFileSync(path.join(recipe.dir, recipe.manifest.setup), dest);
		fs.writeFileSync(origPath(targetDir, recipe.manifest.setup), fs.readFileSync(dest));
	}
	const record: InstallRecord = { recipe: recipe.manifest.name, version: VERSION, level, installedAt: stamp(), files, source: opts.source };
	fs.writeFileSync(path.join(targetDir, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
	return record;
}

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

export function requireRecipeName(name: string): string {
	if (!NAME_RE.test(name)) throw new Error(`"${name}" is not a recipe name (lowercase letters, digits, dashes)`);
	return name;
}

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
			untouched = false;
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
	const dirs = [...new Set([...record.files, ...(setup ? [setup] : [])].map((f) => path.dirname(f)).filter((d) => d !== "."))].sort((a, b) => b.length - a.length);
	for (const d of dirs) {
		try {
			fs.rmdirSync(path.join(targetDir, d));
		} catch {
			/* not empty, or already gone: either way, not ours */
		}
	}
	try {
		fs.rmdirSync(targetDir);
	} catch {
		/* something else lives here; leave it */
	}
	return { removed, kept };
}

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

export const TRACKER_FILE = path.join("docs", "agents", "issue-tracker.md");

export function ensureExcluded(projectDir: string, rel: string, kind: "dir" | "file" = "dir"): "added" | "present" | "no-git" {
	const gitDir = resolveGitDir(projectDir);
	if (!gitDir) return "no-git";
	const file = path.join(gitDir, "info", "exclude");
	const line = `/${rel.split(path.sep).join("/").replace(/\/+$/, "")}${kind === "dir" ? "/" : ""}`;
	let text = "";
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		/* absent: git does not create it until something writes it */
	}
	if (text.split(/\r?\n/).some((l) => l.trim() === line)) return "present";
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${text.length && !text.endsWith("\n") ? "\n" : ""}# pi-loops recipes (installed copies; not part of the repository)\n${line}\n`);
	return "added";
}

function resolveGitDir(projectDir: string): string | undefined {
	const dot = path.join(projectDir, ".git");
	try {
		const st = fs.statSync(dot);
		if (st.isDirectory()) return dot;
		const m = fs.readFileSync(dot, "utf8").match(/^gitdir:\s*(.+)$/m);
		if (!m) return undefined;
		const target = path.resolve(projectDir, m[1].trim());
		if (!fs.existsSync(target)) return undefined;
		try {
			const common = fs.readFileSync(path.join(target, "commondir"), "utf8").trim();
			if (common) return path.resolve(target, common);
		} catch {
			/* no commondir: an ordinary gitdir file (a submodule), which is its own common dir */
		}
		return target;
	} catch {
		return undefined;
	}
}


export interface UpdateResult {
	unchanged: string[];
	updated: string[];
	conflicts: Array<{ file: string; mergePath: string; basePath: string; packagedPath: string }>;
	noBase: string[];
}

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
			fs.writeFileSync(dest, theirs);
			fs.writeFileSync(origPath(targetDir, f), theirs);
			out.updated.push(f);
			continue;
		}
		if (base === theirs) {
			out.unchanged.push(f);
			continue;
		}
		const merged = mergeThreeWay(base, ours, theirs, opts.git);
		if (merged.conflicts) {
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
			if (typeof err.status === "number" && err.status > 0 && typeof err.stdout === "string") return { text: err.stdout, conflicts: true };
			throw new Error(`git merge-file failed: ${errorText(e)}`);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

export function chooseLevel(manifest: Pick<RecipeManifest, "name" | "levels">, flag: string | undefined): AutonomyLevel | "ask" {
	if (flag) {
		if (!manifest.levels.includes(flag as AutonomyLevel)) throw new Error(`${manifest.name} supports ${manifest.levels.join(", ")}, not "${flag}"`);
		return flag as AutonomyLevel;
	}
	return manifest.levels.length === 1 ? manifest.levels[0] : "ask";
}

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
