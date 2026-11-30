import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

// The modules of src/ import each other in one direction: no module reaches itself through the
// value imports of others. A cycle makes the load order decide whether a binding exists when a
// module's top level runs, and it makes every module of the cycle a dependency of every other.
// `import type` is erased before the code runs, so it is not an edge here. `import { type A }` is:
// Node's type stripping keeps it as an import of the module, which then loads.

const SRC = path.join(process.cwd(), "src");

/** The modules of src/ that `file` imports as values: static imports and re-exports, and `import()`. */
function valueImports(text: string): string[] {
	const out: string[] = [];
	const statement = /^\s*(import|export)\s+(type\s+)?([^;]*?)\s*from\s*["']\.\/([^"']+)["']/gms;
	for (const m of text.matchAll(statement)) {
		if (!m[2]) out.push(m[4]);
	}
	for (const m of text.matchAll(/^\s*import\s+["']\.\/([^"']+)["']/gm)) out.push(m[1]);
	for (const m of text.matchAll(/\bimport\(\s*["']\.\/([^"']+)["']\s*\)/g)) out.push(m[1]);
	return out;
}

function graph(): Map<string, string[]> {
	const files = fs.readdirSync(SRC).filter((f) => /\.(ts|mjs)$/.test(f) && !f.endsWith(".d.mts"));
	const edges = new Map<string, string[]>();
	for (const f of files) edges.set(f, valueImports(fs.readFileSync(path.join(SRC, f), "utf8")).filter((t) => files.includes(t)));
	return edges;
}

/** One cycle of `edges` as a path that starts and ends at the same module, or undefined. */
function findCycle(edges: Map<string, string[]>): string[] | undefined {
	const state = new Map<string, "open" | "done">();
	const stack: string[] = [];
	const visit = (f: string): string[] | undefined => {
		state.set(f, "open");
		stack.push(f);
		for (const t of edges.get(f) ?? []) {
			if (state.get(t) === "open") return [...stack.slice(stack.indexOf(t)), t];
			if (!state.has(t)) {
				const found = visit(t);
				if (found) return found;
			}
		}
		stack.pop();
		state.set(f, "done");
		return undefined;
	};
	for (const f of edges.keys()) {
		if (state.has(f)) continue;
		const found = visit(f);
		if (found) return found;
	}
	return undefined;
}

test("[module-graph] no module of src/ imports itself through others (value imports)", () => {
	const edges = graph();
	assert.ok(edges.size >= 90 && (edges.get("engine.ts") ?? []).includes("store.ts"), "the control: the modules and their imports are read");
	const cycle = findCycle(edges);
	assert.equal(cycle, undefined, `an import cycle: ${cycle?.join(" -> ")}. Move what the lower module needs below it, or pass it in`);
});

test("[module-graph] the reader of imports: `import type` is no edge, an import of types only in braces is", () => {
	assert.deepEqual(valueImports(`import type { A } from "./a.ts";\nimport { type B } from "./b.ts";\nimport { type C, d } from "./c.ts";\nexport { e } from "./e.ts";\nimport "./f.ts";\nconst g = await import("./g.ts");\nimport {\n\tH,\n} from "./h.ts";`), ["b.ts", "c.ts", "e.ts", "h.ts", "f.ts", "g.ts"]);
	const control = new Map([["a.ts", ["b.ts"]], ["b.ts", ["c.ts"]], ["c.ts", ["a.ts"]]]);
	assert.deepEqual(findCycle(control), ["a.ts", "b.ts", "c.ts", "a.ts"], "the control: a cycle is found and named");
});
