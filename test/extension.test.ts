import { test } from "node:test";
import assert from "node:assert/strict";
import { loadExtension } from "./extension-harness.ts";

test("[harness] the extension loads into a session of its own, registers its commands and tools, and answers /cron", { timeout: 30_000 }, async () => {
	const ext = await loadExtension();
	try {
		for (const name of ["cron", "triggers", "inbox", "goal", "pi-loops", "recipe"]) assert.ok(ext.commands.has(name), `/${name} is registered`);
		assert.ok(ext.tools.size > 3, `tools: ${[...ext.tools.keys()].join(", ")}`);
		await ext.command("cron", "list");
		assert.match(ext.text(), /Loops: none/, ext.text());
	} finally {
		await ext.stop();
	}
});
