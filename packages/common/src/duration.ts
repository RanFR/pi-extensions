/**
 * A duration as a person writes one at a command line: `30s`, `5m`, `1h30m`, `2d`.
 *
 * @module
 */

/**
 * The longest delay Node's timers hold. Anything above it is clamped to 1 ms with a
 * TimeoutOverflowWarning, so a one-shot a month out would fire at once and a month-long
 * interval would send its prompt thousands of times a second.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

const UNIT_MS: Record<string, number> = {
	s: 1_000,
	m: 60 * 1_000,
	h: 60 * 60 * 1_000,
	d: 24 * 60 * 60 * 1_000,
};

/**
 * Reads `30s`, `5m`, `1h30m` or `2d` (in any case, with space around it) into milliseconds.
 * Every part must be a whole positive number with a unit, and nothing else may be in the
 * string: `1h30`, `5x`, `-5m` and `0s` are no duration. Returns null for what is no duration.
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
		const unitMs = match[2] ? UNIT_MS[match[2]] : undefined;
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
