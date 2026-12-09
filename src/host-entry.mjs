#!/usr/bin/env node
import { importTs } from "./ts-entry.mjs";

try {
	await importTs(import.meta.url, "./host.ts");
} catch (err) {
	process.stderr.write(`pi-loops: ${err?.message ?? err}\n`);
	process.exit(78);
}
