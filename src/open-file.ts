
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export function openFileDir(loopsDir: string): string {
	return path.join(loopsDir, "pages", "open");
}

export function openFileHtml(url: string): string {
	const attr = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	const js = JSON.stringify(url).replace(/</g, "\\u003c");
	return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<noscript><meta http-equiv="refresh" content="0;url=${attr}"></noscript>
<title>pi-loops</title></head>
<body><script>location.replace(${js})</script><a href="${attr}">Open pi-loops</a></body></html>
`;
}

export function writeOpenFile(loopsDir: string, url: string): string {
	const dir = openFileDir(loopsDir);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
	const file = path.join(dir, `${randomBytes(16).toString("hex")}.html`);
	fs.writeFileSync(file, openFileHtml(url), { mode: 0o600, flag: "wx" });
	return file;
}

export function removeOpenFile(file: string): void {
	fs.rmSync(file, { force: true });
}

export function sweepOpenFiles(loopsDir: string): void {
	fs.rmSync(openFileDir(loopsDir), { recursive: true, force: true });
}
