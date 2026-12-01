import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionFileName } from "../src/lease.ts";

// pi shows back-to-back info notices on one line, each replacing the one before (its showStatus);
// a warning gets a line of its own. The take-back notice tells a person that a scheduled turn in
// this conversation was stopped, so the next turn's own notice must not replace it (issue #298).
test("[takeback-notice] a window that takes its conversation from a busy background says so as a warning, which the next notice cannot replace", { timeout: 60_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const ext = await loadExtension({
		mode: "tui",
		// The conversation as a busy background left it: its file on disk, and a lease that pi-loops in
		// the background holds while a turn of it runs (`busy`). This window then takes it back.
		beforeStart: (sm) => {
			const sessionId = sm.getSessionId();
			const file = sm.getSessionFile()!;
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, `${JSON.stringify(sm.getHeader())}\n`);
			const loops = path.join(file, "..", "..", "..", "..", "loops"); // <root>/agent/sessions/<project>/<file>
			const leases = path.join(loops, "leases");
			fs.mkdirSync(leases, { recursive: true });
			const since = new Date(Date.now() - 60_000).toISOString();
			const host = { kind: "host", pid: process.pid, instance: "bg", acquiredAt: since, pushServers: [], busy: { runId: "run-x", since } };
			fs.writeFileSync(path.join(leases, `${sessionFileName(sessionId)}.json`), JSON.stringify({ v: 1, sessionId, epoch: 3, holder: host, sessionFile: file, updatedAt: since }));
		},
	});
	try {
		// A session start says what it says once pi has drawn the history (afterHistory), a moment later.
		const takeBackOf = () => ext.said.filter((s) => s.text.includes("pi-loops was answering a scheduled job in this conversation"));
		for (const end = Date.now() + 10_000; !takeBackOf().length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
		const takeBack = takeBackOf();
		assert.equal(takeBack.length, 1, `said once: ${JSON.stringify(ext.said)}`);
		assert.equal(takeBack[0].level, "warning", "a warning: pi gives it a line of its own");
	} finally {
		await ext.stop();
	}
});
