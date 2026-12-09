import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

export const PI_LOOPS_VERSION: string = (() => {
	try {
		return String(JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version ?? "0.0.0");
	} catch {
		return "0.0.0";
	}
})();
