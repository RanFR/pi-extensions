import { describe, expect, it } from "vitest";
import { MAX_TIMER_MS, parseDuration } from "../src/duration.ts";

describe("parseDuration", () => {
	it("reads a single unit", () => {
		expect(parseDuration("30s")).toBe(30_000);
		expect(parseDuration("5m")).toBe(300_000);
		expect(parseDuration("2h")).toBe(7_200_000);
		expect(parseDuration("1d")).toBe(86_400_000);
	});

	it("reads units combined, in any case, with space around the whole", () => {
		expect(parseDuration("1h30m")).toBe(5_400_000);
		expect(parseDuration("2M15S")).toBe(135_000);
		expect(parseDuration(" 10m30s ")).toBe(630_000);
		expect(parseDuration("10m 30s")).toBeNull();
	});

	it("reads nothing into what is no duration", () => {
		expect(parseDuration("")).toBeNull();
		expect(parseDuration("0s")).toBeNull();
		expect(parseDuration("5x")).toBeNull();
		expect(parseDuration("-5m")).toBeNull();
		expect(parseDuration("1h30")).toBeNull();
		expect(parseDuration("abc")).toBeNull();
	});

	it("keeps the limit of a timer", () => {
		expect(MAX_TIMER_MS).toBe(2 ** 31 - 1);
	});
});
