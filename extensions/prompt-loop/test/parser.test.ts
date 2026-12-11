import { describe, expect, it } from "vitest";
import { formatDuration, LoopParseError, parseDuration, parseLoopCommand, stripAtPrefix } from "../src/parser.ts";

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

describe("stripAtPrefix", () => {
	it("strips a single leading @", () => {
		expect(stripAtPrefix("@prompts/check.md")).toBe("prompts/check.md");
		expect(stripAtPrefix("prompts/check.md")).toBe("prompts/check.md");
	});
});

describe("parseLoopCommand", () => {
	it("parses help, status, and stop subcommands", () => {
		expect(parseLoopCommand("")).toEqual({ kind: "help" });
		expect(parseLoopCommand("--help")).toEqual({ kind: "help" });
		expect(parseLoopCommand("status")).toEqual({ kind: "status" });
		expect(parseLoopCommand("stop")).toEqual({ kind: "stop", now: false });
		expect(parseLoopCommand("stop --now")).toEqual({ kind: "stop", now: true });
	});

	it("parses start with inline prompt and preserves flags inside prompt text", () => {
		const parsed = parseLoopCommand("5m --count 10 --duration 2h --new run vitest --reporter verbose");
		expect(parsed).toEqual({
			kind: "start",
			intervalMs: 300_000,
			maxCount: 10,
			maxDurationMs: 7_200_000,
			newSession: true,
			inlinePrompt: "run vitest --reporter verbose",
		});
	});

	it("parses --file with @ prefix and aliases", () => {
		const parsed = parseLoopCommand("30s -n 3 -d 10m -f @prompts/my-task.md");
		expect(parsed).toEqual({
			kind: "start",
			intervalMs: 30_000,
			maxCount: 3,
			maxDurationMs: 600_000,
			newSession: false,
			filePath: "prompts/my-task.md",
		});
	});

	it("supports -- separator before prompt starting with dash", () => {
		const parsed = parseLoopCommand("1m -- - check item 1");
		expect(parsed).toEqual({
			kind: "start",
			intervalMs: 60_000,
			newSession: false,
			inlinePrompt: "- check item 1",
		});
	});

	it("throws LoopParseError on invalid inputs", () => {
		expect(() => parseLoopCommand("invalid hello")).toThrow(LoopParseError);
		expect(() => parseLoopCommand("5m")).toThrow(LoopParseError);
		expect(() => parseLoopCommand("5m --count 0 hello")).toThrow(LoopParseError);
		expect(() => parseLoopCommand("5m --file a.md inline text")).toThrow(LoopParseError);
		expect(() => parseLoopCommand("5m --unknown hello")).toThrow(LoopParseError);
		expect(() => parseLoopCommand("stop --bad")).toThrow(LoopParseError);
	});
});
