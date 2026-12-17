/**
 * The extension as pi runs it: a host that records what the extension does, with the clock and
 * the model under the test's control.
 */

import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import extension from "../src/index.ts";
import { forgetOverrides } from "../src/settings.ts";

type Handler = (event: any, ctx: ExtensionContext) => unknown;
type Completion = { value: string; label?: string; description?: string };

/** A command as the extension registered it. */
interface Registered {
	handler: (args: string, ctx: any) => Promise<void>;
	getArgumentCompletions?: (typed: string) => any;
}

interface HostOptions {
	/** pi's settings.json. */
	settings?: Record<string, unknown>;
	/** Default "tui". "print" is what pi sets outside the terminal UI and RPC: nothing to show anything in. */
	mode?: "tui" | "rpc" | "print";
	/** What the model registry answers, request by request. A request without a stream left is an error. */
	streams?: AssistantMessageEventStream[];
}

const SPEND: Usage = {
	input: 21_400,
	output: 530,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 21_930,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DETAILED = { compactionProgress: { mode: "detailed" } };

function answer(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "lan-1",
		usage: SPEND,
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function said(text: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "done", reason: "stop", message: answer(text) });
	return stream;
}

function failed(errorMessage: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "error", reason: "error", error: answer("", { stopReason: "error", errorMessage }) });
	return stream;
}

function delta(kind: "thinking" | "text", index: number, text: string): AssistantMessageEvent {
	const partial = answer(text);
	return kind === "thinking"
		? { type: "thinking_delta", contentIndex: index, delta: text, partial }
		: { type: "text_delta", contentIndex: index, delta: text, partial };
}

/** A threshold compaction of a context of 86,300 tokens, as pi announces it. */
function compaction(signal = new AbortController().signal): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		branchEntries: [],
		customInstructions: undefined,
		reason: "threshold",
		willRetry: false,
		signal,
		preparation: {
			firstKeptEntryId: "m9",
			messagesToSummarize: [
				{
					role: "user",
					content: "please fix the login bug",
					timestamp: 1,
				} as SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number],
			],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 86_300,
			previousSummary: undefined,
			fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		},
	};
}

const DONE_BY_PI = { compactionEntry: { summary: "## Goal", usage: SPEND }, fromExtension: false, reason: "threshold", willRetry: false };
const CANCELLED_BY_USER = { reason: "threshold", aborted: true, willRetry: false, fromExtension: false };

/** A pi that hands the extension its events, with the clock stopped at 0. */
function setup(options: HostOptions = {}) {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, Registered>();
	const settings = options.settings ?? {};
	const api = {
		on: (type: string, handler: Handler) => {
			handlers.set(type, handler);
		},
		registerCommand: (name: string, definition: Registered) => {
			commands.set(name, definition);
		},
		getSettings: () => ({ ...settings }),
	} as unknown as ExtensionAPI;
	extension(api);

	const statuses: Array<[key: string, text: string | undefined]> = [];
	const notify = vi.fn();
	const streams = [...(options.streams ?? [])];
	const streamSimple = vi.fn((_model: unknown, _context: unknown, _options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const stream = streams.shift();
		if (!stream) throw new Error("the test gave no stream for this request");
		return stream;
	});
	const mode = options.mode ?? "tui";
	const ctx = {
		mode,
		hasUI: mode !== "print",
		model: { id: "lan-1", provider: "test", reasoning: true },
		thinkingLevel: "high",
		modelRegistry: { streamSimple },
		ui: {
			notify,
			setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
		},
	} as unknown as ExtensionContext;

	return {
		ctx,
		statuses,
		notify,
		streamSimple,
		/** An event reaching the extension the way pi delivers it. */
		fire: (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx),
		/** The text last written to the footer. */
		status: () => statuses.at(-1)?.[1],
		/** What the command last told the user. */
		notified: () => notify.mock.calls.at(-1)?.[0] as string | undefined,
		/** `/<args>` run the way the terminal runs a command. */
		run: async (args: string) => {
			const definition = commands.get("compact-progress");
			if (!definition) throw new Error("the command is not registered");
			await definition.handler(args, ctx);
		},
		/** What Tab offers for what is typed after the command's name. */
		complete: async (typed: string) => ((await commands.get("compact-progress")?.getArgumentCompletions?.(typed)) ?? []) as Completion[],
	};
}

afterEach(() => {
	vi.useRealTimers();
	forgetOverrides();
});

describe("observe mode, the default", () => {
	it("leaves the summary to pi and shows the time and the phase", async () => {
		const host = setup();
		expect(await host.fire("session_before_compact", compaction())).toBeUndefined();
		expect(host.streamSimple).not.toHaveBeenCalled();
		expect(host.status()).toBe("compaction 0s · auto · 86.3k tok");
		vi.advanceTimersByTime(5_000);
		expect(host.status()).toBe("compaction 5s · auto · 86.3k tok");
		host.fire("before_provider_headers", { headers: {} });
		expect(host.status()).toBe("compaction 5s · auto · waiting for the model · 86.3k tok");
		vi.advanceTimersByTime(7_000);
		host.fire("session_compact", DONE_BY_PI);
		expect(host.status()).toBe("compaction done in 12s · 86.3k tok → summary 7 ch · 530 tok out");
	});

	it("keeps the last line for a while, then gives the footer back", () => {
		const host = setup();
		host.fire("session_before_compact", compaction());
		host.fire("session_compact", DONE_BY_PI);
		vi.advanceTimersByTime(14_999);
		expect(host.status()).toBe("compaction done in 0s · 86.3k tok → summary 7 ch · 530 tok out");
		vi.advanceTimersByTime(1);
		expect(host.status()).toBeUndefined();
		expect(host.statuses.every(([key]) => key === "compaction-progress")).toBe(true);
	});

	it("rewrites the line every second while the compaction runs, and stops once it ended", () => {
		const host = setup();
		host.fire("session_before_compact", compaction());
		vi.advanceTimersByTime(3_000);
		expect(host.statuses.map(([, text]) => text)).toEqual([
			"compaction 0s · auto · 86.3k tok",
			"compaction 1s · auto · 86.3k tok",
			"compaction 2s · auto · 86.3k tok",
			"compaction 3s · auto · 86.3k tok",
		]);
		host.fire("session_compact", DONE_BY_PI);
		vi.advanceTimersByTime(3_000);
		expect(host.statuses).toHaveLength(5);
	});

	it("says how a compaction failed, and that one was cancelled", () => {
		const failedHost = setup();
		failedHost.fire("session_before_compact", compaction());
		failedHost.fire("session_compact_failed", {
			...CANCELLED_BY_USER,
			aborted: false,
			errorMessage: "Auto-compaction failed: Summarization failed: 503",
		});
		expect(failedHost.status()).toBe("compaction failed after 0s · Auto-compaction failed: Summarization failed: 503");

		const cancelled = setup();
		cancelled.fire("session_before_compact", compaction());
		cancelled.fire("session_compact_failed", CANCELLED_BY_USER);
		expect(cancelled.status()).toBe("compaction cancelled after 0s");
	});
});

describe("where the footer does not tick", () => {
	it("RPC: a line when the phase changes, not when the second does", () => {
		const host = setup({ mode: "rpc" });
		host.fire("session_before_compact", compaction());
		expect(host.statuses).toHaveLength(1);
		vi.advanceTimersByTime(10_000);
		expect(host.statuses).toHaveLength(1);
		host.fire("before_provider_headers", { headers: {} });
		expect(host.status()).toBe("compaction 10s · auto · waiting for the model · 86.3k tok");
		host.fire("before_provider_headers", { headers: {} });
		expect(host.statuses).toHaveLength(2);
	});

	it("RPC: every phase of the extension's own call, as it happens", async () => {
		const pending = createAssistantMessageEventStream();
		const host = setup({ mode: "rpc", settings: DETAILED, streams: [pending] });
		const running = host.fire("session_before_compact", compaction());
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2_000);
		pending.push(delta("thinking", 0, "hmm"));
		await vi.advanceTimersByTimeAsync(0);
		pending.push({ type: "done", reason: "stop", message: answer("## Goal") });
		expect(await running).toBeDefined();
		host.fire("session_compact", { ...DONE_BY_PI, fromExtension: true });
		expect(host.statuses.map(([, text]) => text)).toEqual([
			"compaction 0s · auto · 86.3k tok",
			"compaction 0s · auto · waiting for the model · 86.3k tok",
			"compaction 2s · auto · thinking · 3 ch",
			"compaction done in 2s · 86.3k tok → summary 7 ch · 530 tok out",
		]);
	});

	it("print mode: nothing to show in, and the extension still keeps out of pi's call", async () => {
		const host = setup({ mode: "print" });
		expect(await host.fire("session_before_compact", compaction())).toBeUndefined();
		vi.advanceTimersByTime(60_000);
		expect(host.statuses).toEqual([]);
	});
});

describe("detailed mode", () => {
	it("makes the summary call itself, and shows what the model writes as it writes it", async () => {
		const pending = createAssistantMessageEventStream();
		const host = setup({ settings: DETAILED, streams: [pending] });
		const running = host.fire("session_before_compact", compaction());
		await vi.advanceTimersByTimeAsync(1_000);
		expect(host.streamSimple).toHaveBeenCalledTimes(1);
		expect(host.status()).toBe("compaction 1s · auto · waiting for the model · 86.3k tok");

		pending.push(delta("thinking", 0, "hmm"));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(host.status()).toBe("compaction 2s · auto · thinking · 3 ch");

		pending.push(delta("text", 1, "## Goal"));
		await vi.advanceTimersByTimeAsync(3_000);
		expect(host.status()).toMatch(/^compaction 5s · auto · writing the summary · 10 ch/);

		pending.push({ type: "done", reason: "stop", message: answer("## Goal") });
		expect(await running).toEqual({ compaction: expect.objectContaining({ summary: "## Goal", tokensBefore: 86_300 }) });
		host.fire("session_compact", { ...DONE_BY_PI, fromExtension: true });
		expect(host.status()).toBe("compaction done in 5s · 86.3k tok → summary 7 ch · 530 tok out");
	});

	it("does not count pi's requests while it makes its own", () => {
		const host = setup({ settings: DETAILED, streams: [said("## Goal")] });
		void host.fire("session_before_compact", compaction());
		host.fire("before_provider_headers", { headers: {} });
		expect(host.status()).toBe("compaction 0s · auto · waiting for the model · 86.3k tok");
	});

	it("shows a retry of its own call, and goes on", async () => {
		const host = setup({ settings: DETAILED, streams: [failed("503 Service Unavailable"), said("## Goal")] });
		const running = host.fire("session_before_compact", compaction());
		await vi.advanceTimersByTimeAsync(1_000);
		expect(host.status()).toBe("compaction 1s · auto · retry 1/3 in 1s · 503 Service Unavailable");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await running).toEqual({ compaction: expect.objectContaining({ summary: "## Goal" }) });
		expect(host.streamSimple).toHaveBeenCalledTimes(2);
	});

	it("hands the call back to pi when its own failed, and goes on as in observe mode", async () => {
		const host = setup({ settings: DETAILED, streams: [failed("400 Bad Request")] });
		expect(await host.fire("session_before_compact", compaction())).toBeUndefined();
		expect(host.status()).toBe("compaction 0s · auto · 86.3k tok");
		host.fire("before_provider_headers", { headers: {} });
		expect(host.status()).toBe("compaction 0s · auto · waiting for the model · 86.3k tok");
		await host.run("");
		expect(host.notified()).toContain(
			"This extension's summary call failed (Summarization failed: 400 Bad Request); pi's own call was used instead",
		);
	});

	it("makes the summary in print mode too, where nothing shows it", async () => {
		const host = setup({ mode: "print", settings: DETAILED, streams: [said("## Goal")] });
		expect(await host.fire("session_before_compact", compaction())).toEqual({ compaction: expect.objectContaining({ summary: "## Goal" }) });
		expect(host.statuses).toEqual([]);
	});
});

describe("cache refreshes", () => {
	it("are held back while pi compacts, when asked", () => {
		const host = setup({ settings: { compactionProgress: { stopWarming: true } } });
		expect(host.fire("cache_warming_decision", { action: "warm" })).toBeUndefined();
		host.fire("session_before_compact", compaction());
		expect(host.fire("cache_warming_decision", { action: "warm" })).toEqual({ action: "stop" });
		host.fire("session_compact_failed", CANCELLED_BY_USER);
		expect(host.fire("cache_warming_decision", { action: "warm" })).toBeUndefined();
	});

	it("run as pi decides by default", () => {
		const host = setup();
		host.fire("session_before_compact", compaction());
		expect(host.fire("cache_warming_decision", { action: "warm" })).toBeUndefined();
	});
});

describe("shutdown", () => {
	it("clears the footer, and the timer with it", () => {
		const host = setup();
		host.fire("session_before_compact", compaction());
		host.fire("session_shutdown", { reason: "quit" });
		expect(host.status()).toBeUndefined();
		vi.advanceTimersByTime(3_000);
		expect(host.statuses).toHaveLength(2);
	});
});

describe("/compact-progress", () => {
	it("shows its help for help, --help and -h", async () => {
		const host = setup();
		for (const args of ["help", "--help", "-h"]) {
			await host.run(args);
			expect(host.notified(), args).toMatch(
				/^\/compact-progress — Show in the footer how far a context compaction has got\n\nUsage:\n {2}\/compact-progress\n {2}\/compact-progress mode <observe\|detailed>\n {2}\/compact-progress thinking <on\|off>\n {2}\/compact-progress warming <stop\|allow>/,
			);
			expect(host.notified(), args).toContain('"compactionProgress" block of settings.json');
		}
	});

	it("describes the last compaction and the settings in effect", async () => {
		const host = setup();
		await host.run("");
		expect(host.notified()).toBe(
			"No compaction since pi started.\n\nMode: observe (settings.json)\nSummary thinking: on (settings.json)\nCache refreshes while compacting: allowed (settings.json)",
		);
		host.fire("session_before_compact", compaction());
		vi.advanceTimersByTime(3_000);
		host.fire("session_compact_failed", CANCELLED_BY_USER);
		await host.run("");
		expect(host.notified()).toContain("Last compaction: cancelled after 3s");
	});

	it("mode detailed: the next compaction is made by the extension", async () => {
		const host = setup({ streams: [said("## Goal")] });
		await host.run("mode detailed");
		expect(host.notified()).toBe("Compactions show what the model writes, as it writes it from the next one on, until pi exits or is reloaded");
		expect(await host.fire("session_before_compact", compaction())).toBeDefined();
		expect(host.streamSimple).toHaveBeenCalledTimes(1);
		await host.run("");
		expect(host.notified()).toContain("Mode: detailed (set by /compact-progress)");

		await host.run("mode observe");
		expect(await host.fire("session_before_compact", compaction())).toBeUndefined();
		expect(host.streamSimple).toHaveBeenCalledTimes(1);
	});

	it("a change outlives a new session, until pi exits or is reloaded", async () => {
		await setup().run("mode detailed");
		const next = setup({ streams: [said("## Goal")] });
		expect(await next.fire("session_before_compact", compaction())).toBeDefined();
	});

	it("thinking off and warming stop, each said in its own words", async () => {
		const host = setup({ settings: DETAILED, streams: [said("## Goal")] });
		await host.run("thinking off");
		expect(host.notified()).toBe("The summary is made without thinking in detailed mode, until pi exits or is reloaded");
		await host.fire("session_before_compact", compaction());
		expect(host.streamSimple.mock.calls[0]?.[2]).toMatchObject({ cacheRetention: "none" });
		expect(host.streamSimple.mock.calls[0]?.[2]?.reasoning).toBeUndefined();

		await host.run("warming stop");
		expect(host.notified()).toBe("Cache refreshes wait until a compaction is over, until pi exits or is reloaded");
		await host.run("");
		expect(host.notified()).toContain("Summary thinking: off (set by /compact-progress)");
		expect(host.notified()).toContain("Cache refreshes while compacting: held back (set by /compact-progress)");
	});

	it("refuses a value it does not know, the way every command does", async () => {
		const host = setup();
		await host.run("mode bogus");
		expect(host.notified()).toMatch(/^<observe\|detailed>: "bogus" is not one of observe, detailed\.\nUsage:\n {2}\/compact-progress$/m);
	});

	it("offers its values to Tab", async () => {
		const host = setup();
		expect((await host.complete("mode ")).map((item) => item.value)).toEqual(["mode observe ", "mode detailed "]);
		expect((await host.complete("thinking of")).map((item) => item.value)).toEqual(["thinking off "]);
	});
});
