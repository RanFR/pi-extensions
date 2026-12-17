import type { Usage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { type CompactionStart, CompactionMonitor, STALL_MS, formatDuration, formatInt, formatTokens, shorten } from "../src/monitor.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const OBSERVE: CompactionStart = { reason: "threshold", mode: "observe", tokensBefore: 86_300, messages: 214, steps: 1 };
const DETAILED: CompactionStart = { ...OBSERVE, mode: "detailed" };

const SPEND: Usage = {
	input: 21_400,
	output: 530,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 21_930,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A monitor with a compaction that began at 0 and whose request went out at 1s. */
function started(info: CompactionStart = DETAILED): CompactionMonitor {
	const monitor = new CompactionMonitor();
	monitor.start(info, 0);
	monitor.requestStarted(1, SECOND);
	return monitor;
}

describe("CompactionMonitor: observe mode", () => {
	it("says the time, the trigger and the size of the context", () => {
		const monitor = new CompactionMonitor();
		expect(monitor.line()).toBeUndefined();
		monitor.start(OBSERVE, 0);
		expect(monitor.active).toBe(true);
		expect(monitor.line(0)).toBe("compaction 0s · auto · 86.3k tok");
		monitor.requestStarted(undefined, 2 * SECOND);
		expect(monitor.line(754 * SECOND)).toBe("compaction 12m34s · auto · waiting for the model · 86.3k tok");
	});

	it("names the trigger as pi does", () => {
		const monitor = new CompactionMonitor();
		monitor.start({ ...OBSERVE, reason: "manual" }, 0);
		expect(monitor.line(0)).toBe("compaction 0s · manual · 86.3k tok");
		monitor.start({ ...OBSERVE, reason: "overflow" }, 0);
		expect(monitor.line(0)).toBe("compaction 0s · overflow · 86.3k tok");
	});

	it("says nothing about requests or stalls, which it cannot know in pi's call", () => {
		const monitor = new CompactionMonitor();
		monitor.start(OBSERVE, 0);
		monitor.requestStarted(undefined, SECOND);
		monitor.requestStarted(undefined, 2 * SECOND);
		monitor.idleTimeout("5m");
		expect(monitor.line(10 * MINUTE)).not.toMatch(/request|no data/);
	});

	it("measures hours", () => {
		const monitor = new CompactionMonitor();
		monitor.start(OBSERVE, 0);
		monitor.requestStarted(undefined, SECOND);
		expect(monitor.line(2 * 3_600 * SECOND + 3 * MINUTE + 11 * SECOND)).toBe("compaction 2h03m · auto · waiting for the model · 86.3k tok");
	});
});

describe("CompactionMonitor: detailed mode", () => {
	it("says what the model has written and how fast", () => {
		const monitor = started();
		monitor.received("thinking", 120, 3 * SECOND);
		expect(monitor.line(4 * SECOND)).toBe("compaction 4s · auto · thinking · 120 ch");
		monitor.received("text", 100, 8 * SECOND);
		expect(monitor.line(9 * SECOND)).toBe("compaction 9s · auto · writing the summary · 220 ch · 16.7 ch/s");
	});

	it("gives no rate before there is enough output to measure it on", () => {
		const monitor = started();
		monitor.received("text", 120, 3 * SECOND);
		expect(monitor.line(3 * SECOND + 500)).not.toContain("ch/s");
		expect(monitor.line(6 * SECOND)).toContain("ch/s");
	});

	it("measures the rate over the recent past, not over the whole request", () => {
		const monitor = started();
		monitor.received("text", 100, 3 * SECOND);
		// Nothing for 57 seconds: the output stops, and so does the rate.
		expect(monitor.line(60 * SECOND)).toBe("compaction 1m00s · auto · writing the summary · 100 ch · 0.0 ch/s");
		expect(monitor.line(3 * SECOND + STALL_MS + SECOND)).toBe(
			"compaction 1m04s · auto · writing the summary · 100 ch · 0.0 ch/s · no data for 1m01s (timeout unknown)",
		);
	});

	it("says when nothing has arrived for a minute, and when the request is given up", () => {
		const monitor = started();
		monitor.idleTimeout("5m");
		expect(monitor.line(61 * SECOND)).toBe("compaction 1m01s · auto · waiting for the model · 86.3k tok · no data for 1m00s (timeout 5m)");
	});

	it("counts the two requests of a split turn as steps", () => {
		const monitor = started({ ...DETAILED, steps: 2 });
		monitor.received("text", 40, 4 * SECOND);
		expect(monitor.line(5 * SECOND)).toBe("compaction 5s · auto · step 1/2 · writing the summary · 40 ch");
		monitor.requestStarted(2, 6 * SECOND);
		monitor.received("text", 60, 7 * SECOND);
		expect(monitor.line(8 * SECOND)).toBe("compaction 8s · auto · step 2/2 · writing the summary · 100 ch");
	});

	it("counts a request that is made again after a retry", () => {
		const monitor = started();
		monitor.retry(1, 3, 4 * SECOND, "Summarization failed: 503", 10 * SECOND);
		expect(monitor.line(11 * SECOND)).toBe("compaction 11s · auto · retry 1/3 in 3s · Summarization failed: 503");
		expect(monitor.line(14 * SECOND)).toBe("compaction 14s · auto · retry 1/3 in 1s · Summarization failed: 503");
		monitor.requestStarted(2, 14 * SECOND);
		expect(monitor.line(15 * SECOND)).toBe("compaction 15s · auto · waiting for the model · 86.3k tok · attempt 2");
		monitor.received("text", 30, 16 * SECOND);
		expect(monitor.line(17 * SECOND)).toBe("compaction 17s · auto · writing the summary · 30 ch");
	});

	it("keeps the retry's first line and cuts it to what the footer has room for", () => {
		const monitor = started();
		monitor.retry(2, 3, SECOND, "Summarization failed: 503\n    at some place\n    at another", SECOND);
		expect(monitor.line(1_500)).toBe("compaction 1s · auto · retry 2/3 in 1s · Summarization failed: 503");
	});
});

describe("CompactionMonitor: how it ends", () => {
	it("done: how long it took, what went in and what came out", () => {
		const monitor = started();
		monitor.finish({ outcome: "done", summaryChars: 2081, usage: SPEND }, 754 * SECOND);
		expect(monitor.active).toBe(false);
		expect(monitor.line(800 * SECOND)).toBe("compaction done in 12m34s · 86.3k tok → summary 2,081 ch · 530 tok out");
	});

	it("done without usage: no token count that was never reported", () => {
		const monitor = started();
		monitor.received("text", 7, 2 * SECOND);
		monitor.finish({ outcome: "done" }, 3 * SECOND);
		expect(monitor.line(3 * SECOND)).toBe("compaction done in 3s · 86.3k tok → summary 7 ch");
	});

	it("failed, with pi's reason on the first line", () => {
		const monitor = started();
		monitor.finish({ outcome: "failed", error: "Auto-compaction failed: Summarization failed: 503" }, 754 * SECOND);
		expect(monitor.line(754 * SECOND)).toBe("compaction failed after 12m34s · Auto-compaction failed: Summarization failed: 503");
	});

	it("cancelled", () => {
		const monitor = started();
		monitor.finish({ outcome: "cancelled" }, 121 * SECOND);
		expect(monitor.line(121 * SECOND)).toBe("compaction cancelled after 2m01s");
	});

	it("ignores what is reported after the end", () => {
		const monitor = started();
		monitor.finish({ outcome: "cancelled" }, 121 * SECOND);
		monitor.requestStarted(2, 130 * SECOND);
		monitor.received("text", 10, 131 * SECOND);
		monitor.retry(1, 3, SECOND, "late", 131 * SECOND);
		expect(monitor.line(131 * SECOND)).toBe("compaction cancelled after 2m01s");
		expect(monitor.phaseKey()).toBe("end:cancelled");
	});

	it("a new compaction replaces the old line", () => {
		const monitor = started();
		monitor.finish({ outcome: "done", summaryChars: 10 }, 5 * SECOND);
		monitor.start(OBSERVE, 60 * SECOND);
		expect(monitor.line(60 * SECOND)).toBe("compaction 0s · auto · 86.3k tok");
		expect(monitor.active).toBe(true);
	});
});

describe("CompactionMonitor: falling back to pi's call", () => {
	it("goes on as in observe mode, from what pi reports", () => {
		const monitor = started();
		monitor.received("text", 50, 2 * SECOND);
		monitor.fellBack(3 * SECOND);
		expect(monitor.mode).toBe("observe");
		expect(monitor.line(3 * SECOND)).toBe("compaction 3s · auto · 86.3k tok");
		monitor.requestStarted(undefined, 4 * SECOND);
		expect(monitor.line(5 * SECOND)).toBe("compaction 5s · auto · waiting for the model · 86.3k tok");
	});

	it("does nothing once the compaction ended", () => {
		const monitor = started();
		monitor.finish({ outcome: "done" }, 2 * SECOND);
		monitor.fellBack(3 * SECOND);
		expect(monitor.mode).toBe("detailed");
	});
});

describe("CompactionMonitor: what the footer and the report are written from", () => {
	it("the phase key changes only when a line has to be rewritten where nothing ticks", () => {
		const monitor = new CompactionMonitor();
		expect(monitor.phaseKey()).toBe("none");
		monitor.start(DETAILED, 0);
		expect(monitor.phaseKey()).toBe("preparing:0");
		monitor.requestStarted(1, SECOND);
		expect(monitor.phaseKey()).toBe("waiting:0");
		monitor.received("text", 1, 2 * SECOND);
		expect(monitor.phaseKey()).toBe("writing:0");
		monitor.retry(1, 3, SECOND, "503", 3 * SECOND);
		expect(monitor.phaseKey()).toBe("retrying:1");
		monitor.requestStarted(2, 4 * SECOND);
		expect(monitor.phaseKey()).toBe("waiting:0");
		monitor.finish({ outcome: "done" }, 5 * SECOND);
		expect(monitor.phaseKey()).toBe("end:done");
	});

	it("the report tells where the time went", () => {
		expect(new CompactionMonitor().report()).toBeUndefined();
		const monitor = started();
		expect(monitor.report(2 * SECOND)).toBe(
			"Compaction in progress\nTrigger: threshold · mode: detailed\nContext before: 86,300 tokens in 214 messages\nRequests: 1\n  Preparing: 1s\n  Waiting for the model: 1s",
		);
		monitor.note("A note for the report");
		monitor.received("thinking", 100, 61 * SECOND);
		monitor.received("text", 200, 121 * SECOND);
		monitor.finish({ outcome: "done", summaryChars: 300, usage: SPEND }, 181 * SECOND);
		expect(monitor.report(999 * SECOND)).toBe(
			[
				"Last compaction: done in 3m01s",
				"Trigger: threshold · mode: detailed",
				"Context before: 86,300 tokens in 214 messages",
				"Requests: 1 · first output after 1m00s",
				"  Preparing: 1s",
				"  Waiting for the model: 1m00s",
				"  Thinking: 1m00s",
				"  Writing the summary: 1m00s",
				"Output seen: 100 ch thinking, 200 ch summary",
				"Summary usage: 21,400 tokens in, 530 out",
				"A note for the report",
			].join("\n"),
		);
	});

	it("the report keeps the error of a failed compaction", () => {
		const monitor = started();
		monitor.finish({ outcome: "failed", error: "Auto-compaction failed: x" }, SECOND);
		expect(monitor.report()).toContain("Error: Auto-compaction failed: x");
	});
});

describe("formatting", () => {
	it("durations", () => {
		expect(formatDuration(999)).toBe("0s");
		expect(formatDuration(45_000)).toBe("45s");
		expect(formatDuration(754_000)).toBe("12m34s");
		expect(formatDuration(7_381_000)).toBe("2h03m");
		expect(formatDuration(-5)).toBe("0s");
	});

	it("token counts", () => {
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1_000)).toBe("1k");
		expect(formatTokens(86_300)).toBe("86.3k");
		expect(formatTokens(1_234_567)).toBe("1.2M");
		expect(formatInt(2081)).toBe("2,081");
	});

	it("the first line of a text, cut", () => {
		expect(shorten("  \n  Summarization failed: 503  \nmore")).toBe("Summarization failed: 503");
		expect(shorten("abcdef", 5)).toBe("ab...");
		expect(shorten("")).toBe("");
	});
});
