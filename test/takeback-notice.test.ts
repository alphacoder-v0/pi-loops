import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionFileName } from "../src/lease.ts";

test("[takeback-notice] a window that takes its conversation from a busy background says so as a warning, which the next notice cannot replace", { timeout: 60_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const ext = await loadExtension({
		mode: "tui",
		beforeStart: (sm) => {
			const sessionId = sm.getSessionId();
			const file = sm.getSessionFile()!;
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, `${JSON.stringify(sm.getHeader())}\n`);
			const loops = path.join(file, "..", "..", "..", "..", "loops");
			const leases = path.join(loops, "leases");
			fs.mkdirSync(leases, { recursive: true });
			const since = new Date(Date.now() - 60_000).toISOString();
			const host = { kind: "host", pid: process.pid, instance: "bg", acquiredAt: since, pushServers: [], busy: { runId: "run-x", since } };
			fs.writeFileSync(path.join(leases, `${sessionFileName(sessionId)}.json`), JSON.stringify({ v: 1, sessionId, epoch: 3, holder: host, sessionFile: file, updatedAt: since }));
		},
	});
	try {
		const takeBackOf = () => ext.said.filter((s) => s.text.includes("pi-loops was answering a scheduled job in this conversation"));
		for (const end = Date.now() + 10_000; !takeBackOf().length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
		const takeBack = takeBackOf();
		assert.equal(takeBack.length, 1, `said once: ${JSON.stringify(ext.said)}`);
		assert.equal(takeBack[0].level, "warning", "a warning: pi gives it a line of its own");
	} finally {
		await ext.stop();
	}
});
