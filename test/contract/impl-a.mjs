import * as fs from "node:fs";

const [sub, file] = process.argv.slice(2);
const src = (name) => new URL(`../../src/${name}`, import.meta.url).href;

if (sub === "toml") {
	const { parseToml } = await import(src("toml.ts"));
	process.stdout.write(`${JSON.stringify(parseToml(fs.readFileSync(file, "utf8")))}\n`);
} else if (sub === "kind") {
	const { parseRunOutput } = await import(src("protocol.ts"));
	for (const line of fs.readFileSync(0, "utf8").split("\n")) if (line) console.log(parseRunOutput(line).findings[0]?.kind);
} else if (sub === "level") {
	const { readLevelLine } = await import(src("recipe.ts"));
	console.log(readLevelLine(fs.readFileSync(file, "utf8")) ?? "-");
} else {
	console.error("impl-a.mjs toml <file> | kind (stdin) | level <file>");
	process.exit(2);
}
