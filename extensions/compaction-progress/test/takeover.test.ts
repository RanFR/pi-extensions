import type { AssistantMessage, AssistantMessageEventStream, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { CompactionEntry, SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { compact, SettingsManager } from "@earendil-works/pi-coding-agent";
import { NO_TIMEOUT_MS } from "@pi-extensions/common";
import { describe, expect, it, vi } from "vitest";
import type { PiSettings } from "../src/settings.ts";
import { type Preparation, requestOptions, requestTimeoutMs, retryPolicy, summarize, timeoutLabel, withCarriedFiles } from "../src/takeover.ts";

type Message = Preparation["messagesToSummarize"][number];
type Host = Parameters<typeof summarize>[1];

/** The session's model: a reasoning model on the local network. */
const MODEL = { id: "lan-1", provider: "test", api: "openai-completions", name: "LAN model", reasoning: true } as unknown as NonNullable<
	Host["model"]
>;

const SPEND: Usage = {
	input: 21_400,
	output: 530,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 21_930,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const NO_FILES = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
const SETTINGS = {} as PiSettings;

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

function user(text: string): Message {
	return { role: "user", content: text, timestamp: 1 } as Message;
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

function preparation(extra: Partial<Preparation> = {}): Preparation {
	return {
		firstKeptEntryId: "m9",
		messagesToSummarize: [user("please fix the login bug"), user("also the logout one")],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 86_300,
		previousSummary: undefined,
		fileOps: { read: new Set(["src/login.ts"]), written: new Set<string>(), edited: new Set(["src/auth.ts"]) },
		settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		...extra,
	};
}

function event(preparation: Preparation, entries: SessionEntry[] = [], signal = new AbortController().signal): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		preparation,
		branchEntries: entries,
		customInstructions: undefined,
		reason: "threshold",
		willRetry: false,
		signal,
	};
}

/** A summary this extension made in an earlier compaction, in pi's format. */
const EARLIER: CompactionEntry = {
	type: "compaction",
	id: "c1",
	parentId: "m4",
	timestamp: "2026-01-01T00:00:00.000Z",
	summary: "PREVIOUS",
	firstKeptEntryId: "m5",
	tokensBefore: 40_000,
	fromHook: true,
	details: { readFiles: ["src/old.ts"], modifiedFiles: ["src/gone.ts"] },
};

function progress() {
	return {
		requestStarted: vi.fn(),
		received: vi.fn(),
		activity: vi.fn(),
		retry: vi.fn(),
		idleTimeout: vi.fn(),
		note: vi.fn(),
		fellBack: vi.fn(),
	};
}

/** A context whose model registry answers each request with the next of `streams`. */
function host(streams: AssistantMessageEventStream[] = [], thinkingLevel: Host["thinkingLevel"] = "high") {
	const streamSimple = vi.fn((_model: unknown, _context: unknown, _options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const stream = streams.shift();
		if (!stream) throw new Error("the test gave no stream for this request");
		return stream;
	});
	const ctx = { model: MODEL, modelRegistry: { streamSimple }, thinkingLevel } as unknown as Host;
	return { ctx, streamSimple };
}

const optionsOf = (call: unknown[] | undefined): SimpleStreamOptions | undefined => call?.[2] as SimpleStreamOptions | undefined;

describe("summarize", () => {
	it("records what pi's own compact() records for the same answer", async () => {
		const text = "## Goal\nShip the fix";
		const own = await compact(preparation(), MODEL, undefined, undefined, undefined, undefined, undefined, () => said(text));
		const mine = await summarize(event(preparation()), host([said(text)]).ctx, {
			settings: SETTINGS,
			summaryThinking: true,
			progress: progress(),
		});
		expect(mine).toEqual({ compaction: own });
		expect(mine?.compaction).toMatchObject({ firstKeptEntryId: "m9", tokensBefore: 86_300, usage: SPEND });
	});

	it("sends pi's prompt, with the conversation and the instructions of /compact", async () => {
		const { ctx, streamSimple } = host([said("## Goal")]);
		const happening = event(preparation());
		happening.customInstructions = "Focus on the login bug";
		await summarize(happening, ctx, { settings: SETTINGS, summaryThinking: true, progress: progress() });
		const prompt = JSON.stringify(streamSimple.mock.calls[0]?.[1]);
		expect(prompt).toContain("please fix the login bug");
		expect(prompt).toContain("also the logout one");
		expect(prompt).toContain("Additional focus: Focus on the login bug");
	});

	it("carries the file lists of a summary it made earlier over to the next", async () => {
		const before = preparation({ previousSummary: "PREVIOUS" });
		const mine = await summarize(event(before, [EARLIER]), host([said("## Goal")]).ctx, {
			settings: SETTINGS,
			summaryThinking: true,
			progress: progress(),
		});
		expect(mine?.compaction.summary).toBe(
			"## Goal\n\n<read-files>\nsrc/login.ts\nsrc/old.ts\n</read-files>\n\n<modified-files>\nsrc/auth.ts\nsrc/gone.ts\n</modified-files>",
		);
		expect(mine?.compaction.details).toEqual({ readFiles: ["src/login.ts", "src/old.ts"], modifiedFiles: ["src/auth.ts", "src/gone.ts"] });
		// The event's preparation is pi's, and other extensions read it: it is left as it was.
		expect([...before.fileOps.read]).toEqual(["src/login.ts"]);
	});

	it("leaves the lists to pi when the earlier summary was pi's own", () => {
		const before = preparation({ previousSummary: "PREVIOUS" });
		const piMade = { ...EARLIER, fromHook: false };
		expect(withCarriedFiles(before, [piMade])).toBe(before);
		expect(withCarriedFiles(before, [{ ...piMade, fromHook: undefined }])).toBe(before);
	});

	it("has nothing to carry from a summary another extension made in its own format", () => {
		const before = preparation({ previousSummary: "PREVIOUS" });
		const foreign: CompactionEntry = { ...EARLIER, details: { artifacts: ["a.md"] } };
		expect(withCarriedFiles(before, [foreign])).toBe(before);
	});

	it("has nothing to carry without an earlier summary, or when the entry is not on the branch", () => {
		const before = preparation();
		expect(withCarriedFiles(before, [EARLIER])).toBe(before);
		expect(withCarriedFiles(preparation({ previousSummary: "SOMETHING ELSE" }), [EARLIER])).toEqual(
			preparation({ previousSummary: "SOMETHING ELSE" }),
		);
	});

	it("asks for the thinking level of the session, or for none when thinking is off", async () => {
		const on = host([said("a")]);
		await summarize(event(preparation()), on.ctx, { settings: SETTINGS, summaryThinking: true, progress: progress() });
		expect(optionsOf(on.streamSimple.mock.calls[0])?.reasoning).toBe("high");
		const off = host([said("a")]);
		await summarize(event(preparation()), off.ctx, { settings: SETTINGS, summaryThinking: false, progress: progress() });
		expect(optionsOf(off.streamSimple.mock.calls[0])?.reasoning).toBeUndefined();
	});

	it("puts on the request what pi puts on its own: timeouts, retries, no cache write, the abort signal", async () => {
		const settings = { httpIdleTimeoutMs: "disabled", retry: { provider: { maxRetries: 5 } } } as unknown as PiSettings;
		const { ctx, streamSimple } = host([said("a")]);
		const controller = new AbortController();
		const seen = progress();
		await summarize(event(preparation(), [], controller.signal), ctx, { settings, summaryThinking: true, progress: seen });
		expect(optionsOf(streamSimple.mock.calls[0])).toMatchObject({
			timeoutMs: NO_TIMEOUT_MS,
			maxRetries: 5,
			maxRetryDelayMs: SettingsManager.inMemory().getProviderRetrySettings().maxRetryDelayMs,
			cacheRetention: "none",
			signal: controller.signal,
		});
		// The footer hears what a stalled request will be judged by.
		expect(seen.idleTimeout).toHaveBeenCalledWith("disabled");
	});

	it("tries a failed request again as settings.json says, and the footer hears of it", async () => {
		const { ctx, streamSimple } = host([failed("503 Service Unavailable"), said("## Goal")]);
		const seen = progress();
		const settings = { retry: { maxRetries: 2, baseDelayMs: 1 } } as unknown as PiSettings;
		const mine = await summarize(event(preparation()), ctx, { settings, summaryThinking: true, progress: seen });
		expect(mine?.compaction.summary).toMatch(/^## Goal/);
		expect(streamSimple).toHaveBeenCalledTimes(2);
		expect(seen.retry).toHaveBeenCalledWith({ attempt: 1, maxAttempts: 2, delayMs: expect.any(Number), reason: "503 Service Unavailable" });
		expect(seen.requestStarted.mock.calls).toEqual([[1], [2]]);
		expect(seen.fellBack).not.toHaveBeenCalled();
	});

	it("makes the two requests of a split turn, and counts them as two steps", async () => {
		const split = preparation({ isSplitTurn: true, turnPrefixMessages: [user("one long task"), answer("working on it")] });
		const { ctx, streamSimple } = host([said("## Goal\nHistory"), said("## Original Request\nFix it")]);
		const seen = progress();
		const mine = await summarize(event(split), ctx, { settings: SETTINGS, summaryThinking: true, progress: seen });
		expect(streamSimple).toHaveBeenCalledTimes(2);
		expect(seen.requestStarted.mock.calls).toEqual([[1], [2]]);
		expect(mine?.compaction.summary).toContain("**Turn Context (split turn):**");
	});

	it("hands the compaction back to pi when the request fails for good, and says why", async () => {
		const { ctx, streamSimple } = host([failed("400 Bad Request")]);
		const seen = progress();
		const mine = await summarize(event(preparation()), ctx, { settings: SETTINGS, summaryThinking: true, progress: seen });
		expect(mine).toBeUndefined();
		expect(streamSimple).toHaveBeenCalledTimes(1);
		expect(seen.fellBack).toHaveBeenCalledOnce();
		expect(seen.note.mock.calls.flat().join("\n")).toMatch(/400 Bad Request/);
	});

	it("hands the compaction back when the model writes nothing", async () => {
		const bare = preparation({ fileOps: NO_FILES });
		const seen = progress();
		const mine = await summarize(event(bare), host([said("  ")]).ctx, { settings: SETTINGS, summaryThinking: true, progress: seen });
		expect(mine).toBeUndefined();
		expect(seen.fellBack).toHaveBeenCalledOnce();
		expect(seen.note.mock.calls.flat().join("\n")).toMatch(/empty summary/);
	});

	it("hands a cancelled compaction back without a word", async () => {
		const controller = new AbortController();
		const pending = createAssistantMessageEventStream();
		controller.signal.addEventListener(
			"abort",
			() =>
				pending.push({ type: "error", reason: "aborted", error: answer("", { stopReason: "aborted", errorMessage: "Request was aborted" }) }),
			{ once: true },
		);
		const seen = progress();
		const running = summarize(event(preparation(), [], controller.signal), host([pending]).ctx, {
			settings: SETTINGS,
			summaryThinking: true,
			progress: seen,
		});
		controller.abort();
		expect(await running).toBeUndefined();
		expect(seen.fellBack).not.toHaveBeenCalled();
		expect(seen.note).not.toHaveBeenCalled();
	});

	it("makes no request when there is no model to make it with", async () => {
		const { ctx, streamSimple } = host();
		const none = { ...ctx, model: undefined } as Host;
		expect(await summarize(event(preparation()), none, { settings: SETTINGS, summaryThinking: true, progress: progress() })).toBeUndefined();
		expect(streamSimple).not.toHaveBeenCalled();
	});
});

describe("what pi puts on its own summary requests", () => {
	it("is pi's defaults where settings.json says nothing", () => {
		const defaults = SettingsManager.inMemory();
		expect(retryPolicy(SETTINGS)).toEqual(defaults.getRetrySettings());
		expect(requestOptions(SETTINGS)).toEqual({
			timeoutMs: defaults.getHttpIdleTimeoutMs(),
			maxRetries: defaults.getProviderRetrySettings().maxRetries,
			maxRetryDelayMs: defaults.getProviderRetrySettings().maxRetryDelayMs,
		});
	});

	it("follows settings.json", () => {
		const settings = {
			httpIdleTimeoutMs: 120_000,
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 10, provider: { timeoutMs: 60_000, maxRetries: 2, maxRetryDelayMs: 5_000 } },
		} as unknown as PiSettings;
		expect(retryPolicy(settings)).toEqual({ enabled: false, maxRetries: 0, baseDelayMs: 10, maxAgentDelayMs: 60_000 });
		expect(requestOptions(settings, { cacheRetention: "none" })).toEqual({
			cacheRetention: "none",
			timeoutMs: 60_000,
			maxRetries: 2,
			maxRetryDelayMs: 5_000,
		});
	});

	it('reads the idle timeout as pi does: a number, that number as text, "disabled", else pi\'s default', () => {
		const timeoutOf = (httpIdleTimeoutMs: unknown) => requestTimeoutMs({ httpIdleTimeoutMs } as unknown as PiSettings);
		expect(timeoutOf(120_000)).toBe(120_000);
		expect(timeoutOf(120_000.7)).toBe(120_000);
		expect(timeoutOf("250000")).toBe(250_000);
		expect(timeoutOf("Disabled")).toBe(NO_TIMEOUT_MS);
		expect(timeoutOf(-1)).toBe(SettingsManager.inMemory().getHttpIdleTimeoutMs());
		expect(timeoutOf("soon")).toBe(SettingsManager.inMemory().getHttpIdleTimeoutMs());
	});

	it("passes a very long timeout where pi disables the idle timeout", () => {
		expect(requestTimeoutMs({ httpIdleTimeoutMs: "disabled" } as PiSettings)).toBe(NO_TIMEOUT_MS);
		expect(requestTimeoutMs({ httpIdleTimeoutMs: "disabled", retry: { provider: { timeoutMs: 5_000 } } } as unknown as PiSettings)).toBe(5_000);
	});

	it("names a timeout as the footer does", () => {
		expect(timeoutLabel(300_000)).toBe("5m");
		expect(timeoutLabel(90_000)).toBe("1m30s");
		expect(timeoutLabel(NO_TIMEOUT_MS)).toBe("disabled");
	});
});
