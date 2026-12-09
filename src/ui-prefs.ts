/**
 * `ui.json`: the preferences that outlive a session, and the one place that writes them.
 *
 * Three parts of this project keep something here — the browser front end remembers the model and
 * the thinking level you last chose, `/cron panel on|off` remembers whether the panel shows, and
 * the launcher reads the first two back when it starts the next session. A writer that puts its own
 * key into the file and nothing else erases the others', which is how turning the panel off used to
 * send the next morning's session back to pi's default model. So a write here is always
 * read-modify-write: the key is merged into whatever the file already holds, including keys this
 * module has never heard of.
 *
 * The browser page's server (src/page-server.ts) imports this module too, so every writer of the
 * file goes through the one merge here. It is JSON with a two-space indent and a trailing newline,
 * kept because this is a file people open and read, and unknown keys are left exactly as they were
 * found.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";

export interface UiPrefs {
	/** Whether `/cron`'s panel shows above the editor. Absent means nobody has turned it off. */
	panel?: boolean;
	/** The model and thinking level last chosen in the browser front end. */
	model?: string;
	thinking?: string;
	/**
	 * `"declined"` once someone has removed the launcher with `uninstall-launcher`, so no session
	 * start writes it again; `"failed"` once a session start could not write it. `/pi-loops
	 * install-launcher` clears it when it writes one.
	 */
	launcher?: string;
	/** The directory a session start could not write the launcher into: tried again only elsewhere. */
	launcherFailedIn?: string;
	/** `"stopped"` once a person stopped pi-loops by hand: no window starts it again until `pi-loops start`. */
	host?: string;
	/** `"shown"` once a session start has said that closed conversations' plain jobs now run in the host. */
	heldJobsNotice?: string;
	/** `"shown"` once a session start has named the plain jobs whose `--tools` now cap their turns. */
	toolsCapNotice?: string;
	/** The conversation the browser page last opened: what `GET /` opens. */
	lastPage?: string;
	/**
	 * The port the page got last in a loops directory with no port of its own: tried first at the next
	 * start, so a page left open finds pi-loops again after a restart.
	 */
	pagePort?: number;
}

const fileIn = (dir: string): string => path.join(dir, "ui.json");

/**
 * The file as a plain object. A file that is not there and a file somebody edited into something
 * that is not an object read the same — as no preferences — because the only thing either can mean
 * is "nothing has been remembered yet", and failing a command over it would be worse than the
 * default it falls back to.
 */
function readRaw(dir: string): Record<string, unknown> {
	try {
		const doc: unknown = JSON.parse(fs.readFileSync(fileIn(dir), "utf8"));
		return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
	} catch {
		// No file yet, or one that is not readable as JSON: the next write replaces it.
		return {};
	}
}

/** The preferences this project understands, each one only when it is the type it should be. */
export function readUiPrefs(dir: string): UiPrefs {
	const doc = readRaw(dir);
	const prefs: UiPrefs = {};
	if (typeof doc.panel === "boolean") prefs.panel = doc.panel;
	if (typeof doc.model === "string") prefs.model = doc.model;
	if (typeof doc.thinking === "string") prefs.thinking = doc.thinking;
	if (typeof doc.launcher === "string") prefs.launcher = doc.launcher;
	if (typeof doc.launcherFailedIn === "string") prefs.launcherFailedIn = doc.launcherFailedIn;
	if (typeof doc.host === "string") prefs.host = doc.host;
	if (typeof doc.heldJobsNotice === "string") prefs.heldJobsNotice = doc.heldJobsNotice;
	if (typeof doc.toolsCapNotice === "string") prefs.toolsCapNotice = doc.toolsCapNotice;
	if (typeof doc.lastPage === "string") prefs.lastPage = doc.lastPage;
	if (Number.isInteger(doc.pagePort) && (doc.pagePort as number) > 0 && (doc.pagePort as number) <= 65535) prefs.pagePort = doc.pagePort as number;
	return prefs;
}

/**
 * Whether the panel shows. Only an explicit `false` hides it: a fresh install, a deleted file and a
 * file that no longer parses all mean "never turned off", and the panel is what `/cron` advertises.
 */
export function panelEnabled(prefs: UiPrefs): boolean {
	return prefs.panel !== false;
}

/** `ui.json`'s lock: every writer of it reads, changes one key and writes under it. */
export const UI_LOCK = "ui.lock";

/**
 * Remember one preference, keeping every other key in the file. The read and the write are under
 * `ui.lock`: the page writes `lastPage` on every load, and `pi-loops stop` writes `host` from
 * another process, so a write without it could put back the other's old value.
 */
export function writeUiPref<K extends keyof UiPrefs>(dir: string, key: K, value: NonNullable<UiPrefs[K]>): void {
	underLock(dir, () => {
		const doc = readRaw(dir);
		if (doc[key] === value) return;
		doc[key] = value;
		save(dir, doc);
	});
}

/**
 * Forget one preference, keeping every other key. A remembered "no" has to be forgettable by the
 * thing that answers it — a launcher written by hand is the yes the session-start question was
 * asking for — and removing the key is what "nobody has answered" is spelled as here.
 */
export function clearUiPref(dir: string, key: keyof UiPrefs): void {
	underLock(dir, () => {
		const doc = readRaw(dir);
		if (!(key in doc)) return;
		delete doc[key];
		save(dir, doc);
	});
}

/** `fn` under `ui.lock`. A lock that cannot be taken costs the preference, as a failed write does, never the command. */
function underLock(dir: string, fn: () => void): void {
	try {
		// The work under it is one small read and one write: a lock older than a second was left by a process that died.
		withFileLockSync(path.join(dir, UI_LOCK), fn, { staleMs: 1_000 });
	} catch {
		// A preference is not worth failing the command that set it (see save).
	}
}

function save(dir: string, doc: Record<string, unknown>): void {
	try {
		writeFileAtomic(fileIn(dir), `${JSON.stringify(doc, null, 2)}\n`);
	} catch {
		// A preference is not worth failing the command that set it: the panel still changes for this
		// session, it just will not be that way in the next one.
	}
}
