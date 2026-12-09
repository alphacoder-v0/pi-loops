import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { piAliases, piPackage } from "./pi-resolver.mjs";

export function needsJiti(entryPath) {
	return path.resolve(entryPath).split(path.sep).includes("node_modules");
}

function jitiEntry() {
	let dir;
	try {
		dir = piPackage();
	} catch (err) {
		throw new Error(`could not work out where pi is installed (${err?.message ?? err}); set PI_LOOPS_PI_PACKAGE to its package directory`);
	}
	try {
		return createRequire(path.join(dir, "package.json")).resolve("jiti");
	} catch {
		const missing = fs.existsSync(path.join(dir, "package.json")) ? "" : " — and no pi package is there at all";
		throw new Error(
			`this copy is installed under node_modules, where Node will not strip TypeScript, so it needs the jiti that ships inside pi${missing}.\n` +
				`  pi package: ${dir}\n` +
				`  looked for: ${path.join(dir, "node_modules", "jiti")}\n` +
				`  set PI_LOOPS_PI_PACKAGE to the directory of your @earendil-works/pi-coding-agent install`,
		);
	}
}

export async function importTs(parentUrl, specifier) {
	const entry = fileURLToPath(new URL(specifier, parentUrl));
	if (!needsJiti(entry)) return await import(pathToFileURL(entry).href);
	const { createJiti } = await import(pathToFileURL(jitiEntry()).href);
	return await createJiti(parentUrl, { moduleCache: false, alias: piAliases() }).import(entry);
}
