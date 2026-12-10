// Stop a test process that grows past a memory limit, so that a runaway test fails by itself and
// the machine keeps its memory. A failed assertion's diff once used more than 100 GB, mostly outside
// the JavaScript heap, where --max-old-space-size does not apply; this limit is on resident memory.
//
// `scripts/test.mjs` and `scripts/mutate.mjs` use it. PI_LOOPS_TEST_MEMORY_MB sets the limit for one
// process in megabytes (4096 by default); 0 turns the guard off.
import { execFile } from "node:child_process";

export const DEFAULT_LIMIT_MB = 4096;

/** The limit from PI_LOOPS_TEST_MEMORY_MB, or the default. */
export function memoryLimitMb(env = process.env) {
	const raw = env.PI_LOOPS_TEST_MEMORY_MB;
	if (raw === undefined || raw === "") return DEFAULT_LIMIT_MB;
	const mb = Number(raw);
	if (!Number.isInteger(mb) || mb < 0) throw new Error(`PI_LOOPS_TEST_MEMORY_MB is "${raw}"; it is a whole number of megabytes`);
	return mb;
}

/** Processes as `ps` lists them: pid, parent pid, resident memory in KB, and the command line. */
function listProcesses() {
	return new Promise((resolve) => {
		execFile("ps", ["-A", "-o", "pid=,ppid=,rss=,args="], { maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
			// Without ps (Windows outside Git Bash) there is nothing to read, and the guard stays quiet.
			if (err) return resolve(undefined);
			const rows = [];
			for (const line of out.split("\n")) {
				const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
				if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), kb: Number(m[3]), args: m[4] });
			}
			resolve(rows);
		});
	});
}

/** The processes under `root`, `root` included. */
export function descendants(rows, root) {
	const kids = new Map();
	for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
	const out = rows.filter((r) => r.pid === root);
	for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i].pid) ?? []));
	return out;
}

/**
 * Watch the processes under `root` and kill each one whose resident memory passes `limitMb`.
 * `onKill` gets `{ pid, mb, args }` for each. Returns `stop()`.
 */
export function guardMemory(root, { limitMb = memoryLimitMb(), everyMs = 1000, onKill = () => {} } = {}) {
	if (!limitMb) return () => {};
	let stopped = false;
	let timer;
	const killed = new Set();
	const tick = async () => {
		const rows = await listProcesses();
		if (stopped) return;
		if (!rows) return;
		for (const r of descendants(rows, root)) {
			const mb = Math.round(r.kb / 1024);
			if (mb <= limitMb || r.pid === process.pid || killed.has(r.pid)) continue;
			killed.add(r.pid);
			try {
				process.kill(r.pid, "SIGKILL");
			} catch {
				continue;
			}
			onKill({ pid: r.pid, mb, args: r.args });
		}
		timer = setTimeout(tick, everyMs);
		timer.unref();
	};
	timer = setTimeout(tick, 0);
	timer.unref();
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}
