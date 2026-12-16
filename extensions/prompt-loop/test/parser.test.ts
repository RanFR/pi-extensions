import { UsageError } from "@pi-extensions/command-kit";
import { describe, expect, it } from "vitest";
import { formatDuration, parseDuration, readDuration } from "../src/parser.ts";

describe("parseDuration", () => {
	it("parses single units", () => {
		expect(parseDuration("30s")).toBe(30_000);
		expect(parseDuration("5m")).toBe(300_000);
		expect(parseDuration("2h")).toBe(7_200_000);
		expect(parseDuration("1d")).toBe(86_400_000);
	});

	it("parses compound and uppercase durations", () => {
		expect(parseDuration("1h30m")).toBe(5_400_000);
		expect(parseDuration("2M15S")).toBe(135_000);
	});

	it("rejects invalid or zero durations", () => {
		expect(parseDuration("")).toBeNull();
		expect(parseDuration("0s")).toBeNull();
		expect(parseDuration("5x")).toBeNull();
		expect(parseDuration("-5m")).toBeNull();
		expect(parseDuration("abc")).toBeNull();
	});
});

describe("formatDuration", () => {
	it("formats durations compactly", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(45_000)).toBe("45s");
		expect(formatDuration(90_000)).toBe("1m 30s");
		expect(formatDuration(5_400_000)).toBe("1h 30m");
		expect(formatDuration(90_000_000)).toBe("1d 1h");
	});
});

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
