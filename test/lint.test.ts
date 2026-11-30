import { before, test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const LINT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lint.mjs");

// Each test's probe is a file of one checkout, and the linter runs over it once: a run loads the
// compiler and pi's type definitions, which is most of its time. Each test reads its own file's lines.
const FLOATING = `async function work(): Promise<void> {}
export function bad(): void {
	work();
}
export function badVoid(): void {
	void work();
}
export function badTimer(): void {
	setInterval(() => void work(), 1000);
}
export function okReturned(): Promise<void> {
	return work();
}
export function okCaught(): void {
	void work().catch(() => undefined);
}
export function okThenWithRejection(): void {
	void work().then(
		() => undefined,
		() => undefined,
	);
}
export async function okAwaited(): Promise<void> {
	await work();
}
export function okTimer(): void {
	setInterval(() => void work().catch(() => undefined), 1000);
}
`;

const CATCH = `export function bad(): void {
	try {
		JSON.parse("x");
	} catch {}
}
export function ok(): void {
	try {
		JSON.parse("x");
	} catch {
		/* a bad line is skipped on purpose */
	}
}
`;

const CLEAN = `export async function fine(): Promise<number> {
	await Promise.resolve();
	return 1;
}
`;

const ORPHAN = `export const pattern = "/**";
/** the file's header */

/** first */
/** second */
export function bad(): void {}
/** apart */

/** after a blank line */
export function badApart(): void {}
export class Holder {
	/** a member's first */
	/** a member's second */
	member(): void {}
}
/** correct */
export function good(): void {}
// section
/** also correct */
export function goodAfterLineComment(): void {}
`;

const PAGE = `const num = (v) => Number(v) || 0;
num("1");
numm("1");
fetch("/state");
try { JSON.parse("x"); } catch {}
try { JSON.parse("x"); } catch { /* a bad line is skipped on purpose */ }
/** pushed off */
/** its own */
function draw() {}
`;

const UTC = `export const shown = new Date(0).toISOString();
// the file name cannot hold an offset
export const named = new Date(0).toISOString();
export const cut = new Date(0).toISOString().replace(/[:.]/g, "-");
export const header = new Date(0).toISOString(); // pi's own session header format
`;

const PROBES: Record<string, string> = { "floating.ts": FLOATING, "catch.ts": CATCH, "clean.ts": CLEAN, "orphan.ts": ORPHAN, "orphan-again.ts": ORPHAN, "utc.ts": UTC, "web/page.js": PAGE };
let output = "";

function findings(file: string): string[] {
	return output.split("\n").filter((l) => l.startsWith(`src/${file}:`));
}

before(() => {
	const dir = tmp("pi-loops-lint-");
	fs.mkdirSync(path.join(dir, "src", "web"), { recursive: true });
	for (const [file, source] of Object.entries(PROBES)) fs.writeFileSync(path.join(dir, "src", file), source);
	const r = spawnSync("node", [LINT], { cwd: dir, encoding: "utf8", timeout: 120_000 });
	output = `${r.stdout}${r.stderr}`;
	assert.equal(r.status, 1, `the probes have problems, so the run exits 1:\n${output}`);
});

// The rule exists because pi installs no unhandledRejection handler: a rejection nobody awaits
// ends the whole session, not just the call. Three incidents in this project came from that.
test("the linter finds a floating promise and leaves a handled one alone", () => {
	const flagged = findings("floating.ts").map((l) => /^src\/floating\.ts:(\d+):\d+\s+(\S+)/.exec(l)).map((m) => `${m?.[1]} ${m?.[2]}`);
	assert.deepEqual(flagged, ["3 floating-promise", "6 floating-promise", "9 floating-promise"], `exactly the three unhandled ones, got:\n${output}`);
});

test("an empty catch needs a reason, and a commented one is left alone", () => {
	const found = findings("catch.ts");
	assert.equal(found.length, 1, output);
	assert.match(found[0], /^src\/catch\.ts:4:\d+\s+silent-catch/);
});

test("a doc comment followed by another is orphaned, a blank line between or not, and a member's too; a file's header is not", () => {
	const found = findings("orphan.ts").map((l) => /^src\/orphan\.ts:(\d+):\d+\s+(\S+)/.exec(l)).map((m) => `${m?.[1]} ${m?.[2]}`);
	assert.deepEqual(found, ["4 orphan-doc", "7 orphan-doc", "12 orphan-doc"], "a /** in a string is no header: the header is the first doc comment");
	assert.equal(findings("orphan-again.ts").length, 3, "the same orphan at the same place in another file is reported there too");
});

// The exit code of a clean run is `npm run lint` on this repository, which CI runs.
test("a clean file passes", () => {
	assert.deepEqual(findings("clean.ts"), [], output);
});

// The page is browser JavaScript that nothing type-checks: `num is not defined` shipped in four
// releases. A rejection there does not end pi, so floating-promise is not asked of it.
test("in the page script, a name never declared and an empty catch are found; a floating promise is not", () => {
	assert.deepEqual(findings("web/page.js").map((l) => /^src\/web\/page\.js:(\d+):\d+\s+(\S+)/.exec(l)).map((m) => `${m?.[1]} ${m?.[2]}`), ["3 undefined-name", "5 silent-catch", "7 orphan-doc"], output);
});

test("a UTC time for a person is found; a file name's or pi's own format, said there, is not", () => {
	const found = findings("utc.ts").map((l) => /^src\/utc\.ts:(\d+):\d+\s+(\S+)/.exec(l)).map((m) => `${m?.[1]} ${m?.[2]}`);
	assert.deepEqual(found, ["1 utc-stamp"]);
});

