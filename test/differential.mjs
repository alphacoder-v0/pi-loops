import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readHostService, spawnHost } from "../src/host-control.ts";
import { askHost } from "../src/host-control-channel.ts";
import { pidAlive } from "../src/lock.ts";
import { piPackage } from "../src/pi-resolver.mjs";
import { extractRelease, latestReleaseTag } from "./release-archive.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Host facts that change between two boots of the same behavior. */
const VOLATILE_KEYS = new Set(["pid", "host", "startedAt", "startedBy", "version", "piVersion", "page", "pageWaiting", "procStart", "tickAt", "asOf", "hostPid", "token"]);

/** Copy `value` without the facts of one boot, so what remains is what a person can depend on. */
export function normalizeVolatile(value) {
	if (Array.isArray(value)) return value.map(normalizeVolatile);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).filter(([key]) => !VOLATILE_KEYS.has(key)).map(([key, item]) => [key, normalizeVolatile(item)]));
	}
	return value;
}

/** `pi-loops status` with its pid, host, start time, version and page address taken out. */
export function normalizeStatusText(text) {
	return text
		.split("\n")
		.map((line) =>
			line
				.replace(/^(\s+pid )\d+( on )\S+(, started )\d{4}-\d\d-\d\d \d\d:\d\d/, "$1<pid>$2<host>$3<started>")
				.replace(/pi-loops \d+\.\d+\.\d+/, "pi-loops <version>")
				.replace(/^(\s+page: )https?:\/\/\S+/, "$1<page>"),
		)
		.join("\n");
}

function flattenArray(value, prefix, out) {
	if (!value.length) {
		out[prefix || "$"] = [];
		return;
	}
	for (const [index, item] of value.entries()) flattenBehavior(item, `${prefix}[${index}]`, out);
}

function flattenObject(value, prefix, out) {
	const keys = Object.keys(value);
	if (!keys.length) {
		out[prefix || "$"] = {};
		return;
	}
	for (const key of keys) flattenBehavior(value[key], prefix ? `${prefix}.${key}` : key, out);
}

/** Flatten a JSON-shaped value to scalar paths. */
export function flattenBehavior(value, prefix = "", out = {}) {
	if (Array.isArray(value)) flattenArray(value, prefix, out);
	else if (value && typeof value === "object") flattenObject(value, prefix, out);
	else out[prefix || "$"] = value;
	return out;
}

/** Whether two flattened leaves are the same behavior. Empty containers are compared by kind, not identity. */
function sameLeaf(a, b) {
	if (Object.is(a, b)) return true;
	if (Array.isArray(a) && Array.isArray(b) && a.length === 0 && b.length === 0) return true;
	if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b) && Object.keys(a).length === 0 && Object.keys(b).length === 0) return true;
	return false;
}

/** Every scalar difference between two JSON-shaped values, sorted by path. */
export function diffBehavior(base, head) {
	const a = flattenBehavior(base);
	const b = flattenBehavior(head);
	return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((key) => {
		if (Object.prototype.hasOwnProperty.call(a, key) && Object.prototype.hasOwnProperty.call(b, key) && sameLeaf(a[key], b[key])) return [];
		return [{ path: key, base: a[key], head: b[key] }];
	});
}

function shown(value) {
	return value === undefined ? "<absent>" : JSON.stringify(value);
}

/** The evidence a PR can quote: what was compared, what was normalized, and every difference. */
export function renderDifferential({ tag, probeCount, diffs }) {
	const lines = [
		`base/head differential: ${tag} vs this checkout`,
		`probes: ${probeCount}; not behavior: volatile host facts (pid, host, boot and snapshot times, versions, page address)`,
	];
	for (const diff of diffs) {
		lines.push(`DIFF ${diff.probe}.${diff.path}`, `  base: ${shown(diff.base)}`, `  head: ${shown(diff.head)}`);
	}
	lines.push(diffs.length ? `result: ${diffs.length} difference${diffs.length === 1 ? "" : "s"} in ${probeCount} probes` : `result: no behavioral differences in ${probeCount} probes`);
	return `${lines.join("\n")}\n`;
}

/** `fn` with `env` in this process's environment. `spawnHost` inherits that environment. */
function inEnv(env, fn) {
	const saved = Object.keys(env).map((key) => [key, process.env[key]]);
	Object.assign(process.env, env);
	try {
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function hostLog(dir) {
	try {
		return fs.readFileSync(path.join(dir, "host.log"), "utf8");
	} catch {
		return "";
	}
}

async function waitForHost(dir, pid) {
	for (const deadline = Date.now() + 45_000; Date.now() < deadline; ) {
		if (!pidAlive(pid)) throw new Error(`the host pid ${pid} ended before it answered; host.log:\n${hostLog(dir)}`);
		const rec = readHostService(dir);
		if (rec?.pid === pid) {
			const answer = await askHost(dir, { op: "status" });
			if (answer?.ok && answer.snapshot?.pid === pid && answer.snapshot.page) return { rec, snap: answer.snapshot };
		}
		await sleep(100);
	}
	throw new Error(`the host pid ${pid} did not answer with its page within 45 s; host.log:\n${hostLog(dir)}`);
}

async function stopHost(dir, pid) {
	await askHost(dir, { op: "stop" }).catch(() => undefined);
	for (const deadline = Date.now() + 5_000; pidAlive(pid) && Date.now() < deadline; ) await sleep(50);
	if (pidAlive(pid)) process.kill(pid, "SIGKILL");
}

function cliProbe(copy, env, args, normalize = (text) => text) {
	const result = spawnSync(process.execPath, [path.join(copy, "src", "cli-entry.mjs"), ...args], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 10_000 });
	return {
		exit: result.status,
		stdout: normalize((result.stdout ?? "").replace(/\n$/, "")),
		stderr: (result.stderr ?? "").replace(/\n$/, ""),
		...(result.error ? { error: String(result.error) } : {}),
	};
}

async function getJson(page, token, route, params = {}) {
	try {
		const url = new URL(route, page);
		url.searchParams.set("token", token);
		for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
		const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
		const text = await response.text();
		let body;
		try {
			body = JSON.parse(text);
		} catch {
			body = text;
		}
		return { status: response.status, body: normalizeVolatile(body) };
	} catch (error) {
		return { error: String(error) };
	}
}

function jsonCliProbe(copy, env, args) {
	const result = cliProbe(copy, env, args);
	try {
		return { ...result, stdout: normalizeVolatile(JSON.parse(result.stdout)) };
	} catch {
		return result;
	}
}

/** A shell probe with its output as lines, so one changed line does not hide the rest. */
function lineProbe(result) {
	return { ...result, stdout: result.stdout ? result.stdout.split("\n") : [], stderr: result.stderr ? result.stderr.split("\n") : [] };
}

/** The probes a user-visible base/head comparison makes of one boot. */
async function probeHost({ copy, env, project, rec, snap }) {
	const token = rec.token ?? fs.readFileSync(path.join(env.PI_LOOPS_DIR, "web-token"), "utf8").trim();
	return {
		snapshot: normalizeVolatile(snap),
		"cli.status": lineProbe(cliProbe(copy, env, ["status"], normalizeStatusText)),
		"cli.inbox.list": lineProbe(cliProbe(copy, env, ["inbox", "list", "--all"])),
		"cli.inbox.json": jsonCliProbe(copy, env, ["inbox", "list", "--all", "--json"]),
		"http.inbox": await getJson(snap.page, token, "inbox", { cwd: project }),
		"http.automation": await getJson(snap.page, token, "automation", { cwd: project }),
		"http.background": await getJson(snap.page, token, "background.json"),
	};
}

async function bootAndProbe({ copy, env, project }) {
	const pid = inEnv(env, () => spawnHost({ dir: env.PI_LOOPS_DIR, packageDir: copy, piPackage: env.PI_LOOPS_PI_PACKAGE, model: env.PI_LOOPS_HOST_MODEL, startedBy: "the base/head differential" }));
	try {
		const booted = await waitForHost(env.PI_LOOPS_DIR, pid);
		return await probeHost({ copy, env, project, ...booted });
	} finally {
		await stopHost(env.PI_LOOPS_DIR, pid);
	}
}

/** The copy under `node_modules` becomes the product tree `source` ships, as an install lays it down. */
function copyProduct(copy, source) {
	for (const entry of fs.readdirSync(copy)) fs.rmSync(path.join(copy, entry), { recursive: true, force: true });
	for (const entry of ["package.json", "src"]) {
		if (!fs.existsSync(path.join(source, entry))) throw new Error(`${source} does not ship ${entry}`);
		fs.cpSync(path.join(source, entry), path.join(copy, entry), { recursive: true });
	}
	if (fs.existsSync(path.join(source, "recipes"))) fs.cpSync(path.join(source, "recipes"), path.join(copy, "recipes"), { recursive: true });
}

/** One loops directory as the release's own writers leave it: two loops and two inbox findings. */
async function seedState(tree, dir, project) {
	const { JobStore } = await import(pathToFileURL(path.join(tree, "src", "store.ts")).href);
	const { Inbox } = await import(pathToFileURL(path.join(tree, "src", "inbox.ts")).href);
	const jobs = new JobStore(dir);
	const job = (id, name, enabled) => ({
		id,
		name,
		schedule: { kind: "cron", expr: "0 9 * * *" },
		stateful: true,
		prompt: `report ${name}`,
		cwd: project,
		enabled,
		catchUp: false,
		createdAt: new Date().toISOString(),
		owner: "project",
	});
	const enabledId = "cron-aaaa1111aaaa1111aaaa1111aaaa1111";
	await jobs.add(job(enabledId, "diff-enabled", true));
	await jobs.add(job("cron-bbbb2222bbbb2222bbbb2222bbbb2222", "diff-disabled", false));
	const inbox = new Inbox(dir);
	await inbox.append({ source: "cron:diff-enabled", run_id: "run-differential-1", job_id: enabledId, cwd: project, text: "the differential news finding", kind: "news" });
	await inbox.append({ source: "cron:diff-enabled", run_id: "run-differential-2", job_id: enabledId, cwd: project, text: "the differential decision · waits: your answer", kind: "checkpoint" });
}

function restoreDir(pristine, dir) {
	fs.rmSync(dir, { recursive: true, force: true });
	fs.cpSync(pristine, dir, { recursive: true });
}

/** The temporary parent of the workspace. POSIX uses the short root so a host socket in `loops` stays within the unix path cap; Windows uses no filesystem socket. */
export function differentialTempBase() {
	return process.platform === "win32" ? os.tmpdir() : "/tmp";
}

/** The environment both boots and every CLI probe share. Port 0 keeps the rehearsal on a free page port even when the caller pinned one. */
export function differentialHostEnv({ dir, agent, tmp, piPackage: pi }) {
	return {
		PI_LOOPS_DIR: dir,
		PI_CODING_AGENT_DIR: agent,
		PI_LOOPS_HOST_MODEL: "fake/fake-model",
		PI_LOOPS_PI_PACKAGE: pi,
		PI_LOOPS_PAGE_PORT: "0",
		TMPDIR: tmp,
	};
}

/**
 * Boot the release and this checkout on byte-identical state, run the same probes against both and
 * report every difference. The loops, agent and project directories are restored between the boots,
 * so paths and stored ids are not noise. The probe set is intentionally small: the host snapshot, the shell's status and
 * inbox output, and the inbox/automation/background page endpoints.
 */
export async function runDifferential({ repo = REPO, tag = latestReleaseTag(repo), headTree = repo } = {}) {
	if (!tag) throw new Error("this checkout knows no release tag; fetch the tags first");
	const root = fs.mkdtempSync(path.join(differentialTempBase(), "pi-loops-differential-"));
	let keep = false;
	try {
		const tree = path.join(root, "release");
		extractRelease(tag, tree, repo);
		const copy = path.join(root, "node_modules", "@alphacoder-v0", "pi-loops");
		const dir = path.join(root, "loops");
		const agent = path.join(root, "agent");
		const project = path.join(root, "project");
		const tmp = path.join(root, "tmp");
		const pristine = path.join(root, "pristine-state");
		const pristineAgent = path.join(root, "pristine-agent");
		const pristineProject = path.join(root, "pristine-project");
		fs.mkdirSync(copy, { recursive: true });
		fs.mkdirSync(dir, { recursive: true });
		fs.mkdirSync(agent, { recursive: true });
		fs.mkdirSync(project, { recursive: true });
		fs.mkdirSync(tmp, { recursive: true });

		copyProduct(copy, tree);
		await seedState(tree, dir, project);
		fs.cpSync(dir, pristine, { recursive: true });
		fs.cpSync(agent, pristineAgent, { recursive: true });
		fs.cpSync(project, pristineProject, { recursive: true });
		const env = differentialHostEnv({ dir, agent, tmp, piPackage: piPackage() });

		const base = await bootAndProbe({ copy, env, project });
		restoreDir(pristine, dir);
		restoreDir(pristineAgent, agent);
		restoreDir(pristineProject, project);
		copyProduct(copy, headTree);
		const head = await bootAndProbe({ copy, env, project });

		const names = [...new Set([...Object.keys(base), ...Object.keys(head)])];
		const diffs = names.flatMap((probe) => diffBehavior(base[probe], head[probe]).map((diff) => ({ probe, ...diff })));
		const report = renderDifferential({ tag, probeCount: names.length, diffs });
		return { tag, base, head, diffs, report };
	} catch (error) {
		keep = true;
		if (error && typeof error === "object") error.message = `${error.message}\nworkspace kept: ${root}`;
		throw error;
	} finally {
		if (!keep) fs.rmSync(root, { recursive: true, force: true });
	}
}

/** Arguments for the differential: only the release tag is a choice. */
export function differentialArgs(argv) {
	const [flag, tag, ...extra] = argv;
	if (flag === undefined) return { tag: undefined };
	if (flag !== "--tag") throw new Error(`unknown argument ${flag}`);
	if (!tag || tag.startsWith("--")) throw new Error("--tag needs a release tag");
	if (extra.length) throw new Error(`unknown argument ${extra[0]}`);
	return { tag };
}

export async function main(argv) {
	if (argv.includes("--help") || argv.includes("-h")) {
		console.error("usage: node test/differential.mjs [--tag <vX.Y.Z>]\n\nBoots the previous release and this checkout on the same seeded state, probes shell, endpoint and snapshot behavior, and prints every difference. Differences exit 1.");
		return 0;
	}
	const { tag } = differentialArgs(argv);
	const result = await runDifferential(tag ? { tag } : {});
	process.stdout.write(result.report);
	return result.diffs.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		console.error(error?.message ?? error);
		process.exitCode = 2;
	}
}
