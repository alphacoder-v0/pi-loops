import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { JOURNEY_PATHS, journeyChanges } from "./journey/paths.mjs";

test("[journey-paths] the files whose change runs the journeys: what the page and the request engine read, the journeys, the parity list", () => {
	assert.deepEqual(journeyChanges(["src/page-server.ts", "src/page-children.ts", "src/web/page.js", "src/window-claim.ts", "src/engine.ts", "test/journey/run.mjs", "docs/web-ui-parity.md", "src/pi-loops.ts"]).length, 8);
	assert.deepEqual(journeyChanges(["src/clock.ts", "src/store.ts", "docs/loops.md", "test/clock.test.ts", "src/web.mjs.bak", "src/engine.tsx"]), [], "a prefix is a prefix only where the list says so (a directory or a `page-`/`window-` family)");
	assert.ok(JOURNEY_PATHS.includes("src/requests.ts"));
});

test("[journey-paths] npm run journey -- --changed with a ref git does not know says so and runs nothing", () => {
	const r = spawnSync(process.execPath, [path.join("test", "journey", "lanes.mjs"), "--changed", "no-such-ref-xyz"], { encoding: "utf8" });
	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /--changed needs a ref git knows/);
});
