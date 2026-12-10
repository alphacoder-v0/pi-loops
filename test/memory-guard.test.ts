import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DEFAULT_LIMIT_MB, descendants, guardMemory, memoryLimitMb } from "../scripts/memory-guard.mjs";

test("the memory limit is 4096 MB unless PI_LOOPS_TEST_MEMORY_MB sets it, and 0 turns it off", () => {
	assert.equal(memoryLimitMb({}), DEFAULT_LIMIT_MB);
	assert.equal(memoryLimitMb({ PI_LOOPS_TEST_MEMORY_MB: "512" }), 512);
	assert.equal(memoryLimitMb({ PI_LOOPS_TEST_MEMORY_MB: "0" }), 0);
	assert.throws(() => memoryLimitMb({ PI_LOOPS_TEST_MEMORY_MB: "4G" }), /whole number of megabytes/);
});

test("descendants are the root and every process under it, and nothing else", () => {
	const rows = [1, 2, 3, 4, 5].map((pid) => ({ pid, ppid: { 1: 0, 2: 1, 3: 2, 4: 0, 5: 3 }[pid]!, kb: 0, args: "" }));
	assert.deepEqual(descendants(rows, 2).map((r) => r.pid).sort(), [2, 3, 5]);
	assert.deepEqual(descendants(rows, 9), []);
});

test("a process under the root that grows past the limit is killed and reported; one under it is not", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
	// One child holds 300 MB and waits; the other holds 20 MB. The limit is 150 MB.
	const grow = (mb: number) => `const keep = Buffer.alloc(${mb} * 1024 * 1024, 1); setTimeout(() => keep.length, 15000);`;
	const big = spawn(process.execPath, ["-e", grow(300)], { stdio: "ignore" });
	const small = spawn(process.execPath, ["-e", grow(20)], { stdio: "ignore" });
	const killed: Array<{ pid: number; mb: number }> = [];
	const stop = guardMemory(process.pid, { limitMb: 150, everyMs: 100, onKill: (k: { pid: number; mb: number }) => killed.push(k) });
	try {
		const sig = await new Promise((resolve) => big.on("exit", (_code, s) => resolve(s)));
		assert.equal(sig, "SIGKILL");
		assert.deepEqual(killed.map((k) => k.pid), [big.pid]);
		assert.ok(killed[0].mb > 150, `${killed[0].mb} MB`);
		assert.equal(small.exitCode, null, "the small one still runs");
	} finally {
		stop();
		small.kill("SIGKILL");
		big.kill("SIGKILL");
	}
});
