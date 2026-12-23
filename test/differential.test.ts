import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { diffBehavior, differentialArgs, differentialHostEnv, differentialTempBase, normalizeStatusText, normalizeVolatile, renderDifferential } from "./differential.mjs";

test("[differential] nested behavior differences carry their path and both values", () => {
	const diffs = diffBehavior(
		{ same: 1, nested: { gone: "base", changed: "old" }, list: ["a"] },
		{ same: 1, nested: { changed: "new", added: true }, list: ["a", "b"] },
	);
	assert.deepEqual(diffs, [
		{ path: "list[1]", base: undefined, head: "b" },
		{ path: "nested.added", base: undefined, head: true },
		{ path: "nested.changed", base: "old", head: "new" },
		{ path: "nested.gone", base: "base", head: undefined },
	]);
	assert.deepEqual(diffBehavior({ empty: [], object: {} }, { empty: [], object: {} }), [], "two empty containers of the same kind are the same behavior");
});

test("[differential] volatile host facts are not behavior", () => {
	const normalized = normalizeVolatile({
		pid: 123,
		host: "machine",
		startedAt: "2026-01-01T00:00:00.000Z",
		startedBy: "pid 1",
		version: "0.29.2",
		piVersion: "0.0.0",
		page: "http://127.0.0.1:4000/",
		pageWaiting: "waiting",
		procStart: "1",
		tickAt: "2026-01-01T00:00:01.000Z",
		asOf: "2026-01-01T00:00:02.000Z",
		hostPid: 123,
		nested: { pid: 456, behavior: true },
		arr: [{ pageWaiting: "waiting", ok: 1 }],
	});
	assert.deepEqual(normalized, { nested: { behavior: true }, arr: [{ ok: 1 }] });
});

test("[differential] status text keeps its wording without the host's moving parts", () => {
	const text = [
		"pi-loops",
		"  pid 123 on machine, started 2026-01-01 09:00, model fake/fake-model",
		"  pi-loops 0.29.2 · 1/2 loops, 0/0 rules enabled · inbox: 2 new",
		"  page: http://127.0.0.1:42351/ · no conversation open",
		"  nothing running right now · next due 2026-01-02 09:00",
	].join("\n");
	assert.equal(
		normalizeStatusText(text),
		[
			"pi-loops",
			"  pid <pid> on <host>, started <started>, model fake/fake-model",
			"  pi-loops <version> · 1/2 loops, 0/0 rules enabled · inbox: 2 new",
			"  page: <page> · no conversation open",
			"  nothing running right now · next due 2026-01-02 09:00",
		].join("\n"),
	);
});

test("[differential] the command takes only a release tag", () => {
	assert.deepEqual(differentialArgs([]), { tag: undefined });
	assert.deepEqual(differentialArgs(["--tag", "v1.2.3"]), { tag: "v1.2.3" });
	assert.throws(() => differentialArgs(["--tag"]), /--tag needs a release tag/);
	assert.throws(() => differentialArgs(["--json"]), /unknown argument --json/);
});

test("[differential] the report names the compared sides, the normalization and every difference", () => {
	const report = renderDifferential({
		tag: "v1.2.3",
		probeCount: 2,
		diffs: [{ probe: "http.inbox", path: "cards[0].headline", base: "old", head: "new" }],
	});
	assert.match(report, /base\/head differential: v1\.2\.3 vs this checkout/);
	assert.ok(report.includes("not behavior: volatile host facts (pid, host, boot and snapshot times, versions, page address)"));
	assert.match(report, /DIFF http\.inbox\.cards\[0\]\.headline/);
	assert.match(report, /base: "old"/);
	assert.match(report, /head: "new"/);
	assert.match(report, /1 difference/);
	assert.equal(renderDifferential({ tag: "v1.2.3", probeCount: 2, diffs: [] }).includes("no behavioral differences in 2 probes"), true);
});

test("[differential] the workspace leaves room for the host control socket on POSIX", () => {
	if (process.platform === "win32") return;
	const socket = path.join(differentialTempBase(), "pi-loops-differential-XXXXXX", "loops", "host-service.sock");
	assert.ok(socket.length <= 100, `${socket} is ${socket.length} characters; a unix socket path has about 100`);
});

test("[differential] the host environment takes a free page port, never an inherited fixed one", () => {
	const env = differentialHostEnv({ dir: "/loops", agent: "/agent", piPackage: "/pi" });
	assert.equal(env.PI_LOOPS_PAGE_PORT, "0");
});
