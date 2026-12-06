/**
 * Lint `src/` for the mistakes that are fatal *here* rather than merely untidy.
 *
 * The one that matters is a floating promise. pi installs no `unhandledRejection` handler, so a
 * rejection nobody is waiting for does not print a warning — it takes the whole editor down, and
 * with it every loop, trigger and MCP connection the session was running. That class has cost this
 * project three separate incidents (`void this.tick()`, `void triggers.handle()`, the goal
 * continuation), each found by a human reading code. A compiler knows the type of every
 * expression; it can find them all in a second.
 *
 * No dependency: TypeScript is borrowed the way `typecheck.mjs` borrows `tsc` — through npx, from
 * the cache, with the type definitions of the installed pi (found as src/pi-resolver.mjs finds it). Run it with `npm run lint`.
 */
import { spawnSync } from "node:child_process";
import { isBuiltin } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Inside npx, the package is unpacked next to the `.bin` directory it put on PATH. */
function typescriptFromPath() {
	const bin = (process.env.PATH ?? "").split(path.delimiter).find((p) => p.endsWith(path.join("node_modules", ".bin")));
	if (!bin) return undefined;
	const lib = path.join(bin, "..", "typescript", "lib", "typescript.js");
	return fs.existsSync(lib) ? lib : undefined;
}

const libPath = typescriptFromPath();
if (!libPath) {
	// First pass: re-run under npx so the compiler is on hand, exactly as typecheck.mjs does.
	const self = fileURLToPath(import.meta.url);
	const r = spawnSync("npx", ["-y", "-p", "typescript@5", "node", self, ...process.argv.slice(2)], { stdio: "inherit" });
	process.exit(r.status ?? 1);
}

const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const ts = require(libPath);

/* ---------------------------------------------------------------- the program */

const { piTypes } = await import("./pi-types.mjs");
const { typeRoots, paths } = piTypes();
const srcDir = path.join(process.cwd(), "src");
const files = fs
	.readdirSync(srcDir)
	.filter((f) => f.endsWith(".ts"))
	.map((f) => path.join(srcDir, f));
const mjsFiles = fs.readdirSync(srcDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".mjs")).map((entry) => path.join(srcDir, entry.name));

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

// The browser page's script (src/web/page.js) is plain JavaScript for a browser, not Node: a program
// of its own, with the DOM's types. A checkout with no page (the linter's own tests) has none.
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

/* ---------------------------------------------------------------- rules */

const problems = [];

function report(node, rule, message) {
	const file = node.getSourceFile();
	const { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
	problems.push({ file: path.relative(process.cwd(), file.fileName), line: line + 1, column: character + 1, rule, message });
}

const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const packageRoots = new Set(Object.keys(manifest.peerDependencies ?? {}));

function checkModuleSpecifier(node) {
	if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return;
	const specifier = node.text;
	if (specifier.startsWith("./") || specifier.startsWith("../")) return;
	if (isBuiltin(specifier)) return;
	if (packageRoots.has(specifier)) return;
	report(node, "module-boundary", `bare module specifier is not an allowed public package root: ${specifier}`);
}
function checkModuleSyntax(node) {
	if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
		checkModuleSpecifier(node.moduleSpecifier);
	} else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
		checkModuleSpecifier(node.arguments[0]);
	}
}
function isGlobalError(node) {
	if (!ts.isIdentifier(node) || node.text !== "Error") return false;
	const symbol = checker.getSymbolAtLocation(node);
	return !!symbol?.declarations?.length && symbol.declarations.every((decl) => program.isSourceFileDefaultLibrary(decl.getSourceFile()));
}
function checkClassHeritage(node) {
	if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return;
	for (const clause of node.heritageClauses ?? []) {
		if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
		for (const type of clause.types) {
			if (isGlobalError(type.expression)) continue;
			report(type, "implementation-inheritance", "class implementation inheritance is not allowed; compose behavior instead");
		}
	}
}

const sdkDeclarations = Object.entries(paths)
	.filter(([name]) => name.startsWith("@earendil-works/"))
	.flatMap(([, aliases]) => aliases.map((alias) => path.dirname(alias) + path.sep));

function checkSdkMethodWrite(node) {
	if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
	if (!ts.isPropertyAccessExpression(node.left) && !ts.isElementAccessExpression(node.left)) return;
	const member = checker.getSymbolAtLocation(node.left);
	if (!member?.declarations?.some((decl) => sdkDeclarations.some((dir) => decl.getSourceFile().fileName.startsWith(dir)))) return;
	if (!checker.getTypeAtLocation(node.left).getCallSignatures().length) return;
	let owner = node.parent;
	while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
	const exception = node.getSourceFile().fileName === path.join(srcDir, "sdk-runner.ts")
		&& owner?.name?.text === "subSessionResources"
		&& node.left.getText().replace(/\s+/g, "") === "base.runtime.invalidate"
		&& ts.isArrowFunction(node.right) && ts.isBlock(node.right.body) && !node.right.body.statements.length;
	if (!exception) report(node.left, "sdk-method-write", "use the public pi API instead of replacing an SDK method");
}

const filesystemMethods = new Set([
	"appendFile", "chmod", "chown", "copyFile", "cp", "createWriteStream", "fchmod", "fchown", "ftruncate",
	"futimes", "lchmod", "lchown", "link", "lutimes", "mkdir", "mkdtemp", "mkdtempDisposable", "rename",
	"rm", "rmdir", "symlink", "truncate", "unlink", "utimes", "write", "writeFile", "writev",
]);
const storeMethods = new Set(["appendLines", "withFileLock", "withFileLockSync", "writeFileAtomic"]);
// Keep direct writes in the modules that own persistent files or the program's named exceptions.
const writeOwners = new Set([
	"archive.ts", "cli.ts", "convert-v2.ts", "events.ts", "hooks.ts", "host-control-channel.ts", "host-control.ts",
	"host-runtime.ts", "host.ts", "inbox.ts", "lease.ts", "lock.ts", "log.ts", "open-file.ts", "page-children.ts",
	"page-devices.ts", "page-server.ts", "pi-loops.ts", "recipe.ts", "requests.ts", "seen.ts", "store.ts",
	"triggers.ts", "ui-prefs.ts", "upgrade-hold.ts",
]);

function storageImports(file) {
	const namespaces = new Set();
	const named = new Map();
	for (const statement of file.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
		const source = statement.moduleSpecifier.text;
		const clause = statement.importClause;
		if (!clause || clause.isTypeOnly) continue;
		const fsImport = ["fs", "fs/promises", "node:fs", "node:fs/promises"].includes(source);
		const storeImport = source === "./lock.ts" || source === "./lock.js";
		if (!fsImport && !storeImport) continue;
		if (fsImport && clause.name) namespaces.add(clause.name.text);
		const bindings = clause.namedBindings;
		if (fsImport && bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
		if (!bindings || !ts.isNamedImports(bindings)) continue;
		for (const item of bindings.elements) {
			if (item.isTypeOnly) continue;
			const imported = (item.propertyName ?? item.name).text;
			if (fsImport && imported === "promises") namespaces.add(item.name.text);
			else if (fsImport || storeMethods.has(imported)) named.set(item.name.text, { imported, fsImport });
		}
	}
	return { namespaces, named };
}

function storageOperation(expr, imports) {
	if (ts.isIdentifier(expr)) return imports.named.get(expr.text);
	if (!ts.isPropertyAccessExpression(expr) && !ts.isElementAccessExpression(expr)) return undefined;
	const property = ts.isPropertyAccessExpression(expr) ? expr.name : expr.argumentExpression;
	if (!property || (!ts.isIdentifier(property) && !ts.isStringLiteral(property))) return undefined;
	if (ts.isElementAccessExpression(expr) && !ts.isStringLiteral(property)) return undefined;
	let base = expr.expression;
	if (ts.isPropertyAccessExpression(base) && base.name.text === "promises") base = base.expression;
	if (ts.isIdentifier(base) && imports.namespaces.has(base.text)) return { imported: property.text, fsImport: true };
	return undefined;
}

function checkStorageWrite(node, imports) {
	if (!ts.isCallExpression(node)) return;
	const operation = storageOperation(node.expression, imports);
	if (!operation) return;
	const method = operation.imported.replace(/Sync$/, "");
	const flags = node.arguments[1];
	const opensForWrite = method === "open" && flags && (
		ts.isStringLiteral(flags) ? /[aw+]/.test(flags.text) : /\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/.test(flags.getText())
	);
	if (operation.fsImport && !filesystemMethods.has(method) && !opensForWrite) return;
	const file = path.basename(node.getSourceFile().fileName);
	if (!writeOwners.has(file)) report(node.expression, "filesystem-write-owner", "use an existing store to write files or register a new writer with its write tests");
}

function isThenable(type) {
	if (!type) return false;
	if (type.isUnionOrIntersection()) return type.types.some(isThenable);
	const then = type.getProperty("then");
	if (!then) return false;
	const thenType = checker.getTypeOfSymbolAtLocation(then, then.valueDeclaration ?? then.declarations?.[0]);
	return !!thenType?.getCallSignatures().length;
}

/**
 * A promise is "handled" when its value is used: awaited, returned, stored, passed on, or
 * deliberately discarded with `void`. What is left — an expression statement whose value is a
 * promise — is the one nobody is waiting for.
 */
function checkFloatingPromise(node) {
	// A statement, or an arrow whose body *is* the call (`() => void this.tick()`): the value is
	// discarded either way, and the second form is how a timer callback usually looks.
	const isConciseArrow = ts.isArrowFunction(node) && !ts.isBlock(node.body);
	if (!ts.isExpressionStatement(node) && !isConciseArrow) return;
	let expr = isConciseArrow ? node.body : node.expression;
	// An arrow that returns its promise to a caller who awaits it is fine; only a discarded one
	// (declared `void`, or passed where the return value is ignored) is floating.
	if (isConciseArrow && !ts.isVoidExpression(expr)) return;
	// `void promise` is the explicit "I know, and I handled the failure elsewhere" marker. It is
	// only honest when a rejection really is handled, so it must carry a `.catch`.
	const isVoided = ts.isVoidExpression(expr);
	if (isVoided) expr = expr.expression;
	if (!ts.isCallExpression(expr) && !ts.isAwaitExpression(expr) && !ts.isPropertyAccessExpression(expr)) return;
	if (ts.isAwaitExpression(expr)) return;
	if (!isThenable(checker.getTypeAtLocation(expr))) return;
	// `.catch(...)` / `.then(..., onRejected)` at the end means the rejection has an owner.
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

/**
 * `toISOString()` writes UTC. pi-loops records this machine's time with its offset (`stamp()` in
 * `src/schedule.ts`), because that is the clock cron expressions are matched against and the one
 * `/cron` and `/inbox` print — and a file whose timestamps are eight hours from the screen that
 * describes them is a file nobody can read against what they just did.
 *
 * The exceptions are the two things that are not times a person reads: a file name, where `+` and
 * `:` are somebody else's problem, and pi's own session header, whose format is pi's to decide.
 * Both are allowed by writing the call on a line that says so.
 */
function checkUtcStamp(node) {
	if (!ts.isCallExpression(node)) return;
	if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "toISOString") return;
	const file = node.getSourceFile();
	const { line } = file.getLineAndCharacterOfPosition(node.getStart());
	// The line itself plus the comment block above it: a reason for an exception is normally written
	// over the code it excuses, across as many lines as it takes, not squeezed onto the end of it.
	const lines = file.text.split("\n");
	const parts = [lines[line] ?? ""];
	for (let i = line - 1; i >= 0 && /^\s*(\/\/|\*|\/\*)/.test(lines[i] ?? ""); i--) parts.push(lines[i]);
	const text = parts.join("\n");
	// A file name is built by replacing what a path cannot hold; a header is named as such.
	if (/replace\(\/\[:\.\]|file name|filename|pi's own|session header/i.test(text)) return;
	if (/\bstamp\b/.test(text)) return; // the implementation of stamp() itself
	report(node, "utc-stamp", "toISOString() writes UTC: use stamp() from schedule.ts, or say on this line why a file name or pi's own format needs UTC");
}

/** `catch {}` with nothing in it, and no comment saying why, is a swallowed error. */
function checkSilentCatch(node) {
	if (!ts.isCatchClause(node)) return;
	if (node.block.statements.length) return;
	const text = node.block.getFullText();
	if (/\/\/|\/\*/.test(text)) return; // a comment is the author saying they meant it
	report(node, "silent-catch", "empty catch with no comment: say why the error is safe to drop");
}

const reportedOrphanDocs = new Set();
const headers = new Map();
/** Where a file's first doc comment starts: the leading comments of its statements, in order (a `/**` in a string is none). */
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
	// A file's first doc comment, a blank line before the next one, is the file's header (what the module is for).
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
	const writes = storageImports(file);
	const visit = (node) => {
		checkModuleSyntax(node);
		checkClassHeritage(node);
		checkSdkMethodWrite(node);
		checkStorageWrite(node, writes);
		checkFloatingPromise(node);
		checkSilentCatch(node);
		checkOrphanDoc(node);
		checkUtcStamp(node);
		ts.forEachChild(node, visit);
	};
	visit(file);
}

// Check runtime module imports and file writes in .mjs without type checking.
for (const file of mjsFiles) {
	const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
	const writes = storageImports(source);
	const visit = (node) => {
		checkModuleSyntax(node);
		checkStorageWrite(node, writes);
		ts.forEachChild(node, visit);
	};
	visit(source);
}

/**
 * A name the page uses and never declares. Nothing else sees it: the page is not type-checked, and
 * `node --check` only parses. `num is not defined` shipped in four releases this way, and left the
 * page with no stream. TypeScript reads the file as JavaScript, so its other complaints (properties
 * of `any`-shaped JSON) are noise here; only "cannot find name" is a sure fault.
 *
 * floating-promise does not apply to the page: a rejection in a browser is a console line, not the
 * end of pi.
 */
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

/* ---------------------------------------------------------------- output */

if (!problems.length) {
	console.log(`lint: ${files.length + pages.length} file(s), no problems`);
	process.exit(0);
}
for (const p of problems) console.error(`${p.file}:${p.line}:${p.column}  ${p.rule}  ${p.message}`);
console.error(`\nlint: ${problems.length} problem(s) in ${new Set(problems.map((p) => p.file)).size} file(s)`);
process.exit(1);
