import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const PI_SCOPE = path.join("@earendil-works", "pi-coding-agent");
const hasPi = (dir) => fs.existsSync(path.join(dir, "package.json"));

function managedPi(agentDir) {
	let version;
	try {
		version = fs.readFileSync(path.join(agentDir, "install", "current-version"), "utf8").trim();
	} catch {
		return undefined;
	}
	if (!/^[0-9A-Za-z._+-]+$/.test(version) || version === "." || version === "..") return undefined;
	const dir = path.join(agentDir, "install", "releases", version, "node_modules", PI_SCOPE);
	return hasPi(dir) ? dir : undefined;
}

function piOnPath(pathEnv) {
	for (const entry of (pathEnv ?? "").split(path.delimiter)) {
		if (!entry) continue;
		try {
			const real = fs.realpathSync(path.join(entry, "pi"));
			if (fs.statSync(real).isFile()) return real;
		} catch {
			/* no pi in this directory */
		}
	}
	return undefined;
}

export function findPiPackage({ env = process.env, execPath = process.execPath, npmRoot = () => execSync("npm root -g", { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim(), platform = process.platform } = {}) {
	const looked = [];
	const told = env.PI_LOOPS_PI_PACKAGE;
	if (told) {
		if (hasPi(told)) return { dir: told, looked };
		looked.push(`${told} (PI_LOOPS_PI_PACKAGE)`);
	}
	const onPath = piOnPath(env.PATH);
	if (onPath && path.basename(onPath) === "pi" && path.basename(path.dirname(onPath)) === "bin") {
		const root = path.dirname(path.dirname(onPath));
		const found = managedPi(root);
		if (found) return { dir: found, looked };
		looked.push(`${path.join(root, "install")} (the pi on PATH, ${onPath})`);
	}
	const home = env.HOME || os.homedir();
	const agentDir = env.PI_CODING_AGENT_DIR ? env.PI_CODING_AGENT_DIR.replace(/^~(?=$|\/)/, home) : path.join(home, ".pi", "agent");
	const managed = managedPi(agentDir);
	if (managed) return { dir: managed, looked };
	looked.push(path.join(agentDir, "install"));
	const beside = path.join(path.dirname(path.dirname(execPath)), "lib", "node_modules", PI_SCOPE);
	if (hasPi(beside)) return { dir: beside, looked };
	looked.push(beside);
	if (platform === "win32") {
		for (const root of [path.dirname(execPath), env.APPDATA && path.join(env.APPDATA, "npm")]) {
			if (!root) continue;
			const there = path.join(root, "node_modules", PI_SCOPE);
			if (hasPi(there)) return { dir: there, looked };
			looked.push(there);
		}
	}
	try {
		const global = path.join(npmRoot(), PI_SCOPE);
		if (hasPi(global)) return { dir: global, looked };
		looked.push(`${global} (npm root -g)`);
	} catch {
		looked.push("npm root -g (npm did not answer)");
	}
	return { dir: undefined, looked };
}

export function noPiError(looked) {
	return new Error(`no pi package found; looked in ${looked.join(", ")}. Set PI_LOOPS_PI_PACKAGE to the directory of your @earendil-works/pi-coding-agent install`);
}

let pkg;
export function piPackage() {
	if (pkg) return pkg;
	const { dir, looked } = findPiPackage();
	if (!dir) throw noPiError(looked);
	return (pkg = dir);
}
const MAP = {
	"@earendil-works/pi-coding-agent": "dist/index.js",
	"@earendil-works/pi-ai": "node_modules/@earendil-works/pi-ai/dist/index.js",
	"@earendil-works/pi-agent-core": "node_modules/@earendil-works/pi-agent-core/dist/index.js",
	"@earendil-works/pi-tui": "node_modules/@earendil-works/pi-tui/dist/index.js",
	typebox: "node_modules/typebox/build/index.mjs",
};
function piFile(rel) {
	const dir = piPackage();
	const nested = path.join(dir, rel);
	if (!rel.startsWith("node_modules/") || fs.existsSync(nested)) return nested;
	let real = dir;
	try {
		real = fs.realpathSync(dir);
	} catch {
		/* not there: the nested path is as good an answer */
	}
	const root = path.dirname(path.dirname(real));
	if (path.basename(root) !== "node_modules") return nested;
	const beside = path.join(root, rel.slice("node_modules/".length));
	return fs.existsSync(beside) ? beside : nested;
}
export function piAliases() {
	const out = {};
	for (const [specifier, rel] of Object.entries(MAP)) {
		const file = piFile(rel);
		if (fs.existsSync(file)) out[specifier] = file;
	}
	return out;
}
export async function resolve(specifier, context, next) {
	const rel = MAP[specifier];
	if (rel) {
		const file = piFile(rel);
		if (fs.existsSync(file)) return { url: pathToFileURL(file).href, shortCircuit: true };
	}
	return next(specifier, context);
}
