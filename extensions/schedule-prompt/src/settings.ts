// Persistence for schedule-prompt settings.
// - Global:  ~/.pi/agent/schedule-prompts-settings.json — manual user defaults, never written here
// - Project: <cwd>/.pi/schedule-prompts-settings.json — written by the UI; overrides global on load

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type JobScope = "session" | "workdir";

export interface ScheduleSettings {
	/** Default true. Project file overrides global. */
	widgetVisible?: boolean;
	/**
	 * Default scope for newly-created jobs. `"session"` (default) writes
	 * `session: <currentSessionId>` so only the creating pi fires the job;
	 * `"workdir"` omits the field so every pi in this cwd fires it.
	 */
	defaultJobScope?: JobScope;
}

const FILE = "schedule-prompts-settings.json";

function sanitize(raw: unknown): ScheduleSettings {
	if (!raw || typeof raw !== "object") return {};
	const r = raw as Record<string, unknown>;
	const out: ScheduleSettings = {};
	if (typeof r.widgetVisible === "boolean") out.widgetVisible = r.widgetVisible;
	if (r.defaultJobScope === "session" || r.defaultJobScope === "workdir") {
		out.defaultJobScope = r.defaultJobScope;
	}
	return out;
}

function read(path: string, onWarning?: (message: string) => void): ScheduleSettings {
	if (!existsSync(path)) return {};
	try {
		return sanitize(JSON.parse(readFileSync(path, "utf-8")));
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		const message = `[schedule-prompt] Ignoring malformed settings at ${path}: ${reason}`;
		if (onWarning) {
			onWarning(message);
		} else {
			console.warn(message);
		}
		return {};
	}
}

export function loadSettings(cwd: string, onWarning?: (message: string) => void): ScheduleSettings {
	return {
		...read(join(getAgentDir(), FILE), onWarning),
		...read(join(cwd, ".pi", FILE), onWarning),
	};
}

/**
 * Apply a partial update to the project settings file. Reads the *project*
 * file (not the merged in-memory state), spreads `change` over it, writes
 * back. This way the project file only ever contains deliberate overrides,
 * so global defaults bleed through correctly when the user later edits them.
 *
 * Returns false on IO failure so the caller can surface a "session only" toast.
 */
export function saveSettings(cwd: string, change: Partial<ScheduleSettings>): boolean {
	const path = join(cwd, ".pi", FILE);
	try {
		const merged = { ...read(path), ...change };
		mkdirSync(dirname(path), { recursive: true });
		// Atomic: a crash mid-write must not leave a truncated settings file behind.
		const tempPath = `${path}.tmp`;
		writeFileSync(tempPath, JSON.stringify(merged, null, 2), "utf-8");
		renameSync(tempPath, path);
		return true;
	} catch {
		return false;
	}
}
