import { UsageError } from "@pi-extensions/command-kit";
import { describe, expect, it } from "vitest";
import { readDuration } from "../src/parser.ts";

// How a duration is read and spelled is common's (duration.ts, format.ts); readDuration is what /loop adds to it.

describe("readDuration", () => {
	it("reads what parseDuration reads", () => {
		expect(readDuration("30s")).toBe(30_000);
		expect(readDuration("1h30m")).toBe(5_400_000);
		expect(readDuration("24d")).toBe(2_073_600_000);
	});

	it("refuses what is no duration, and says how to write one", () => {
		expect(() => readDuration("abc")).toThrow(UsageError);
		expect(() => readDuration("abc")).toThrow('"abc" is not a duration; write one like 30s, 5m, 1h or 1h30m.');
		expect(() => readDuration("0s")).toThrow('"0s" is not a duration');
	});

	it("refuses what no timer can wait for", () => {
		expect(() => readDuration("25d")).toThrow("it cannot exceed 24d.");
	});
});
