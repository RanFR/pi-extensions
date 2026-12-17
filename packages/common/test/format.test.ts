import { describe, expect, it } from "vitest";
import { firstLine, formatDuration, formatInt, formatTokens, oneLine, truncate } from "../src/format.ts";

describe("formatDuration", () => {
	it("counts whole seconds, and from the first unit that is not zero on down", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(45_000)).toBe("45s");
		expect(formatDuration(12 * 60_000 + 34_000)).toBe("12m34s");
		expect(formatDuration(2 * 3_600_000 + 3 * 60_000)).toBe("2h03m");
		expect(formatDuration((86_400 + 2 * 3_600) * 1000)).toBe("1d02h");
	});

	it("does not round up to the next unit: 59.6 seconds is 59s", () => {
		expect(formatDuration(59_600)).toBe("59s");
	});

	it("reads a duration that is not a finite non-negative number as 0s", () => {
		expect(formatDuration(-5_000)).toBe("0s");
		expect(formatDuration(Number.NaN)).toBe("0s");
		expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0s");
	});
});

describe("text cut to the room there is", () => {
	it("folds whitespace and trims the ends for one line", () => {
		expect(oneLine("  a\n\t b   c ")).toBe("a b c");
	});

	it("takes the first line that says something", () => {
		expect(firstLine("\n\n  Error: things\n  broke\n")).toBe("Error: things");
		expect(firstLine("\n \n")).toBe("");
	});

	it("cuts to the length given, the ellipsis included, and leaves shorter text alone", () => {
		expect(truncate("abcdefgh", 5)).toBe("abcd…");
		expect(truncate("abcd", 5)).toBe("abcd");
		expect(truncate("abcdefgh", 5, "...")).toBe("ab...");
	});

	it("returns no more than the length given, however short it is", () => {
		expect(truncate("abcdef", 1)).toBe("…");
		expect(truncate("abcdef", 0)).toBe("");
	});
});

describe("counts", () => {
	it("an integer with the separator of pi's English output", () => {
		expect(formatInt(2081)).toBe("2,081");
		expect(formatInt(999)).toBe("999");
	});

	it("tokens as short as they read", () => {
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(86_300)).toBe("86.3k");
		expect(formatTokens(1_000)).toBe("1k");
		expect(formatTokens(1_234_567)).toBe("1.2M");
	});
});
