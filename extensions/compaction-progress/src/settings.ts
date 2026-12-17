/**
 * What the extension does is decided in two places: the `compactionProgress` block of
 * settings.json holds the defaults, and /compact-progress changes them for as long as this pi
 * process lives.
 *
 * pi offers no way for an extension to write settings.json, and a command that edits a file
 * behind the user's back is a surprise; so the change of the command stays in memory, the way
 * /session-name's does.
 *
 * @module
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The pi settings as the extension reads them: its block is not part of pi's schema. */
export type PiSettings = ReturnType<ExtensionAPI["getSettings"]>;

export type Mode = "observe" | "detailed";

export interface ProgressSettings {
	/**
	 * What the footer shows while pi compacts. `observe` leaves pi's own summary call alone and
	 * shows the time and the phase; `detailed` has the extension make that call, so that what the
	 * model has written so far shows as well. Default `observe`.
	 */
	mode: Mode;
	/**
	 * Whether the summary is made at the thinking level of the session, as pi does. `false` only
	 * takes effect in `detailed` mode, where the extension makes the call. Default `true`.
	 */
	summaryThinking: boolean;
	/** Whether cache refreshes wait until the compaction is over. Default `false`. */
	stopWarming: boolean;
}

export const DEFAULT_SETTINGS: Readonly<ProgressSettings> = { mode: "observe", summaryThinking: true, stopWarming: false };

/** The settings as the `compactionProgress` block gives them. A field that is missing or malformed takes its default. Exported for unit tests. */
export function readSettings(settings: PiSettings): ProgressSettings {
	const raw: unknown = (settings as { compactionProgress?: unknown }).compactionProgress;
	const block = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	return {
		mode: block.mode === "detailed" ? "detailed" : "observe",
		summaryThinking: typeof block.summaryThinking === "boolean" ? block.summaryThinking : DEFAULT_SETTINGS.summaryThinking,
		stopWarming: typeof block.stopWarming === "boolean" ? block.stopWarming : DEFAULT_SETTINGS.stopWarming,
	};
}

/**
 * What /compact-progress changed, for as long as this pi process lives.
 *
 * Module level on purpose: pi runs the factory again for every new, resumed or forked session,
 * and the change is meant to outlive those.
 */
const overrides: Partial<ProgressSettings> = {};

/** The block of settings.json, with what /compact-progress changed on top. */
export function effectiveSettings(settings: PiSettings): ProgressSettings {
	const current = readSettings(settings);
	return {
		mode: overrides.mode ?? current.mode,
		summaryThinking: overrides.summaryThinking ?? current.summaryThinking,
		stopWarming: overrides.stopWarming ?? current.stopWarming,
	};
}

/** Whether a setting comes from /compact-progress rather than from settings.json. */
export function isOverridden(field: keyof ProgressSettings): boolean {
	return overrides[field] !== undefined;
}

export function override(change: Partial<ProgressSettings>): void {
	Object.assign(overrides, change);
}

/** Forgets what /compact-progress changed. Exported for the tests, which share this module. */
export function forgetOverrides(): void {
	for (const field of Object.keys(overrides) as (keyof ProgressSettings)[]) delete overrides[field];
}
