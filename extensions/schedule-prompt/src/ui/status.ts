/**
 * Shared UI helpers used by both the CronWidget and the JobsView overlay.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CronJob } from "../types.ts";

/** Cut `text` down to `max` characters, ending with "..." when something was cut. */
/** `text` cut to `max` columns; the three dots take a column each, so a line stays as wide as it was. */
import { truncate as cut } from "@pi-extensions/common";

export function truncate(text: string, max: number): string {
	return cut(text, max, "...");
}

/**
 * Status icon for a job row:
 * - `✗` disabled (muted)
 * - `⟳` a subagent run is in progress (persisted `lastStatus === "running"`; an
 *      inline fire is over before anything could show it as running)
 * - `!` last run errored
 * - `✓` otherwise
 *
 * Without `theme` the icon is plain (used for uncolored foreign-session rows where
 * embedding ANSI inside a dim-wrapped string renders inconsistently).
 */
export function jobStatusIcon(job: CronJob, theme?: Theme): string {
	if (!job.enabled) return theme ? theme.fg("muted", "✗") : "✗";
	if (job.lastStatus === "running") return theme ? theme.fg("warning", "⟳") : "⟳";
	if (job.lastStatus === "error") return theme ? theme.fg("error", "!") : "!";
	return theme ? theme.fg("success", "✓") : "✓";
}
