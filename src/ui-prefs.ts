import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";

export interface UiPrefs {
	panel?: boolean;
	model?: string;
	thinking?: string;
	launcher?: string;
	launcherFailedIn?: string;
	host?: string;
	heldJobsNotice?: string;
	toolsCapNotice?: string;
	lastPage?: string;
	pagePort?: number;
}

const fileIn = (dir: string): string => path.join(dir, "ui.json");

function readRaw(dir: string): Record<string, unknown> {
	try {
		const doc: unknown = JSON.parse(fs.readFileSync(fileIn(dir), "utf8"));
		return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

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

export function panelEnabled(prefs: UiPrefs): boolean {
	return prefs.panel !== false;
}

export const UI_LOCK = "ui.lock";

export function writeUiPref<K extends keyof UiPrefs>(dir: string, key: K, value: NonNullable<UiPrefs[K]>): void {
	underLock(dir, () => {
		const doc = readRaw(dir);
		if (doc[key] === value) return;
		doc[key] = value;
		save(dir, doc);
	});
}

export function clearUiPref(dir: string, key: keyof UiPrefs): void {
	underLock(dir, () => {
		const doc = readRaw(dir);
		if (!(key in doc)) return;
		delete doc[key];
		save(dir, doc);
	});
}

function underLock(dir: string, fn: () => void): void {
	try {
		withFileLockSync(path.join(dir, UI_LOCK), fn, { staleMs: 1_000 });
	} catch {
		/* A preference is not worth failing the command that set it (see save). */
	}
}

function save(dir: string, doc: Record<string, unknown>): void {
	try {
		writeFileAtomic(fileIn(dir), `${JSON.stringify(doc, null, 2)}\n`);
	} catch {
		/* A preference is not worth failing the command that set it: the panel still changes for this session, it just will not be that way in the next one. */
	}
}
