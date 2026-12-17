/**
 * Durations for /loop: the interval between two runs, and the limit of --duration.
 *
 * @module
 */

import { UsageError } from "@pi-extensions/command-kit";
import { parseDuration } from "@pi-extensions/common";

/**
 * The longest loop or --duration: a whole number of days, so that the message can say the limit.
 * (Node's timers hold up to 2^31 - 1 ms, common's MAX_TIMER_MS, about 24.85 days.)
 */
const MAX_DURATION_MS = 24 * 24 * 60 * 60 * 1000;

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
	if (ms > MAX_DURATION_MS) throw new UsageError("it cannot exceed 24d.");
	return ms;
}
