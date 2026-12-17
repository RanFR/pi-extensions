import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { type ProviderStream, tapStream } from "../src/tap.ts";

const MODEL = { id: "lan-1", provider: "test", api: "openai-completions" } as unknown as Model<"openai-completions">;
const CONTEXT = { messages: [] } as unknown as TranscriptContext;
const NO_FINAL_EVENT = "The model stream ended without a final event";

const NOTHING: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "lan-1",
		usage: NOTHING,
		stopReason: "stop",
		timestamp: 1,
	};
}

const FINAL = message("## Goal\nShip it");
const START: AssistantMessageEvent = { type: "start", partial: message("") };
const DONE: AssistantMessageEvent = { type: "done", reason: "stop", message: FINAL };

/** A provider's stream that has produced `events` already. */
function answered(events: AssistantMessageEvent[]): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	for (const event of events) stream.push(event);
	return stream;
}

/** A provider's stream that started and then ended without a final event, the way a broken connection can leave one. */
function cutOff(): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	stream.push(START);
	stream.end();
	return stream;
}

/** A sink that records what it is told. */
function spySink() {
	return { request: vi.fn(), delta: vi.fn(), activity: vi.fn(), broken: vi.fn() };
}

describe("tapStream", () => {
	it("passes every event on as it came, and the caller gets the provider's answer", async () => {
		const events: AssistantMessageEvent[] = [
			START,
			{ type: "text_start", contentIndex: 0, partial: message("") },
			{ type: "text_delta", contentIndex: 0, delta: "## Goal", partial: message("## Goal") },
			DONE,
		];
		const base = vi.fn<ProviderStream>(() => answered(events));
		const watched = spySink();
		const stream = tapStream(base, watched)(MODEL, CONTEXT);
		const seen: AssistantMessageEvent[] = [];
		for await (const event of stream) seen.push(event);
		expect(seen).toEqual(events);
		expect(await stream.result()).toBe(FINAL);
		expect(watched.request).toHaveBeenCalledWith(1);
	});

	it("counts a request every time a stream is asked for", () => {
		const watched = spySink();
		const tapped = tapStream(() => answered([DONE]), watched);
		void tapped(MODEL, CONTEXT).result();
		void tapped(MODEL, CONTEXT).result();
		expect(watched.request.mock.calls).toEqual([[1], [2]]);
	});

	it("counts what arrives, a block in deltas and a block sent whole alike", async () => {
		const events: AssistantMessageEvent[] = [
			{ type: "thinking_start", contentIndex: 0, partial: message("") },
			{ type: "thinking_delta", contentIndex: 0, delta: "ab", partial: message("") },
			{ type: "thinking_delta", contentIndex: 0, delta: "c", partial: message("") },
			{ type: "thinking_end", contentIndex: 0, content: "abc", partial: message("") },
			{ type: "text_start", contentIndex: 1, partial: message("") },
			{ type: "text_end", contentIndex: 1, content: "hello", partial: message("hello") },
			DONE,
		];
		const watched = spySink();
		await tapStream(() => answered(events), watched)(MODEL, CONTEXT).result();
		expect(watched.delta.mock.calls).toEqual([
			["thinking", 2],
			["thinking", 1],
			["text", 5],
		]);
		expect(watched.activity).toHaveBeenCalledTimes(events.length);
		expect(watched.broken).not.toHaveBeenCalled();
	});

	it("gives the caller an error when the provider's stream ends without a final event", async () => {
		const watched = spySink();
		const result = await tapStream(cutOff, watched)(MODEL, CONTEXT).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(NO_FINAL_EVENT);
		expect(result.usage).toEqual(NOTHING);
		expect(watched.broken).toHaveBeenCalledWith(NO_FINAL_EVENT);
	});

	it("gives the caller the error of a stream function that throws", async () => {
		const watched = spySink();
		const base: ProviderStream = () => {
			throw new Error('No API key found for provider "test"');
		};
		const result = await tapStream(base, watched)(MODEL, CONTEXT).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe('No API key found for provider "test"');
		expect(watched.broken).toHaveBeenCalledWith('No API key found for provider "test"');
	});

	it("calls a request that was cancelled cancelled, not failed", async () => {
		const controller = new AbortController();
		controller.abort();
		const watched = spySink();
		const result = await tapStream(cutOff, watched)(MODEL, CONTEXT, { signal: controller.signal }).result();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
	});

	it("hands the request to the provider as it was given", () => {
		const base = vi.fn<ProviderStream>(() => answered([DONE]));
		const options: SimpleStreamOptions = { cacheRetention: "none" };
		void tapStream(base, spySink())(MODEL, CONTEXT, options).result();
		expect(base.mock.calls).toEqual([[MODEL, CONTEXT, options]]);
	});
});
