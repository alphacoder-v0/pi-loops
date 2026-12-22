/**
 * The hand-over with real processes: a run really in flight — the stand-in model answers with one
 * bash call that sleeps — is waited for, not cut, and the hand-over takes over after it ends.
 * The scenes and what they share: test/slow/handover-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { askHost } from "../../src/host-control-channel.ts";
import { spawnHost } from "../../src/host-control.ts";
import { pidAlive } from "../../src/lock.ts";
import { openStores } from "../../src/stores.ts";
import { addJob } from "../jobs.ts";
import { NEXT, SOON_MS, STARTS_MS, end, gone, inEnv, setVersion, skip, until, up, world } from "./handover-world.ts";

test("[handover] a run in flight is waited for, not cut: the hand-over defers until it ends, then takes over", { timeout: 180_000, skip }, async () => {
	const w = world();
	// A real run in a real host: the stand-in model of the downstream checks answers the loop's
	// prompt with one bash call that sleeps, so the run stays in flight long enough to ask for a
	// hand-over in the middle of it. #299 cut this run; #303 fixed it, and nothing pinned it with
	// the model in the loop until now.
	const portFile = path.join(w.dir, "model.port");
	const model = spawn(process.execPath, [path.join(import.meta.dirname, "..", "downstream", "fake-model.mjs"), portFile], {
		env: { ...process.env, FAKE_MODEL_TOOL_COMMAND: "sleep 20", FAKE_MODEL_LOG: path.join(w.dir, "model.log") },
		stdio: "ignore",
	});
	try {
		await until("the stand-in model listens", w, () => fs.existsSync(portFile) || undefined, STARTS_MS);
		const agentDir = w.env.PI_CODING_AGENT_DIR;
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "models.json"),
			JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${fs.readFileSync(portFile, "utf8").trim()}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model" }] } } }),
		);

		// A loop due since long ago: the host runs it once at startup, with no op that blocks.
		const stores = openStores(w.dir);
		await addJob(stores, {
			id: "cron-inflight00000000000000000001",
			name: "in-flight",
			schedule: { kind: "every", ms: 3_600_000 },
			stateful: true,
			prompt: "report",
			cwd: w.dir,
			enabled: true,
			catchUp: true,
			createdAt: "2026-01-01T00:00:00.000+00:00",
		});

		const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
		try {
			const old = await up(w, { started: first });
			// The run is in flight when the model heard the prompt; its bash call then sleeps 20 s.
			await until("the run reached the model", w, () => (fs.existsSync(path.join(w.dir, "model.log")) && fs.readFileSync(path.join(w.dir, "model.log"), "utf8").trim().length > 0) || undefined, STARTS_MS);

			setVersion(w, NEXT);
			assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "waiting" }, "a run in flight defers the hand-over: the #299 shape");
			assert.ok(pidAlive(first), "the old process stays while it waits");

			// The run ends on its own — not cut, not re-run — and then the hand-over goes.
			const closed = () =>
				stores.jobs.allRuns().filter((r) => r.jobId === "cron-inflight00000000000000000001" && r.finishedAt);
			await until("the run in flight ends", w, () => closed().length > 0 || undefined, 60_000);
			assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" }, "its end frees the hand-over");
			const now = await up(w, { not: first });
			assert.equal(now.snap.version, NEXT);
			await until("the old process is gone", w, () => gone(first), SOON_MS);

			const runs = closed();
			assert.equal(runs.length, 1, "exactly one run: the in-flight one was neither cut nor run again");
			assert.equal(runs[0].ok, true, `and it finished well: ${JSON.stringify(runs[0])}`);
		} finally {
			await end(w);
		}
	} finally {
		if (model.exitCode === null && model.signalCode === null) model.kill("SIGKILL");
		await end(w);
	}
});
