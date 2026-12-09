import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

function typescriptFromPath() {
	const bin = (process.env.PATH ?? "").split(path.delimiter).find((p) => p.endsWith(path.join("node_modules", ".bin")));
	if (!bin) return undefined;
	const lib = path.join(bin, "..", "typescript", "lib", "typescript.js");
	return fs.existsSync(lib) ? lib : undefined;
}

const libPath = typescriptFromPath();
if (!libPath) {
	const self = fileURLToPath(import.meta.url);
	const r = spawnSync("npx", ["-y", "-p", "typescript@5", "node", self, ...process.argv.slice(2)], { stdio: "inherit" });
	process.exit(r.status ?? 1);
}

const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const ts = require(libPath);


const { piTypes } = await import("./pi-types.mjs");
const { typeRoots, paths } = piTypes();
const files = fs
	.readdirSync(path.join(process.cwd(), "src"))
	.filter((f) => f.endsWith(".ts"))
	.map((f) => path.join(process.cwd(), "src", f));

const program = ts.createProgram(files, {
	target: ts.ScriptTarget.ES2022,
	module: ts.ModuleKind.NodeNext,
	moduleResolution: ts.ModuleResolutionKind.NodeNext,
	strict: true,
	noEmit: true,
	skipLibCheck: true,
	allowImportingTsExtensions: true,
	types: ["node"],
	typeRoots,
	baseUrl: ".",
	paths,
});
const checker = program.getTypeChecker();

const page = path.join(process.cwd(), "src", "web", "page.js");
const pages = fs.existsSync(page) ? [page] : [];
const pageProgram = ts.createProgram(pages, {
	target: ts.ScriptTarget.ES2022,
	allowJs: true,
	checkJs: true,
	noEmit: true,
	skipLibCheck: true,
	lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
	types: [],
});


const problems = [];

function report(node, rule, message) {
	const file = node.getSourceFile();
	const { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
	problems.push({ file: path.relative(process.cwd(), file.fileName), line: line + 1, column: character + 1, rule, message });
}

function isThenable(type) {
	if (!type) return false;
	if (type.isUnionOrIntersection()) return type.types.some(isThenable);
	const then = type.getProperty("then");
	if (!then) return false;
	const thenType = checker.getTypeOfSymbolAtLocation(then, then.valueDeclaration ?? then.declarations?.[0]);
	return !!thenType?.getCallSignatures().length;
}

function checkFloatingPromise(node) {
	const isConciseArrow = ts.isArrowFunction(node) && !ts.isBlock(node.body);
	if (!ts.isExpressionStatement(node) && !isConciseArrow) return;
	let expr = isConciseArrow ? node.body : node.expression;
	if (isConciseArrow && !ts.isVoidExpression(expr)) return;
	const isVoided = ts.isVoidExpression(expr);
	if (isVoided) expr = expr.expression;
	if (!ts.isCallExpression(expr) && !ts.isAwaitExpression(expr) && !ts.isPropertyAccessExpression(expr)) return;
	if (ts.isAwaitExpression(expr)) return;
	if (!isThenable(checker.getTypeAtLocation(expr))) return;
	const tail = ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) ? expr.expression.name.text : undefined;
	if (tail === "catch") return;
	if (tail === "then" && expr.arguments.length >= 2) return;
	report(
		node,
		"floating-promise",
		isVoided
			? "`void` on a promise with no .catch(): pi installs no unhandledRejection handler, so a rejection here kills the session"
			: "promise is never awaited and has no .catch(): pi installs no unhandledRejection handler, so a rejection here kills the session",
	);
}

function checkUtcStamp(node) {
	if (!ts.isCallExpression(node)) return;
	if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "toISOString") return;
	const file = node.getSourceFile();
	const { line } = file.getLineAndCharacterOfPosition(node.getStart());
	const lines = file.text.split("\n");
	const parts = [lines[line] ?? ""];
	for (let i = line - 1; i >= 0 && /^\s*(\/\/|\*|\/\*)/.test(lines[i] ?? ""); i--) parts.push(lines[i]);
	const text = parts.join("\n");
	if (/replace\(\/\[:\.\]|file name|filename|pi's own|session header/i.test(text)) return;
	if (/\bstamp\b/.test(text)) return;
	report(node, "utc-stamp", "toISOString() writes UTC: use stamp() from schedule.ts, or say on this line why a file name or pi's own format needs UTC");
}

function checkSilentCatch(node) {
	if (!ts.isCatchClause(node)) return;
	if (node.block.statements.length) return;
	const text = node.block.getFullText();
	if (/\/\/|\/\*/.test(text)) return;
	report(node, "silent-catch", "empty catch with no comment: say why the error is safe to drop");
}

const reportedOrphanDocs = new Set();
const headers = new Map();
function firstDocComment(file) {
	if (headers.has(file.fileName)) return headers.get(file.fileName);
	let found;
	for (const statement of file.statements) {
		const doc = (ts.getLeadingCommentRanges(file.text, statement.getFullStart()) ?? []).find((r) => file.text.slice(r.pos, r.end).startsWith("/**"));
		if (doc) {
			found = doc.pos;
			break;
		}
	}
	headers.set(file.fileName, found);
	return found;
}
function checkOrphanDoc(node) {
	const file = node.getSourceFile();
	const comments = ts.getLeadingCommentRanges(file.text, node.getFullStart()) ?? [];
	const docs = comments.filter((range) => file.text.slice(range.pos, range.end).startsWith("/**"));
	const header = firstDocComment(file);
	const adjacent = docs.filter((range, index) => {
		const next = docs[index + 1];
		if (!next) return false;
		const between = file.text.slice(range.end, next.pos);
		if (!/^\s*$/.test(between)) return false;
		return !(range.pos === header && /\n[ \t]*\r?\n/.test(between));
	});
	for (const range of adjacent) {
		const key = `${file.fileName}:${range.pos}`;
		if (reportedOrphanDocs.has(key)) continue;
		reportedOrphanDocs.add(key);
		const { line, character } = file.getLineAndCharacterOfPosition(range.pos);
		problems.push({ file: path.relative(process.cwd(), file.fileName), line: line + 1, column: character + 1, rule: "orphan-doc", message: "a doc comment documents the declaration under it, and this one is followed by another: merge them, or make this one // comments" });
	}
}

for (const file of program.getSourceFiles()) {
	if (!files.includes(file.fileName)) continue;
	const visit = (node) => {
		checkFloatingPromise(node);
		checkSilentCatch(node);
		checkOrphanDoc(node);
		checkUtcStamp(node);
		ts.forEachChild(node, visit);
	};
	visit(file);
}

for (const pageFile of pages.map((p) => pageProgram.getSourceFile(p))) {
	for (const d of pageProgram.getSemanticDiagnostics(pageFile)) {
		if (d.code !== 2304 && d.code !== 2552) continue;
		const { line, character } = pageFile.getLineAndCharacterOfPosition(d.start ?? 0);
		problems.push({ file: path.relative(process.cwd(), page), line: line + 1, column: character + 1, rule: "undefined-name", message: ts.flattenDiagnosticMessageText(d.messageText, " ") });
	}
	const visitPage = (node) => {
		checkSilentCatch(node);
		checkOrphanDoc(node);
		ts.forEachChild(node, visitPage);
	};
	visitPage(pageFile);
}


if (!problems.length) {
	console.log(`lint: ${files.length + pages.length} file(s), no problems`);
	process.exit(0);
}
for (const p of problems) console.error(`${p.file}:${p.line}:${p.column}  ${p.rule}  ${p.message}`);
console.error(`\nlint: ${problems.length} problem(s) in ${new Set(problems.map((p) => p.file)).size} file(s)`);
process.exit(1);
