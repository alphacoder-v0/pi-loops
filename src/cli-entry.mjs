#!/usr/bin/env node
import { register } from "node:module";
import { importTs } from "./ts-entry.mjs";

register("./pi-resolver.mjs", import.meta.url);
process.stdout.on("error", (err) => {
	if (err?.code === "EPIPE") process.exit(process.exitCode ?? 0);
	process.stderr.write(`pi-loops: ${err?.message ?? err}\n`);
	process.exit(1);
});
let cli;
try {
	cli = await importTs(import.meta.url, "./cli.ts");
} catch (err) {
	process.stderr.write(`pi-loops: ${err?.message ?? err}\n`);
	process.exit(1);
}
const argv = process.argv.slice(2);
try {
	process.exitCode = await cli.runCli(argv);
} catch (err) {
	const usage = err instanceof cli.UsageError;
	process.stderr.write(`pi-loops: ${cli.shownError(err)}\n${usage ? `\n${cli.usageFor(argv[0])}\n` : ""}`);
	process.exitCode = usage ? 2 : 1;
}
