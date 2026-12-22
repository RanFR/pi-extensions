/**
 * The model call that turns a naming request into a session name.
 *
 * One small request on the side of the conversation: no tools, no reasoning where the model
 * can switch it off and its lowest level where it cannot, a fresh session id and no cache
 * retention, so the conversation's provider state and prompt cache are left alone.
 */

import {
	type Api,
	type AssistantMessage,
	getSupportedThinkingLevels,
	type Model,
	type SimpleStreamOptions,
	type Usage,
	uuidv7,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { type NamingRequest, sanitizeTitle } from "./title.ts";

/**
 * How the request ended.
 *
 * Without a name, `reason` says who ended it: `cancelled` is the user's doing or the
 * session's end, with nothing to report; `timeout` is a model that did not answer in time;
 * `error` is anything the user can do something about.
 */
export type TitleOutcome =
	| { ok: true; title: string; usage: Usage; provider: string; model: string }
	| { ok: false; reason: "cancelled" | "timeout" | "error"; error: string };

/** Gives up on the request after this long, whatever the provider does with the abort. */
const CALL_TIMEOUT_MS = 20_000;
/** Room for the reasoning tokens of a model that cannot switch thinking off, ahead of the name itself. */
const MAX_TOKENS = 1024;

/** The part of the model registry the call needs, so a test can pass a stub. */
export type TitleSource = Pick<ModelRegistry, "streamSimple">;

/** The reasoning a name is asked with: none where the model can switch thinking off, its lowest level where it cannot. */
function lightestReasoning(model: Model<Api>): NonNullable<SimpleStreamOptions["reasoning"]> | undefined {
	const lowest = getSupportedThinkingLevels(model)[0];
	// Omitted rather than "off": pi-ai's reasoning option has no "off", and a request without one asks for no thinking.
	return lowest === "off" ? undefined : lowest;
}

/** The outcome for a call an abort ended, or undefined when neither signal fired. */
function abortedOutcome(signal: AbortSignal, deadline: AbortSignal, timeoutMs: number): TitleOutcome | undefined {
	if (deadline.aborted) return { ok: false, reason: "timeout", error: `no answer within ${timeoutMs / 1000} seconds` };
	if (signal.aborted) return { ok: false, reason: "cancelled", error: "cancelled" };
	return undefined;
}

/** The outcome for a response: pi-ai reports a refused or failed request with stopReason "error" instead of rejecting. */
function outcomeOf(response: AssistantMessage): TitleOutcome {
	if (response.stopReason !== "stop") {
		return { ok: false, reason: "error", error: response.errorMessage?.trim() || `the model stopped: ${response.stopReason}` };
	}
	const title = sanitizeTitle(
		response.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	);
	if (title === undefined) return { ok: false, reason: "error", error: "the model returned no name" };
	return { ok: true, title, usage: response.usage, provider: response.provider, model: response.model };
}

/** One name request: the model to ask, what it is asked, the abort signal and the timeout. */
export interface TitleCall {
	/** The model the name is asked of. */
	model: Model<Api>;
	/** The transcript summary the name is asked for. */
	request: NamingRequest;
	/** Aborts the call as soon as the caller gives up. */
	signal: AbortSignal;
	/** Hard deadline of the call. */
	timeoutMs?: number;
}

/**
 * Asks `model` for a name.
 *
 * The call is bounded by `timeoutMs` and ends as soon as `signal` or the deadline aborts,
 * even where a provider keeps a cancelled request open. It never rejects: a model that
 * failed, was refused, timed out or answered without a usable name is reported in the outcome.
 */
export async function requestTitle(source: TitleSource, { model, request, signal, timeoutMs = CALL_TIMEOUT_MS }: TitleCall): Promise<TitleOutcome> {
	const deadline = AbortSignal.timeout(timeoutMs);
	const combined = AbortSignal.any([signal, deadline]);
	// A signal that is aborted already does not fire the event, so it is checked here as well.
	const ended = abortedOutcome(signal, deadline, timeoutMs);
	if (ended) return ended;
	const aborted = new Promise<never>((_resolve, reject) => {
		combined.addEventListener("abort", () => reject(combined.reason), { once: true });
	});
	try {
		const reasoning = lightestReasoning(model);
		const stream = source.streamSimple(
			model,
			{
				systemPrompt: request.systemPrompt,
				messages: [{ role: "user", content: [{ type: "text", text: request.userText }], timestamp: Date.now() }],
			},
			{ ...(reasoning ? { reasoning } : {}), maxTokens: MAX_TOKENS, cacheRetention: "none", sessionId: uuidv7(), signal: combined },
		);
		const response = await Promise.race([stream.result(), aborted]);
		return abortedOutcome(signal, deadline, timeoutMs) ?? outcomeOf(response);
	} catch (error) {
		return (
			abortedOutcome(signal, deadline, timeoutMs) ?? {
				ok: false,
				reason: "error",
				error: error instanceof Error ? error.message : String(error),
			}
		);
	}
}
