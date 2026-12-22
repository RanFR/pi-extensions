/**
 * The summary call, watched.
 *
 * pi's `compact()` asks a stream function for each request it makes. The function made here
 * hands it a stream that is the provider's, event for event, while reporting what goes through.
 *
 * pi-ai's stream is a queue with one consumer, so a listener cannot be attached: every event is
 * passed on to a second stream, which is the one the caller consumes. Its terminal event
 * resolves that stream's `result()`. Should the provider's stream end without one, or throw, an
 * error event is passed on in its place, so that nobody waits for a result that never comes.
 *
 * @module
 */

import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	StreamFunction,
	Usage,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

/** A provider's stream function, as the model registry gives one. */
export type ProviderStream = StreamFunction<Api, SimpleStreamOptions>;

/** Where what went through the stream is reported. */
export interface StreamSink {
	/** A request went out. `step` counts the requests of one compaction from 1. */
	request(step: number): void;
	/** The model produced `chars` more characters of its thinking, or of the summary. */
	delta(kind: "thinking" | "text", chars: number): void;
	/** Something arrived from the model, a delta or not. */
	activity(): void;
	/** The provider's stream ended without a final event, or threw: an error event went on in its place. */
	broken(reason: string): void;
}

/** What the caller of the stream is told when the provider's gave no final event. */
const NO_FINAL_EVENT = "The model stream ended without a final event";

/** What has been counted of one block of the model's output, by its index in the message. */
interface Counted {
	thinking: number;
	text: number;
}

/** The request a pump watches: which model it feeds, its abort signal, and where reports go. */
interface Pumped {
	model: Model<Api>;
	signal: AbortSignal | undefined;
	sink: StreamSink;
}

/**
 * `base`, watched: each request goes to `base` as it is, and what comes back is reported to
 * `sink` on its way to the caller.
 */
export function tapStream(base: ProviderStream, sink: StreamSink): ProviderStream {
	let requests = 0;
	return (model, context, options) => {
		const outer = createAssistantMessageEventStream();
		sink.request(++requests);
		// Not awaited: the caller consumes the outer stream while this fills it.
		void pump(() => base(model, context, options), outer, { model, signal: options?.signal, sink });
		return outer;
	};
}

async function pump(open: () => AssistantMessageEventStream, outer: AssistantMessageEventStream, req: Pumped): Promise<void> {
	const counted = new Map<number, Counted>();
	let terminal = false;
	try {
		for await (const event of open()) {
			if (event.type === "done" || event.type === "error") terminal = true;
			count(event, counted, req.sink);
			outer.push(event);
		}
	} catch (error) {
		if (terminal) return;
		broken(outer, req, error instanceof Error ? error.message : String(error));
		return;
	}
	if (!terminal) broken(outer, req, NO_FINAL_EVENT);
}

/**
 * Reports what an event adds. A block may arrive in deltas or whole: what a block that ended
 * holds beyond its deltas is counted at its end, so that either way the total is the block's.
 */
function count(event: AssistantMessageEvent, counted: Map<number, Counted>, sink: StreamSink): void {
	sink.activity();
	// `start` and the final events belong to the whole answer, not to a block of it.
	if (event.type === "start" || event.type === "done" || event.type === "error") return;
	const kind = event.type.startsWith("thinking") ? "thinking" : "text";
	const seen = counted.get(event.contentIndex) ?? { thinking: 0, text: 0 };
	if (event.type === "text_delta" || event.type === "thinking_delta") {
		seen[kind] += event.delta.length;
		sink.delta(kind, event.delta.length);
	} else if (event.type === "text_end" || event.type === "thinking_end") {
		const missing = event.content.length - seen[kind];
		if (missing > 0) sink.delta(kind, missing);
		seen[kind] = event.content.length;
	}
	counted.set(event.contentIndex, seen);
}

/** Passes on the error the caller is waiting for in place of the final event that did not come. */
function broken(outer: AssistantMessageEventStream, req: Pumped, reason: string): void {
	const { model, signal, sink } = req;
	const aborted = signal?.aborted === true;
	sink.broken(reason);
	outer.push({
		type: "error",
		reason: aborted ? "aborted" : "error",
		error: failure(model, aborted ? "Request was aborted" : reason, aborted ? "aborted" : "error"),
	});
}

/** The message a stream ends with when the request failed, in the shape pi-ai gives failures. */
function failure(model: Model<Api>, errorMessage: string, stopReason: "aborted" | "error"): AssistantMessage {
	const nothing = 0;
	const usage: Usage = {
		input: nothing,
		output: nothing,
		cacheRead: nothing,
		cacheWrite: nothing,
		totalTokens: nothing,
		cost: { input: nothing, output: nothing, cacheRead: nothing, cacheWrite: nothing, total: nothing },
	};
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason,
		errorMessage,
		timestamp: Date.now(),
	};
}
