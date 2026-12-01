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

test("[harness-isolation] a loaded extension's HOME, agent and loops directories are the harness's own: a launcher kept on an interactive start is never a person's", { timeout: 30_000 }, async () => {
	const path = await import("node:path");
	const home = process.env.HOME;
	const ext = await loadExtension({ mode: "tui" });
	try {
		const root = path.dirname(ext.dir);
		assert.equal(process.env.HOME, root, "HOME is the harness's while the extension runs");
		assert.equal(process.env.PI_CODING_AGENT_DIR, ext.agentDir);
		assert.equal(process.env.PI_LOOPS_PAGE_CHILD, undefined, "and no page child's claim leaks in from the shell");
	} finally {
		await ext.stop();
	}
	assert.equal(process.env.HOME, home, "and HOME is put back");
});
