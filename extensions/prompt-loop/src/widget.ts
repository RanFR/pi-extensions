/**
 * TUI status bar, widget, and `/loop status` report formatting.
 */

import { formatDuration } from "./parser.ts";
import type { LoopSnapshot, LoopStopReason } from "./types.ts";

export const WIDGET_KEY = "prompt-loop";
export const STATUS_KEY = "prompt-loop";

const MAX_PROMPT_PREVIEW = 72;

function truncatePrompt(prompt: string): string {
	const singleLine = prompt.replace(/\s+/g, " ").trim();
	if (singleLine.length <= MAX_PROMPT_PREVIEW) return singleLine;
	return `${singleLine.slice(0, MAX_PROMPT_PREVIEW - 3)}...`;
}

function formatStopReason(reason: LoopStopReason | undefined): string {
	switch (reason) {
		case "max-count":
			return "reached max execution count";
		case "max-duration":
			return "reached max duration";
		case "aborted":
			return "aborted (Esc)";
		case "manual-stop":
			return "stopped by user";
		case "shutdown":
			return "session shutdown";
		default:
			return "stopped";
	}
}

export function formatStatusText(snap: LoopSnapshot, now: number): string | undefined {
	if (snap.phase === "stopped") return undefined;

	const countPart = snap.config.maxCount !== undefined ? `${snap.runsStarted}/${snap.config.maxCount}` : `${snap.runsStarted}`;
	const phaseLabel = snap.phase === "stopping" ? "stopping" : snap.inFlight ? "running" : "waiting";

	let timePart = "";
	if (snap.config.maxDurationMs !== undefined) {
		const remaining = Math.max(0, snap.startedAt + snap.config.maxDurationMs - now);
		timePart = ` · ${formatDuration(remaining)} left`;
	}

	return `loop ${countPart} (${phaseLabel}${timePart})`;
}

export function formatWidgetLines(snap: LoopSnapshot, now: number): string[] {
	const countPart = snap.config.maxCount !== undefined ? `run ${snap.runsStarted}/${snap.config.maxCount}` : `run ${snap.runsStarted}`;
	const elapsed = formatDuration((snap.endedAt ?? now) - snap.startedAt);
	const durationPart = snap.config.maxDurationMs !== undefined ? `${elapsed}/${formatDuration(snap.config.maxDurationMs)}` : elapsed;
	const modePart = snap.config.newSession ? "new-session" : "same-session";
	const errPart = snap.runsErrored > 0 ? ` · errors ${snap.runsErrored}` : "";

	let statePart: string;
	if (snap.phase === "stopping") {
		statePart = "stopping after current run";
	} else if (snap.inFlight) {
		statePart = "running";
	} else if (snap.nextCheckAt !== undefined) {
		const untilNext = Math.max(0, snap.nextCheckAt - now);
		statePart = `next check in ${formatDuration(untilNext)}`;
	} else {
		statePart = "waiting";
	}

	const header = `[loop] ${countPart} · every ${formatDuration(snap.config.intervalMs)} · ${durationPart} · ${modePart}${errPart} · ${statePart}`;
	const promptLine = `  Prompt (${snap.config.promptSource}): ${truncatePrompt(snap.config.prompt)}  (/loop stop)`;
	return [header, promptLine];
}

export function formatStatusReport(snap: LoopSnapshot, now: number): string {
	const elapsed = formatDuration((snap.endedAt ?? now) - snap.startedAt);
	const lines = [
		`Prompt loop status: ${snap.phase}${snap.stopReason ? ` (${formatStopReason(snap.stopReason)})` : ""}`,
		`  Interval:    ${formatDuration(snap.config.intervalMs)}`,
		`  Executions:  started=${snap.runsStarted}, completed=${snap.runsCompleted}, errors=${snap.runsErrored}${
			snap.config.maxCount !== undefined ? ` (max ${snap.config.maxCount})` : ""
		}`,
		`  Elapsed:     ${elapsed}${snap.config.maxDurationMs !== undefined ? ` / ${formatDuration(snap.config.maxDurationMs)}` : ""}`,
		`  Session:     ${snap.config.newSession ? "new session each run" : "same session"}`,
		`  Prompt:      [${snap.config.promptSource}] ${truncatePrompt(snap.config.prompt)}`,
	];

	if (snap.phase !== "stopped" && !snap.inFlight && snap.nextCheckAt !== undefined) {
		lines.push(`  Next check:  in ${formatDuration(Math.max(0, snap.nextCheckAt - now))}`);
	}

	return lines.join("\n");
}
