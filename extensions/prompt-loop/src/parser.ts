/**
 * Durations for /loop: the interval between two runs, and the limit of --duration.
 *
 * @module
 */

import { UsageError } from "@pi-extensions/command-kit";

/** Node's setInterval/setTimeout max safe delay is 2^31 - 1 ms (~24.85 days). */
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000;

const UNIT_MS: Record<string, number> = {
	s: 1_000,
	m: 60 * 1_000,
	h: 60 * 60 * 1_000,
	d: 24 * 60 * 60 * 1_000,
};

/**
 * Parses a human-readable duration string like "30s", "5m", "1h30m", "2d".
 * Returns milliseconds, or null if invalid or non-positive.
 */
export function parseDuration(input: string): number | null {
	const trimmed = input.trim().toLowerCase();
	if (!trimmed) return null;

	const tokenPattern = /(\d+)([smhd])/g;
	let total = 0;
	let matchedLength = 0;
	let match: RegExpExecArray | null = tokenPattern.exec(trimmed);

	while (match !== null) {
		const value = Number(match[1]);
		const unit = match[2];
		const unitMs = unit ? UNIT_MS[unit] : undefined;
		if (!Number.isFinite(value) || value <= 0 || unitMs === undefined) {
			return null;
		}
		total += value * unitMs;
		matchedLength += match[0].length;
		match = tokenPattern.exec(trimmed);
	}

	if (matchedLength !== trimmed.length || total <= 0) {
		return null;
	}
	return total;
}

/**
 * Formats a duration in milliseconds into a compact human-readable string.
 */
export function formatDuration(ms: number): string {
	const clamped = Math.max(0, Math.round(ms / 1_000));
	if (clamped === 0) return "0s";

	const days = Math.floor(clamped / 86_400);
	const hours = Math.floor((clamped % 86_400) / 3_600);
	const minutes = Math.floor((clamped % 3_600) / 60);
	const seconds = clamped % 60;

	const parts: string[] = [];
	if (days > 0) parts.push(`${days}d`);
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0) parts.push(`${minutes}m`);
	if (seconds > 0 && days === 0) parts.push(`${seconds}s`);
	return parts.join(" ");
}

/**
 * Reads the interval of a loop or the limit of --duration. The smallest unit is a second,
 * and nothing longer than a timer can wait is accepted. The command shows what is wrong
 * with the parameter or the option in front.
 *
 * @throws {UsageError} For what is no duration, or too long a one.
 */
export function readDuration(raw: string): number {
	const ms = parseDuration(raw);
	if (ms === null) throw new UsageError(`"${raw}" is not a duration; write one like 30s, 5m, 1h or 1h30m.`);
	if (ms > MAX_TIMER_MS) throw new UsageError("it cannot exceed 24d.");
	return ms;
}
