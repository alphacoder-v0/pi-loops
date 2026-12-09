import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

function repoPath(url) {
	const m = /(?:^|@|\/\/)([^/@\s]+\.[a-z]{2,})[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(String(url ?? ""));
	return m ? { host: m[1], owner: m[2], repo: m[3], full: `${m[1]}/${m[2]}/${m[3]}` } : undefined;
}

const repo = repoPath(pkg.repository?.url);
if (!repo) {
	console.error(`package.json: repository.url is ${JSON.stringify(pkg.repository?.url)}, which is not a host/owner/repo URL this check can read`);
	process.exit(1);
}
const version = pkg.version;
const name = pkg.name;
const scope = name.startsWith("@") ? name.slice(0, name.indexOf("/")) : undefined;
const bare = name.slice(name.indexOf("/") + 1);

const publishedToNpm = pkg.piLoops?.publishedToNpm;
if (typeof publishedToNpm !== "boolean") {
	console.error(
		`package.json: piLoops.publishedToNpm is ${JSON.stringify(publishedToNpm)}, expected true or false — it is what says whether \`pi install npm:\` is a route a document may offer a reader`,
	);
	process.exit(1);
}
const routeOffered = { git: true, npm: publishedToNpm };
const routeRefusal = {
	npm: `package.json says piLoops.publishedToNpm is false, so nothing is on npm and this command answers 404. Write \`git:${repo.full}@v${version}\` instead, or — on the day the publish actually happens — set piLoops.publishedToNpm to true`,
};

let tracked;
try {
	tracked = new Set(execSync("git ls-files -z", { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean));
} catch (error) {
	console.error(`could not list tracked files: ${error.message}`);
	process.exit(1);
}
const files = [...tracked].filter((f) => f.endsWith(".md")).sort();

const problems = [];
let claims = 0;
let installs = 0;

function report(file, line, column, rule, message) {
	problems.push({ file, line, column, rule, message });
}

const isPlaceholder = (s) => /[<>]|\.\.\.|…|^TAG$|^VERSION$/.test(s);

function splitAtVersion(spec) {
	const at = spec.lastIndexOf("@");
	return at > 0 ? { head: spec.slice(0, at), tail: spec.slice(at + 1) } : { head: spec, tail: undefined };
}

const INSTALL_RE = /\bpi\s+(?:install|remove|update)\s+(npm|git):([^\s`'",]+)/g;
const REPO_REF_RE = /([a-z0-9][a-z0-9.-]*\.[a-z]{2,})\/([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)/g;
const PKG_REF_RE = /@[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*/g;

function checkPin(file, lineNo, column, rule, read, expected, what) {
	claims++;
	if (read === expected) return;
	report(file, lineNo, column, rule, `${what} ${read}, expected ${expected} (package.json says version is ${version})`);
}

function checkLine(file, lineNo, text) {
	const consumed = [];
	const inConsumed = (i) => consumed.some(([a, b]) => i >= a && i < b);

	for (const m of text.matchAll(INSTALL_RE)) {
		const [all, route, spec] = m;
		const column = m.index + 1;
		consumed.push([m.index, m.index + all.length]);

		installs++;
		claims++;
		if (!routeOffered[route]) {
			report(
				file,
				lineNo,
				column,
				"install-route",
				`this line tells a reader to install from ${route} (\`${route}:${spec}\`), a route this project does not offer: ${routeRefusal[route] ?? "it is not in the offered set"}`,
			);
			continue;
		}

		if (route === "npm") {
			const { head, tail } = splitAtVersion(spec);
			claims++;
			if (head !== name) report(file, lineNo, column, "repository", `install command names the package ${head}, expected ${name} (package.json name)`);
			if (tail !== undefined && !isPlaceholder(tail)) checkPin(file, lineNo, column, "pinned-tag", tail, version, "npm spec pins version");
		} else {
			const { head, tail } = splitAtVersion(spec);
			claims++;
			if (head !== repo.full)
				report(file, lineNo, column, "repository", `install command names the repository ${head}, expected ${repo.full} (package.json repository.url)`);
			if (tail !== undefined && !isPlaceholder(tail)) checkPin(file, lineNo, column, "pinned-tag", tail, `v${version}`, "install command pins tag");
		}
	}

	for (const m of text.matchAll(REPO_REF_RE)) {
		if (inConsumed(m.index)) continue;
		const [all, host, owner, name3] = m;
		if (host !== repo.host && owner !== repo.owner && name3 !== repo.repo) continue;
		claims++;
		if (all !== repo.full) report(file, lineNo, m.index + 1, "repository", `names the repository ${all}, expected ${repo.full} (package.json repository.url)`);
		const after = text.slice(m.index + all.length);
		const pin = /^@([^\s`'",]+)/.exec(after);
		if (pin && !isPlaceholder(pin[1])) checkPin(file, lineNo, m.index + 1, "pinned-tag", pin[1], `v${version}`, "pinned tag");
	}

	if (scope) {
		for (const m of text.matchAll(PKG_REF_RE)) {
			if (inConsumed(m.index)) continue;
			const [all] = m;
			const [refScope, refBare] = [all.slice(0, all.indexOf("/")), all.slice(all.indexOf("/") + 1)];
			if (refScope !== scope && refBare !== bare) continue;
			claims++;
			if (all !== name) report(file, lineNo, m.index + 1, "repository", `names the package ${all}, expected ${name} (package.json name)`);
		}
	}
}

for (const file of files) {
	const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i];
		if (/^\s*(```+|~~~+)/.test(text)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) checkLine(file, i + 1, text);
	}
}

if (!installs) {
	console.error(
		`check:docs: read ${files.length} Markdown file(s) and found no install command in any fenced block. Either the install instructions are gone or this check no longer recognises them; both need a person.`,
	);
	process.exit(1);
}

{
	const exists = (p) => tracked.has(p) || [...tracked].some((f) => f.startsWith(`${p.replace(/\/$/, "")}/`));
	const mapFile = "docs/agents/source-map.md";
	const map = fs.readFileSync(path.join(root, mapFile), "utf8").split("\n");
	const start = map.findIndex((l) => /^## Layout\b/.test(l));
	const open = map.findIndex((l, i) => i > start && /^```/.test(l));
	const close = map.findIndex((l, i) => i > open && /^```/.test(l));
	if (start < 0 || open < 0 || close < 0) report(mapFile, 1, 1, "layout", "no fenced block under a '## Layout' heading");
	else {
		const block = map.slice(open + 1, close);
		const named = new Set(block.flatMap((l) => l.match(/src\/[\w./-]*\w/g) ?? []));
		for (const f of [...tracked].filter((f) => f.startsWith("src/")).sort()) if (!named.has(f)) report(mapFile, open + 1, 1, "layout", `${f} is tracked but the Layout block does not name it`);
		block.forEach((l, i) => {
			const first = l.match(/^([\w.-]+\/[\w./<>-]*)(?:\s|$)/)?.[1];
			if (first && !first.includes("<") && !exists(first)) report(mapFile, open + 2 + i, 1, "layout", `${first} is in the Layout block but not in the repository`);
			for (const p of l.match(/src\/[\w./-]*\w/g) ?? []) if (p !== first && !exists(p)) report(mapFile, open + 2 + i, 1, "layout", `${p} is named in the Layout block but not in the repository`);
		});
	}
	for (const file of files) {
		let fenced = false;
		fs.readFileSync(path.join(root, file), "utf8").split("\n").forEach((l, i) => {
			if (/^\s*```/.test(l)) fenced = !fenced;
			if (fenced || /^\s*```/.test(l)) return;
			for (const m of [...l.matchAll(/\]\(\s*<?([^)#\s>]+)/g), ...l.matchAll(/^\s*\[[^\]]+\]:\s*<?([^\s#>]+)/g)]) {
				const target = m[1];
				if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
				const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
				if (!exists(rel)) report(file, i + 1, m.index + 1, "link", `${target} is not a tracked file: a reader in a fresh clone cannot open it`);
			}
		});
	}
}

if (!problems.length) {
	console.log(`check:docs: ${files.length} file(s), ${claims} claim(s) about ${name}@${version}, no problems`);
	process.exit(0);
}
for (const p of problems) console.error(`${p.file}:${p.line}:${p.column}  ${p.rule}  ${p.message}`);
console.error(`\ncheck:docs: ${problems.length} problem(s) in ${new Set(problems.map((p) => p.file)).size} file(s)`);
process.exit(1);
