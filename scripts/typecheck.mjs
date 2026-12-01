// Type-check src/ against the installed pi (its bundled type definitions), no local deps. pi is found
// the way the runtime finds it (src/pi-resolver.mjs): PI_LOOPS_PI_PACKAGE, a managed install, global.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { piTypes } from "./pi-types.mjs";

const { typeRoots, paths } = piTypes();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loops-tsc-"));
const tsconfig = {
	compilerOptions: {
		target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, noUnusedLocals: true,
		skipLibCheck: true, allowImportingTsExtensions: true, types: ["node"], typeRoots, baseUrl: ".",
		paths,
	},
	include: [path.join(process.cwd(), "src/**/*.ts")],
};
fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));
const r = spawnSync("npx", ["-y", "-p", "typescript@5", "tsc", "-p", path.join(dir, "tsconfig.json")], { stdio: "inherit" });
fs.rmSync(dir, { recursive: true, force: true });
process.exit(r.status ?? 1);
