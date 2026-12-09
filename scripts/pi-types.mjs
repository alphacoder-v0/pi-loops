import * as fs from "node:fs";
import * as path from "node:path";
import { piPackage } from "../src/pi-resolver.mjs";

export function piTypes() {
	let pkg;
	try {
		pkg = piPackage();
	} catch (err) {
		console.error(`${err?.message ?? err}; or npm i -g @earendil-works/pi-coding-agent`);
		process.exit(1);
	}
	const hoisted = path.dirname(path.dirname(fs.realpathSync(pkg)));
	const nm = fs.existsSync(path.join(pkg, "node_modules")) || path.basename(hoisted) !== "node_modules" ? path.join(pkg, "node_modules") : hoisted;
	return {
		pkg,
		nm,
		typeRoots: [path.join(nm, "@types")],
		paths: {
			"@earendil-works/pi-coding-agent": [path.join(pkg, "dist/index.d.ts")],
			"@earendil-works/pi-tui": [path.join(nm, "@earendil-works/pi-tui/dist/index.d.ts")],
			"@earendil-works/pi-ai": [path.join(nm, "@earendil-works/pi-ai/dist/index.d.ts")],
			"@earendil-works/pi-agent-core": [path.join(nm, "@earendil-works/pi-agent-core/dist/index.d.ts")],
			typebox: [path.join(nm, "typebox/build/index.d.mts")],
		},
	};
}
