/**
 * Values a definition reads its options and parameters with.
 *
 * @module
 */

import { UsageError } from "./types.ts";

/** Reads a whole number of at least `min`, as `--count` and `--retries` take theirs. The command shows what is wrong with the option's name in front. */
export function wholeNumber(min: number): (raw: string) => number {
	return (raw) => {
		if (!/^\d+$/.test(raw)) throw new UsageError(`"${raw}" is not a whole number.`);
		const value = Number(raw);
		if (!Number.isSafeInteger(value)) throw new UsageError(`"${raw}" is too large a number.`);
		if (value < min) throw new UsageError(`it is below the minimum of ${min}.`);
		return value;
	};
}
