/**
 * Shared UI helpers used by both the CronWidget and the JobsView overlay.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CronJob } from "../types.js";

/** Cut `text` down to `max` characters, ending with "..." when something was cut. */
export function truncate(text: string, max: number): string {
	return text.length > max ? `${text.substring(0, max - 3)}...` : text;
}

/**
 * Status icon for a job row:
 * - `✗` disabled (muted)
 * - `⟳` executing — persisted `lastStatus === "running"` (subagent jobs) or
 *      the scheduler's in-memory running flag (inline jobs)
 * - `!` last run errored
 * - `✓` otherwise
 *
 * Without `theme` the icon is plain (used for uncolored foreign-session rows where
 * embedding ANSI inside a dim-wrapped string renders inconsistently).
 */
export function jobStatusIcon(job: CronJob, running: boolean, theme?: Theme): string {
	if (!job.enabled) return theme ? theme.fg("muted", "✗") : "✗";
	if (running || job.lastStatus === "running") return theme ? theme.fg("warning", "⟳") : "⟳";
	if (job.lastStatus === "error") return theme ? theme.fg("error", "!") : "!";
	return theme ? theme.fg("success", "✓") : "✓";
}
