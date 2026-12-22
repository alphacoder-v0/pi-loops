import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { formatLocal } from "../src/schedule.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ALREADY_LEAVING, NOT_LEAVING, API_KEY_REFUSAL, CONTROL_TIMEOUT_MS, HOST_SOCKET, type HostRequest, type HostSnapshot, askHost, channelNeedsRebind, healHostChannel, hostSocketPath, recentRun, renderHostSnapshot, keepNotice, noticesToShow, parseRingNote, ringHost, serveHostChannel, stopRun, type Notice } from "../src/host-control-channel.ts";

const snapshot = (): HostSnapshot => ({
	pid: 4242,
	host: "the-box",
	startedAt: "2026-09-09T05:00:00.000Z",
	model: "openai-codex/gpt-5.5",
	version: "0.23.0",
	sessions: [{ sessionId: "424aba43-0000", pid: 939915, mode: "tui" }],
	runs: [{ runId: "run-abcdef0123456789", label: "nightly", jobId: "cron-1", startedAt: "2026-09-09T05:01:00.000Z", promptPreview: "check the repo" }],
	checks: [{ traceId: "0123abcd-0000", sourceLabel: "local:dynamic", eventLabel: "check", startedAt: "2026-09-09T05:02:00.000Z", cwd: "/work/api" }],
	jobs: { enabled: 2, total: 3 },
	rules: { enabled: 1, total: 1 },
	inboxNew: 4,
	mcp: [{ name: "hub", state: "connected" }],
});

test("a watcher can see what the host is doing and interrupt it, over a private socket", async () => {
	const dir = tmp("pi-loops-chan-");
	const aborted: string[] = [];
	let stopped: string | undefined;
	const asked: unknown[] = [];
	const server = serveHostChannel(dir, { status: snapshot, stopRun: (id) => (aborted.push(`run:${id}`), { stopping: "run" }), abortCheck: (id) => (aborted.push(`check:${id}`), false), stop: (reason) => (stopped = reason), run: async (jobId, requestedBy) => (asked.push(requestedBy), jobId === "cron-ok" ? true : "is no longer in the store") });
	try {
		// `listen()` binds a tick after the call returns; a client asking sooner than any real one
		// would just sees no host.
		await new Promise((r) => setTimeout(r, 60));
		const status = await askHost(dir, { op: "status" });
		assert.equal(status?.ok, true);
		assert.equal((status as any).snapshot.pid, 4242);
		assert.equal((status as any).snapshot.runs[0].label, "nightly");

		assert.equal(((await askHost(dir, { op: "abort", runId: "run-x" })) as any).aborted, true);
		assert.equal(((await askHost(dir, { op: "abort", traceId: "trace-y" })) as any).aborted, false, "an id nothing is running under reports false");
		assert.deepEqual(aborted, ["run:run-x", "check:trace-y"]);

		// `/cron run <loop>` in a window: the host runs it, or says why not in /cron run's own words.
		assert.equal(((await askHost(dir, { op: "run", jobId: "cron-ok" })) as any).ran, true);
		assert.equal(((await askHost(dir, { op: "run", jobId: "cron-gone" })) as any).ran, "is no longer in the store");
		// Who asked travels with the request, so the run's card goes to that conversation; a request
		// from an older window has no such field and runs as it always did.
		assert.equal(((await askHost(dir, { op: "run", jobId: "cron-ok", requestedBy: { sessionId: "conv-b" } })) as any).ran, true);
		assert.deepEqual(asked, [undefined, undefined, { sessionId: "conv-b" }]);
		const malformed = await askHost(dir, { op: "run", jobId: "cron-ok", requestedBy: { sessionId: 7 } } as any);
		assert.equal(malformed?.ok, false, "a requestedBy that is not a conversation id is refused at the channel");
		assert.match((malformed as any).error, /requestedBy/);
		assert.equal(asked.length, 3, "and never reaches the scheduler");

		const bad = await askHost(dir, { op: "wat" } as any);
		assert.equal(bad?.ok, false);
		assert.match((bad as any).error, /unknown op/);

		// Only the user who owns the host can read it.
		assert.equal(fs.statSync(path.join(dir, HOST_SOCKET)).mode & 0o777, 0o600);

		assert.equal((await askHost(dir, { op: "upgrade" }))?.ok, true, "a newer window asks it to make way");
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(stopped, "upgrade");
	} finally {
		server.close();
	}
});

test("a stop says why, one without a reason is a plain stop, and only the first one leaves", async () => {
	const ask = async (requests: HostRequest[]) => {
		const dir = tmp("pi-loops-chan-reason-");
		const stops: string[] = [];
		const server = serveHostChannel(dir, { status: snapshot, stopRun: () => ({ finished: true }), abortCheck: () => false, stop: (reason) => void stops.push(reason) });
		try {
			await new Promise((r) => setTimeout(r, 60));
			const answers = [];
			for (const req of requests) answers.push(await askHost(dir, req));
			await new Promise((r) => setTimeout(r, 120));
			return { stops, answers };
		} finally {
			server.close();
		}
	};
	assert.deepEqual((await ask([{ op: "stop" }])).stops, ["stop"], "as every sender before 0.24 asks");
	assert.deepEqual((await ask([{ op: "stop", reason: "stop" }])).stops, ["stop"]);
	assert.deepEqual((await ask([{ op: "stop", reason: "restart" }])).stops, ["restart"]);
	assert.deepEqual((await ask([{ op: "stop", reason: "upgrade" }])).stops, ["upgrade"]);
	assert.deepEqual((await ask([{ op: "stop", reason: "wat" } as any])).stops, ["stop"], "a reason it does not know is a plain stop");

	// A window that finds the older version asks again every tick while it waits for a turn.
	const again = await ask([{ op: "upgrade" }, { op: "upgrade" }, { op: "stop", reason: "restart" }]);
	assert.deepEqual(again.stops, ["upgrade"], "the wait is not started again");
	assert.deepEqual(again.answers, [{ ok: true }, { ok: true, note: ALREADY_LEAVING }, { ok: true, note: ALREADY_LEAVING }]);
	assert.equal(ALREADY_LEAVING, "already leaving");
	assert.deepEqual((await ask([{ op: "stop", reason: "restart" }, { op: "stop", reason: "restart" }, { op: "upgrade" }])).stops, ["restart"], "nor by a second restart");

	// A person's plain stop during that wait ends it: it leaves now, inside the CLI's own 15 s.
	const cut = await ask([{ op: "upgrade" }, { op: "stop" }, { op: "stop" }, { op: "upgrade" }]);
	assert.deepEqual(cut.stops, ["upgrade", "stop"], "the stop reaches the process once, and starts no wait");
	assert.deepEqual(cut.answers, [{ ok: true }, { ok: true, note: ALREADY_LEAVING }, { ok: true, note: ALREADY_LEAVING }, { ok: true, note: ALREADY_LEAVING }]);
	assert.deepEqual((await ask([{ op: "stop", reason: "restart" }, { op: "stop" }])).stops, ["restart", "stop"]);
	assert.deepEqual((await ask([{ op: "stop" }, { op: "stop" }])).stops, ["stop"], "a plain stop that is already leaving is not asked twice");
});

test("[handover] a process that refuses to leave answers not leaving and is not stopped; one that leaves is told before its answer goes out", async () => {
	const dir = tmp("pi-loops-chan-stays-");
	const seen: string[] = [];
	let stays = true;
	const server = serveHostChannel(dir, { status: snapshot, stopRun: () => ({ finished: true }), abortCheck: () => false, stop: (reason) => void seen.push(`stop:${reason}`), leaves: (reason) => (seen.push(`leaves:${reason}`), !stays) });
	try {
		await new Promise((r) => setTimeout(r, 60));
		assert.deepEqual(await askHost(dir, { op: "upgrade" }), { ok: true, note: NOT_LEAVING });
		assert.equal(NOT_LEAVING, "not leaving");
		await new Promise((r) => setTimeout(r, 120));
		assert.deepEqual(seen, ["leaves:upgrade"], "it was asked, and nothing stopped it");
		// A refusal is no leave: the next request is the first one again.
		stays = false;
		seen.length = 0;
		assert.deepEqual(await askHost(dir, { op: "upgrade" }), { ok: true });
		// `stop` runs 50 ms after the request, so that the answer goes out first. The process is told at the
		// request: a timer of its own that fires in those 50 ms finds that it is leaving.
		assert.equal(seen[0], "leaves:upgrade", "told by the time the request is answered");
		await new Promise((r) => setTimeout(r, 120));
		assert.deepEqual(seen, ["leaves:upgrade", "stop:upgrade"]);
		assert.deepEqual(await askHost(dir, { op: "upgrade" }), { ok: true, note: ALREADY_LEAVING });
		assert.equal(seen.length, 2, "a process that is leaving is not asked again");
	} finally {
		server.close();
	}
});

test("[handover] handover is answered from its handler, and a process without one answers unknown op", async () => {
	const withHandler = tmp("pi-loops-chan-handover-");
	let asked = 0;
	const answers = ["go", "under way", "none"] as const;
	const server = serveHostChannel(withHandler, { status: snapshot, stopRun: () => ({ finished: true }), abortCheck: () => false, stop: () => undefined, handover: () => answers[asked++] });
	const without = tmp("pi-loops-chan-handover-");
	let stopped = 0;
	const older = serveHostChannel(without, { status: snapshot, stopRun: () => ({ finished: true }), abortCheck: () => false, stop: () => void stopped++ });
	try {
		await new Promise((r) => setTimeout(r, 60));
		assert.deepEqual(await askHost(withHandler, { op: "handover" }), { ok: true, handover: "go" });
		assert.deepEqual(await askHost(withHandler, { op: "handover" }), { ok: true, handover: "under way" });
		assert.deepEqual(await askHost(withHandler, { op: "handover" }), { ok: true, handover: "none" });
		assert.equal(asked, 3);
		// A pi-loops in the background from before this op: what `pi-loops upgrade` reads as "cannot restart itself".
		assert.deepEqual(await askHost(without, { op: "handover" }), { ok: false, error: 'unknown op "handover"' });
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(stopped, 0, "and it is not asked to leave");
	} finally {
		server.close();
		older.close();
	}
});

test("[handover] pi-loops status says a hand-over that waits or failed after the version line, and nothing without one", () => {
	const plain = renderHostSnapshot(snapshot());
	const waiting = renderHostSnapshot({ ...snapshot(), handover: { line: "pi-loops 0.24.6 is installed; taking over when the run or turn in flight ends, at 14:35 at the latest" } });
	assert.deepEqual(waiting, [plain[0], plain[1], "  pi-loops 0.24.6 is installed; taking over when the run or turn in flight ends, at 14:35 at the latest", ...plain.slice(2)]);
	const failed = renderHostSnapshot({ ...snapshot(), startedBy: "pid 7", handover: { line: "pi-loops 0.24.6 is installed but did not start (exit 78); 0.23.0 keeps running; next try 14:05", failed: true } });
	assert.equal(failed[2], "  ! pi-loops 0.24.6 is installed but did not start (exit 78); 0.23.0 keeps running; next try 14:05");
	assert.equal(failed[3], "  started by pid 7");
	// It arrived over a socket: a line that would repaint the terminal is printed plain.
	assert.equal(renderHostSnapshot({ ...snapshot(), handover: { line: "a\u001b[2Jb" } })[2], "  a [2Jb");
	assert.equal(plain.some((l) => l.includes("is installed")), false, "a snapshot without the field, as an older pi-loops sends it, prints as before");
});

test("the page's three ops answer over the socket, and page-open refuses what would not be a window", async () => {
	const dir = tmp("pi-loops-chan-");
	const opened: unknown[] = [];
	const server = serveHostChannel(dir, {
		status: snapshot,
		stopRun: () => ({ finished: true }),
		abortCheck: () => false,
		stop: () => undefined,
		run: async () => true,
		ring: () => undefined,
		pageOpen: async (req) => (opened.push(req), { url: "http://127.0.0.1:4173/c/s1/", sessionId: "s1", openKey: "k1", reused: true, ignoredArgs: ["--model", "x"] }),
		pair: () => ({ code: "654321", addresses: ["http://192.168.1.5:4173/"] }),
	});
	try {
		await new Promise((r) => setTimeout(r, 60));
		const cwd = tmp("pi-loops-chan-cwd-");
		assert.deepEqual(await askHost(dir, { op: "page-open", cwd, sessionId: "s1", piArgs: ["--model", "x"] }), { ok: true, url: "http://127.0.0.1:4173/c/s1/", sessionId: "s1", openKey: "k1", reused: true, ignoredArgs: ["--model", "x"] });
		assert.deepEqual(opened, [{ cwd, sessionId: "s1", sessionFile: undefined, piArgs: ["--model", "x"] }]);
		for (const flag of ["--mode", "-p", "--print", "--session-dir"]) {
			assert.deepEqual(await askHost(dir, { op: "page-open", cwd, piArgs: ["--model", "x", flag, "json"] }), { ok: false, error: `${flag} would make the child something other than a window` });
		}
		assert.deepEqual(await askHost(dir, { op: "page-open", cwd, piArgs: ["--mode=json"] }), { ok: false, error: "--mode would make the child something other than a window" });
		// A key on pi's command line would be written into pages/ and kept for the next start.
		for (const args of [["--api-key", "sk-secret"], ["--api-key=sk-secret"]]) {
			assert.deepEqual(await askHost(dir, { op: "page-open", cwd, piArgs: ["--model", "x", ...args] }), { ok: false, error: API_KEY_REFUSAL });
		}
		assert.deepEqual(await askHost(dir, { op: "page-open", cwd: "relative/dir", piArgs: [] }), { ok: false, error: "page-open needs cwd, an absolute path to a directory" });
		assert.deepEqual(await askHost(dir, { op: "page-open", cwd: path.join(cwd, "not-there"), piArgs: [] }), { ok: false, error: "page-open needs cwd, an absolute path to a directory" });
		assert.equal(opened.length, 1, "nothing refused reached the page");
		assert.deepEqual(await askHost(dir, { op: "pair" }), { ok: true, code: "654321", addresses: ["http://192.168.1.5:4173/"] });
	} finally {
		server.close();
	}
});

test("the control socket gives page-open 30 s and every other op 10 s", async () => {
	assert.deepEqual(CONTROL_TIMEOUT_MS, { "page-open": 30_000, other: 10_000 }, "page-open may reap an orphan for 15 s and wait for pi as long again");
	const dir = tmp("pi-loops-chan-");
	const after = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
	const handlers = {
		status: snapshot,
		stopRun: () => ({ finished: true }),
		abortCheck: () => false,
		stop: () => undefined,
		run: () => after(300, true as const),
		ring: () => undefined,
		pageOpen: () => after(300, { url: "http://127.0.0.1:4173/c/s1/", sessionId: "s1", openKey: "k1" }),
		pair: () => ({ code: "1", addresses: [] }),
	};
	// The same table, scaled down: an answer slower than `other` and faster than `page-open`.
	const server = serveHostChannel(dir, handlers, undefined, { "page-open": 1_000, other: 100 });
	try {
		await new Promise((r) => setTimeout(r, 60));
		const cwd = tmp("pi-loops-chan-cwd-");
		assert.equal((await askHost(dir, { op: "page-open", cwd, piArgs: [] }, 2_000))?.ok, true, "a slow page-open is answered");
		assert.equal(await askHost(dir, { op: "run", jobId: "cron-1" }, 2_000), undefined, "a run as slow is dropped at 10 s, as before");
	} finally {
		server.close();
	}
});

test("a pi-loops waiting on page-open settles when pi-loops drops the connection, rather than exiting mid-wait", async () => {
	const dir = tmp("pi-loops-chan-");
	const server = serveHostChannel(
		dir,
		{ status: snapshot, stopRun: () => ({ finished: true }), abortCheck: () => false, stop: () => undefined, run: async () => true, ring: () => undefined, pageOpen: () => new Promise(() => undefined), pair: () => ({ code: "1", addresses: [] }) },
		undefined,
		{ "page-open": 300, other: 100 },
	);
	try {
		await new Promise((r) => setTimeout(r, 60));
		// Its own process, as `pi-loops` is: nothing but this wait keeps that event loop alive.
		const channel = pathToFileURL(path.join(process.cwd(), "src", "host-control-channel.ts")).href;
		const script = `const { askHost } = await import(${JSON.stringify(channel)}); const res = await askHost(process.env.DIR, { op: "page-open", cwd: process.env.DIR, piArgs: [] }, 5000); console.log(JSON.stringify(res ?? null));`;
		const run = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
			const child = execFile(process.execPath, ["--import", path.join(process.cwd(), "src", "register-pi.mjs"), "--input-type=module", "-e", script], { env: { ...process.env, DIR: dir }, timeout: 15_000 }, (_err, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }));
		});
		assert.equal(run.code, 0, run.stderr);
		assert.equal(run.stdout.trim(), "null", "no answer, said as no answer");
	} finally {
		server.close();
	}
});

test("the page line counts its open conversations, says why it waits, and a page conversation says so", () => {
	const line = (s: Partial<HostSnapshot>) => renderHostSnapshot({ ...snapshot(), ...s }).filter((l) => l.startsWith("  page:"));
	assert.deepEqual(line({ page: "http://127.0.0.1:4173/", pageOpen: 0 }), ["  page: http://127.0.0.1:4173/ · no conversation open"]);
	assert.deepEqual(line({ page: "http://127.0.0.1:4173/", pageOpen: 1 }), ["  page: http://127.0.0.1:4173/ · 1 open conversation"]);
	assert.deepEqual(line({ page: "http://127.0.0.1:4173/", pageOpen: 3 }), ["  page: http://127.0.0.1:4173/ · 3 open conversations"]);
	assert.deepEqual(line({ pageWaiting: "waiting for 127.0.0.1:4173 (an older pi-loops page holds it)" }), ["  page: waiting for 127.0.0.1:4173 (an older pi-loops page holds it)"]);
	assert.deepEqual(line({}), [], "no page and no reason: no line");
	const held = renderHostSnapshot({ ...snapshot(), sessions: [{ sessionId: "abcdef12-0000", pid: 77, mode: "rpc", page: { tabs: 2, idleMs: 5 * 60_000 } }] });
	assert.ok(held.includes("  conversation abcdef12-0000 open in the page (pid 77, 2 tabs, idle 5m)"), held.join("\n"));
});

test("pi-loops status tells conversations apart by their title or first message", () => {
	const lines = renderHostSnapshot({
		...snapshot(),
		sessions: [
			{ sessionId: "01a19f65-9e05-74c8", pid: 10, mode: "tui", title: "fix the login bug" },
			{ sessionId: "01a19f65-aaaa-74c8", pid: 11, mode: "rpc", page: { tabs: 1, idleMs: 5 * 60_000 }, title: "write\u0007 the docs" },
			{ sessionId: "01a19f66-0000", pid: 12, mode: "tui" },
		],
	});
	assert.ok(lines.includes('  conversation 01a19f65-9e05 "fix the login bug" open in pid 10 (tui)'), lines.join("\n"));
	assert.ok(lines.includes('  conversation 01a19f65-aaaa "write  the docs" open in the page (pid 11, 1 tab, idle 5m)'), "a control character in a title reaches no terminal");
	assert.ok(lines.includes("  conversation 01a19f66-0000 open in pid 12 (tui)"), "no title known: the id alone, as before");
});

test("asking a directory with no host answers nothing rather than hanging", async () => {
	const dir = tmp("pi-loops-nochan-");
	assert.equal(await askHost(dir, { op: "status" }, 200), undefined);
	// A socket file left behind by a crashed host is not a listener either.
	fs.writeFileSync(path.join(dir, HOST_SOCKET), "");
	assert.equal(await askHost(dir, { op: "status" }, 200), undefined);
});

test("the snapshot renders the lines a watcher needs", () => {
	const lines = renderHostSnapshot(snapshot()).join("\n");
	assert.match(lines, /pid 4242 on the-box/);
	assert.match(lines, /pi-loops 0\.23\.0 · 2\/3 loops, 1\/1 rules enabled · inbox: 4 new/);
	assert.match(lines, /conversation 424aba43-0000 open in pid 939915 \(tui\)/, "which windows hold which conversations");
	assert.match(lines, /running nightly \(run-abcdef01\)/);
	assert.match(lines, /checking local:dynamic\/check/);
	assert.match(lines, /mcp hub: connected/);
	const idle = renderHostSnapshot({ ...snapshot(), runs: [], checks: [] }).join("\n");
	assert.match(idle, /nothing running right now/);
});

test("pi-loops status says every time in the one local format, and keeps a stamp it cannot read as it is", () => {
	const local = (iso: string) => formatLocal(Date.parse(iso));
	const lines = renderHostSnapshot(snapshot()).join("\n");
	assert.match(lines, new RegExp(`started ${local("2026-09-09T05:00:00.000Z")},`), "the start");
	assert.match(lines, new RegExp(`since ${local("2026-09-09T05:01:00.000Z")}: check the repo`), "a running run");
	assert.match(renderHostSnapshot({ ...snapshot(), runs: [], checks: [], nextDue: "2026-09-09T06:00:00.000Z" }).join("\n"), new RegExp(`next due ${local("2026-09-09T06:00:00.000Z")}`));
	assert.doesNotMatch(lines, /\d{4}-\d{2}-\d{2}T\d{2}:/, "no ISO stamp");
	assert.match(renderHostSnapshot({ ...snapshot(), startedAt: "whenever" }).join("\n"), /started whenever,/);
});

test("a deeply nested loops directory still gets a control channel", async () => {
	// A unix socket path is capped at 108 bytes (sockaddr_un.sun_path). `PI_LOOPS_DIR` under a few
	// levels of temp directory goes past that, and `listen()` then fails with EINVAL — the host runs
	// on with no control channel, and `pi-loops host status` reports a healthy host as "not
	// answering". Observed with a 113-byte path.
	const root = tmp("pi-loops-deep-");
	const dir = path.join(root, "a".repeat(40), "b".repeat(40), "loops");
	fs.mkdirSync(dir, { recursive: true });
	assert.ok(Buffer.byteLength(path.join(dir, HOST_SOCKET)) > 108, "the naive path is over the limit");

	const chosen = hostSocketPath(dir);
	assert.ok(Buffer.byteLength(chosen) <= 108, `${chosen} fits`);
	// Two directories must not share a socket, and the same directory must always resolve the same.
	assert.equal(hostSocketPath(dir), chosen);
	assert.notEqual(hostSocketPath(path.join(root, "other")), chosen);
	// A short path is left exactly where it was, so nothing moves for an ordinary install.
	const shallow = tmp("pi-loops-shallow-");
	assert.equal(hostSocketPath(shallow), path.join(shallow, HOST_SOCKET));

	let stopped = false;
	const server = serveHostChannel(dir, { status: snapshot, stopRun: () => ({ stopping: "run" }), abortCheck: () => false, stop: () => (stopped = true) });
	try {
		await new Promise((r) => setTimeout(r, 60));
		const answer = await askHost(dir, { op: "status" });
		assert.ok(answer?.ok, `the host answers from a deep directory: ${JSON.stringify(answer)}`);
		assert.equal((answer as any).snapshot.pid, 4242);
		assert.equal(stopped, false);
	} finally {
		server.close();
		fs.rmSync(chosen, { force: true });
	}
});

test("the fallback socket lives in a directory this user owns, not loose in /tmp", () => {
	const root = tmp("pi-loops-deep2-");
	const dir = path.join(root, "c".repeat(40), "d".repeat(40), "loops");
	fs.mkdirSync(dir, { recursive: true });
	const chosen = hostSocketPath(dir);
	// Not directly in the shared temp directory: this socket accepts abort and stop, and a
	// predictable path there is a path any local account can bind first.
	assert.notEqual(path.dirname(chosen), os.tmpdir(), chosen);
	assert.match(path.basename(path.dirname(chosen)), /^pi-loops-/);
	// Starting the channel creates that directory closed to everyone else.
	const server = serveHostChannel(dir, { status: snapshot, stopRun: () => ({ stopping: "run" }), abortCheck: () => false, stop: () => {} });
	try {
		const mode = fs.lstatSync(path.dirname(chosen)).mode & 0o777;
		assert.equal(mode & 0o077, 0, `0${mode.toString(8)} is not private`);
	} finally {
		server.close();
		fs.rmSync(chosen, { force: true });
	}
});

test("a socket someone else left at that path is not treated as the host", async () => {
	const dir = tmp("pi-loops-squat-");
	const socketPath = path.join(dir, HOST_SOCKET);
	// Stand in for another account's process holding the path: a plain server that answers "ok" to
	// anything. `host stop` would have believed it and never signalled the real host.
	const squatter = net.createServer((c) => c.end(JSON.stringify({ ok: true, aborted: true }) + "\n"));
	await new Promise((r) => squatter.listen(socketPath, () => r(undefined)));
	try {
		// Same uid here — the test cannot become another user — so the check that must hold is the
		// server's: it refuses to take over a socket it did not create.
		const answer = await askHost(dir, { op: "status" });
		assert.equal(answer?.ok, true, "a socket owned by this uid does answer");
		const logs: string[] = [];
		const server = serveHostChannel(dir, { status: snapshot, stopRun: () => ({ stopping: "run" }), abortCheck: () => false, stop: () => {} }, (m) => logs.push(m));
		server.close();
		assert.equal(logs.length, 0, "an existing socket of our own is reclaimed, not refused");
	} finally {
		squatter.close();
		fs.rmSync(socketPath, { force: true });
	}
});

test("a window shows each warning from the background once: its own project's and the machine's, and on its first look only the recent ones", () => {
	const now = Date.parse("2026-10-30T12:00:00Z");
	const ago = (min: number) => new Date(now - min * 60_000).toISOString();
	const notices = [
		{ seq: 1, at: ago(60), text: "an hour old", cwd: "/a" },
		{ seq: 2, at: ago(2), text: "cron nightly: parked after 3 interrupted runs", cwd: "/a" },
		{ seq: 3, at: ago(1), text: "another project's", cwd: "/b" },
	];
	const same = (a: string, b: string) => a === b;
	// A window opened after the background process said something still hears what is recent.
	const first = noticesToShow(notices, undefined, 42, "/a", same, now);
	assert.deepEqual(first.show.map((n) => n.text), ["cron nightly: parked after 3 interrupted runs"]);
	const later = [...notices, { seq: 4, at: ago(0), text: "budget reached" }];
	const next = noticesToShow(later, first.seen, 42, "/a", same, now);
	assert.deepEqual(next.show.map((n) => n.text), ["budget reached"], "each once, the machine's too");
	assert.deepEqual(noticesToShow(later, next.seen, 42, "/a", same, now).show, []);
	// A new background process numbers from 1 again; its notices are all new to this window.
	const restarted = noticesToShow([{ seq: 1, at: ago(0), text: "fresh", cwd: "/a" }], next.seen, 43, "/a", same, now);
	assert.deepEqual(restarted.show.map((n) => n.text), ["fresh"]);
});

test("the background process keeps one notice per text an hour, so a broken store is said once, not every tick", () => {
	const kept: Notice[] = [];
	const now = Date.parse("2026-10-30T12:00:00Z");
	let seq = 0;
	seq = keepNotice(kept, seq, "cannot read jobs: broken", undefined, now);
	seq = keepNotice(kept, seq, "cannot read jobs: broken", undefined, now + 30_000);
	assert.equal(kept.length, 1);
	seq = keepNotice(kept, seq, "cannot read jobs: broken", undefined, now + 61 * 60_000);
	assert.equal(kept.length, 2, "and again after an hour");
	keepNotice(kept, seq, "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 leaked", "/a", now);
	assert.doesNotMatch(kept.at(-1)!.text, /sk-ant-api03-abcdef/, "redacted before it is kept");
	for (let i = 0; i < 60; i++) keepNotice(kept, i + 10, `n${i}`, undefined, now);
	assert.equal(kept.length, 50, "at most 50");
});

test("ring accepts request: and lease: notes and refuses anything else", async () => {
	const dir = tmp("pi-loops-ring-");
	const rang: string[] = [];
	let wakes = 0;
	const server = serveHostChannel(dir, { status: snapshot, stopRun: () => ({ stopping: "run" }), abortCheck: () => false, stop: () => {}, run: async () => true, ring: (sid) => void rang.push(sid), wake: () => wakes++ });
	try {
		await new Promise((r) => setTimeout(r, 60));
		assert.equal((await askHost(dir, { op: "ring", note: "request:424aba43-0000" }))?.ok, true);
		assert.equal((await askHost(dir, { op: "ring", note: "lease:424aba43-0000" }))?.ok, true);
		assert.deepEqual(rang, ["424aba43-0000", "424aba43-0000"], "the session is rung, whichever store changed");
		assert.equal((await askHost(dir, { op: "ring", note: "answer" }))?.ok, true);
		assert.equal(wakes, 1, "an answer note wakes the automation queue");
		assert.deepEqual(rang.length, 2, "and rings no session");
		for (const note of ["request:../x", "request:", "lease:", "request:/etc/passwd", "lease:a b", "status", "answer:x", "answer:", `request:${"x".repeat(500)}`, 42, undefined]) {
			const answer = await askHost(dir, { op: "ring", note } as any);
			assert.equal(answer?.ok, false, `refused: ${JSON.stringify(note)?.slice(0, 40)}`);
			assert.match((answer as any).error, /request:<session> or lease:<session>/);
		}
		assert.equal(rang.length, 2, "a refused note rings nothing");
		assert.equal(wakes, 1, "or wakes anything");
		assert.deepEqual(parseRingNote("answer"), { kind: "answer" });
		assert.deepEqual(parseRingNote("lease:s1"), { kind: "lease", sessionId: "s1" });
		assert.equal(parseRingNote("request:s1\nlease:s2"), undefined, "one note, one line");
		// A producer with no host listening loses nothing but the ring.
		await ringHost(tmp("pi-loops-noring-"), "request:s1");
	} finally {
		server.close();
	}
});

test("the snapshot says in plain words what waits for each conversation: how many, how old, what could not be delivered and where it runs", () => {
	const now = Date.parse("2026-09-09T06:00:00.000Z");
	const requests = [
		{ sessionId: "424aba43-0000", count: 2, oldest: "2026-09-09T05:55:00.000Z", dead: 1, holder: { kind: "terminal" as const, pid: 939915 } },
		{ sessionId: "7a1c0000-0000", count: 1, oldest: "2026-09-09T03:00:00.000Z", dead: 0, holder: { kind: "host" as const } },
		{ sessionId: "9e1f0000-0000", count: 1, oldest: "2026-09-09T05:59:30.000Z", dead: 0, holder: { kind: "nobody" as const } },
	];
	const lines = renderHostSnapshot({ ...snapshot(), requests }, now);
	assert.deepEqual(lines.slice(-4), ["  4 messages waiting for 3 conversations, 1 could not be delivered", "    424aba43-0000: 2 waiting · oldest 5m · 1 could not be delivered · open in pid 939915", "    7a1c0000-0000: 1 waiting · oldest 3h · in the background", "    9e1f0000-0000: 1 waiting · oldest 30s · closed"]);
	assert.doesNotMatch(renderHostSnapshot(snapshot(), now).join("\n"), /waiting for/, "nothing queued, nothing said");
	assert.doesNotMatch(renderHostSnapshot({ ...snapshot(), requests: [] }, now).join("\n"), /waiting for/);
	assert.deepEqual(renderHostSnapshot({ ...snapshot(), requests: [requests[1]] }, now).slice(-2), ["  1 message waiting for 1 conversation", "    7a1c0000-0000: 1 waiting · oldest 3h · in the background"], "one of each, and nothing undelivered");
	assert.doesNotMatch(lines.join("\n"), /request|queued|dead|holds/, "the plain words, not the plumbing's");
	// A row the validator let through with a stamp that does not parse is a `?`, not `NaNs`.
	assert.equal(renderHostSnapshot({ ...snapshot(), requests: [{ ...requests[2], oldest: "garbage" }] }, now).at(-1), "    9e1f0000-0000: 1 waiting · oldest ? · closed");
});

test("stopRun: a held turn stops through its conversation's queue, a loop run is aborted, nothing running is finished", async () => {
	const did: string[] = [];
	const deps = (held?: string) => ({
		runs: () => [{ runId: `run-${"a".repeat(32)}` }, { runId: `run-${"b".repeat(32)}` }],
		heldSession: (id: string) => (id === held ? "sess-1" : undefined),
		abortRun: (id: string) => (did.push(`abort:${id}`), true),
		stopThroughRow: (sid: string, id: string) => void did.push(`row:${sid}:${id}`),
	});
	const a = `run-${"a".repeat(32)}`;
	assert.deepEqual(stopRun(a, deps(a), { prefix: false }), { stopping: "row" });
	assert.deepEqual(stopRun(a, deps(), { prefix: false }), { stopping: "run" });
	assert.deepEqual(did, [`row:sess-1:${a}`, `abort:${a}`], "a held turn is never aborted behind its queue's back");
	assert.deepEqual(stopRun(`run-${"c".repeat(32)}`, deps(), { prefix: false }), { finished: true }, "it ended before the stop reached it");
	assert.deepEqual(stopRun("run-aaaa", deps(), { prefix: false }), { finished: true }, "the page sends whole ids: no prefix match");
	assert.deepEqual(stopRun("run-aaaa", deps(), { prefix: true }), { stopping: "run" }, "a typed, shortened id from the status lines");
	assert.deepEqual(stopRun("", deps(), { prefix: true }), { finished: true });
	assert.deepEqual(stopRun(a, { ...deps(), abortRun: () => false }, { prefix: false }), { finished: true });
});

test("the socket's abort answers through stopRun, and says a held turn's stop went to its queue", async () => {
	const dir = tmp("pi-loops-chan-stop-");
	const server = serveHostChannel(dir, { status: snapshot, stopRun: (id) => (id === "run-held" ? { stopping: "row" } : id === "run-loop" ? { stopping: "run" } : { finished: true }), abortCheck: () => false, stop: () => undefined });
	try {
		await new Promise((r) => setTimeout(r, 60));
		assert.deepEqual(await askHost(dir, { op: "abort", runId: "run-held" }), { ok: true, aborted: true, stopping: "row" });
		assert.deepEqual(await askHost(dir, { op: "abort", runId: "run-loop" }), { ok: true, aborted: true, stopping: "run" });
		assert.deepEqual(await askHost(dir, { op: "abort", runId: "run-gone" }), { ok: true, aborted: false });
	} finally {
		server.close();
	}
});

test("pi-loops status says a run a person stopped was stopped by you, not FAIL", () => {
	const lines = renderHostSnapshot({ ...snapshot(), recent: [{ job: "pr-watch", at: "2026-11-05T10:00:00Z", ok: false, stopped: true, byPerson: true }, { job: "nightly", at: "2026-11-05T09:00:00Z", ok: false, error: "provider 500" }] });
	assert.ok(lines.includes(`  stop ${formatLocal(Date.parse("2026-11-05T10:00:00Z"))}  pr-watch — stopped by you`), lines.join("\n"));
	assert.ok(lines.includes(`  FAIL ${formatLocal(Date.parse("2026-11-05T09:00:00Z"))}  nightly — provider 500`));
});

test("pi-loops status says a run a quit or restart stopped was stopped, with no stopped by you", () => {
	const run = { runId: "run-1", jobId: "cron-a", jobName: "check-issues", stateful: true, cwd: "/p", pid: 1, startedAt: "2026-11-05T09:59:00Z", finishedAt: "2026-11-05T10:00:00Z", ok: false, findings: 0, droppedFindings: 0, stateUpdated: false, error: "aborted", aborted: true as const };
	const lines = renderHostSnapshot({ ...snapshot(), recent: [recentRun(run)] });
	assert.ok(lines.includes(`  stop ${formatLocal(Date.parse("2026-11-05T10:00:00Z"))}  check-issues`), lines.join("\n"));
	assert.ok(lines.includes(`  stop ${formatLocal(Date.parse("2026-11-05T10:00:00Z"))}  check-issues — stopped by you`) === false);
	const mine = renderHostSnapshot({ ...snapshot(), recent: [recentRun({ ...run, stoppedBy: "person" })] });
	assert.ok(mine.includes(`  stop ${formatLocal(Date.parse("2026-11-05T10:00:00Z"))}  check-issues — stopped by you`), mine.join("\n"));
});

test("pi-loops status names an unnamed loop by its label, as every other surface does", () => {
	const id = "cron-0123456789abcdef0123456789abcdef";
	const lines = renderHostSnapshot({ ...snapshot(), recent: [{ job: id, at: "2026-11-05T10:00:00Z", ok: true }], failing: [{ job: id, error: "boom" }] }).join("\n");
	assert.doesNotMatch(lines, /0123456789abcdef0123456789abcdef/, "never the whole id");
	assert.match(lines, /  cron-01234567\b/, "a recent run");
	assert.match(lines, /! cron-01234567: boom/, "a failing loop");
	assert.match(renderHostSnapshot({ ...snapshot(), failing: [{ job: "pr-watch", error: "boom" }] }).join("\n"), /! pr-watch: boom/, "a name stays a name");
});

test("a live and healthy socket is left alone; a removed one, a stale one of ours and no server at all re-bind; someone else's keeps the degrade", () => {
	assert.equal(channelNeedsRebind({ present: true, ours: true, listening: true }), false, "live and healthy");
	assert.equal(channelNeedsRebind({ present: false, ours: false, listening: true }), true, "removed while running: the server is on the deleted inode");
	assert.equal(channelNeedsRebind({ present: false, ours: false, listening: false }), true, "no server at all (a degraded startup bind)");
	assert.equal(channelNeedsRebind({ present: true, ours: true, listening: false }), true, "a stale one of ours after a degraded bind");
	assert.equal(channelNeedsRebind({ present: true, ours: false, listening: true }), false, "someone else's socket: re-binding would only be refused again");
});

test("a control socket removed while pi-loops runs is bound again by the tick's check, and a healthy one is left alone", async () => {
	const dir = tmp("pi-loops-chan-");
	const handlers = { status: snapshot, stopRun: () => ({ stopping: "run" }), abortCheck: () => false, stop: () => {} };
	const logs: string[] = [];
	const log = (m: string) => logs.push(m);
	const first = serveHostChannel(dir, handlers, log);
	await once(first, "listening");
	assert.equal(healHostChannel(dir, first, handlers, log), first, "a healthy socket keeps its server");
	assert.deepEqual(logs, [], "and nothing is said");

	fs.rmSync(hostSocketPath(dir));
	assert.equal(await askHost(dir, { op: "status" }), undefined, "a removed socket answers no one");
	const second = healHostChannel(dir, first, handlers, log)!;
	try {
		assert.notEqual(second, first);
		await once(second, "listening");
		assert.equal((await askHost(dir, { op: "status" }))?.ok, true, "the channel answers again");
		assert.deepEqual(logs, ["control socket was removed or stale; re-bound"]);
		assert.equal(healHostChannel(dir, second, handlers, log), second, "the next tick leaves it alone");
		assert.equal(logs.length, 1);
	} finally {
		second.close();
	}
});

test("a path that holds something that is not a socket is left as it is, and is bound when the path is free again", async () => {
	const dir = tmp("pi-loops-chan-");
	const handlers = { status: snapshot, stopRun: () => ({ stopping: "run" }), abortCheck: () => false, stop: () => {} };
	const logs: string[] = [];
	const log = (m: string) => logs.push(m);
	const first = serveHostChannel(dir, handlers, log);
	await once(first, "listening");
	// A file takes the path after the socket is removed. Closing the old server would unlink it.
	fs.rmSync(hostSocketPath(dir));
	fs.writeFileSync(hostSocketPath(dir), "not a socket");
	assert.equal(healHostChannel(dir, first, handlers, log), first, "the server is kept");
	assert.equal(fs.readFileSync(hostSocketPath(dir), "utf8"), "not a socket", "the file is not removed");
	assert.deepEqual(logs, []);

	fs.rmSync(hostSocketPath(dir));
	const bound = healHostChannel(dir, first, handlers, log)!;
	try {
		await once(bound, "listening");
		assert.equal((await askHost(dir, { op: "status" }))?.ok, true);
		assert.deepEqual(logs, ["control socket was removed or stale; re-bound"]);
	} finally {
		bound.close();
	}
});

test("a row that a run has claimed is running, not waiting: the count of waiting messages leaves it out", async () => {
	const { requestQueues, requestLines } = await import("../src/host-control-channel.ts");
	const { RequestStore } = await import("../src/requests.ts");
	const { LeaseStore } = await import("../src/lease.ts");
	const { plainJobRow, ruleResultRow } = await import("../src/engine.ts");
	const dir = tmp("pi-loops-channel-");
	const store = new RequestStore(dir);
	const by = { pid: 1, instance: "w", version: "0" };
	const job = { id: "cron-j", sessionId: "s1", prompt: "go", cwd: dir, model: undefined, thinking: undefined, tools: undefined, builtinTools: undefined };
	store.append(plainJobRow(job, "run-claimed", "cron:cron-j", "", by));
	assert.equal(store.claim("s1", "run-claimed", { id: "run-claimed", pid: 4242, started_at: new Date().toISOString() } as any), true);
	assert.deepEqual(requestQueues(store, new LeaseStore(dir)), [], "a conversation whose only row is running has nothing waiting");
	store.append(ruleResultRow("s1", "[Trigger t1] a result", { traceId: "t1", sourceLabel: "x", cwd: dir }, by));
	const queues = requestQueues(store, new LeaseStore(dir));
	assert.deepEqual(queues.map((q) => [q.sessionId, q.count]), [["s1", 1]]);
	assert.match(requestLines(queues, Date.now())[0], /^  1 message waiting for 1 conversation$/);
});
