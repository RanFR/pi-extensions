/**
 * The summary call made by the extension, in detailed mode, so that what the model writes is
 * seen while it writes it.
 *
 * pi's own `compact()` does the work: the same prompts, the same split of a turn, the same file
 * lists. What changes is who provides the stream: the model registry's, with a tap in it.
 *
 * pi does more around its own call. What can be repeated is repeated here: the retry policy and
 * the request timeouts of settings.json, and the file lists of an earlier summary that this
 * extension made, which pi leaves to the extension. What cannot be repeated is in the README.
 *
 * @module
 */

import type { RetryCallbacks, RetryPolicy, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { CompactionResult, ExtensionContext, SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { compact } from "@earendil-works/pi-coding-agent";
import { type Progress, formatDuration } from "./monitor.ts";
import type { PiSettings } from "./settings.ts";
import { type StreamSink, tapStream } from "./tap.ts";

/**
 * pi's defaults, for what settings.json leaves out. They are pi's, not this extension's:
 * parity.test.ts holds them to what a SettingsManager of pi answers.
 */
export const PI_DEFAULTS = {
	retry: { enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 },
	providerMaxRetryDelayMs: 60_000,
	httpIdleTimeoutMs: 300_000,
	/** What pi passes as a request timeout when the idle timeout is disabled. */
	noTimeoutMs: 2_147_483_647,
} as const;

/** What pi's `compact()` summarizes: the preparation of the event, in the type pi gives it. */
export type Preparation = Parameters<typeof compact>[0];

/** The file lists pi stores with a summary it made, in the summary's `details`. */
interface FileLists {
	readFiles?: unknown;
	modifiedFiles?: unknown;
}

/** The retry policy pi gives its own summary calls: settings.json, else its defaults. */
export function retryPolicy(settings: PiSettings): RetryPolicy {
	const retry = settings.retry;
	return {
		enabled: retry?.enabled ?? PI_DEFAULTS.retry.enabled,
		maxRetries: retry?.maxRetries ?? PI_DEFAULTS.retry.maxRetries,
		baseDelayMs: retry?.baseDelayMs ?? PI_DEFAULTS.retry.baseDelayMs,
		maxAgentDelayMs: retry?.maxAgentDelayMs ?? PI_DEFAULTS.retry.maxAgentDelayMs,
	};
}

/**
 * The options pi puts on its own summary requests, on top of the ones `compact()` asks for:
 * how long a request may hang, how often the provider layer retries it.
 */
export function requestOptions(settings: PiSettings, options?: SimpleStreamOptions): SimpleStreamOptions {
	return {
		...options,
		timeoutMs: requestTimeoutMs(settings),
		maxRetries: settings.retry?.provider?.maxRetries,
		maxRetryDelayMs: settings.retry?.provider?.maxRetryDelayMs ?? PI_DEFAULTS.providerMaxRetryDelayMs,
	};
}

/**
 * How long a summary request may hang: the provider timeout of settings.json, else the HTTP
 * idle timeout, which pi replaces by a very long one when it is disabled.
 */
export function requestTimeoutMs(settings: PiSettings): number {
	const idleTimeoutMs = httpIdleTimeoutMs(settings.httpIdleTimeoutMs);
	return settings.retry?.provider?.timeoutMs ?? (idleTimeoutMs === 0 ? PI_DEFAULTS.noTimeoutMs : idleTimeoutMs);
}

/**
 * settings.json's `httpIdleTimeoutMs` the way pi reads it: a number of milliseconds, that
 * number as text, or "disabled" for none. pi's default when it is none of these.
 */
export function httpIdleTimeoutMs(value: unknown): number {
	const asNumber = typeof value === "string" ? (value.trim().toLowerCase() === "disabled" ? 0 : Number(value.trim())) : value;
	return typeof asNumber === "number" && Number.isFinite(asNumber) && asNumber >= 0 ? Math.floor(asNumber) : PI_DEFAULTS.httpIdleTimeoutMs;
}

/** What the footer calls a request timeout: `5m`, `90s`, or `disabled`. */
export function timeoutLabel(timeoutMs: number): string {
	if (timeoutMs >= PI_DEFAULTS.noTimeoutMs) return "disabled";
	return timeoutMs % 60_000 === 0 ? `${timeoutMs / 60_000}m` : formatDuration(timeoutMs);
}

/**
 * The preparation, with the file lists of the previous summary added.
 *
 * pi carries the lists of a summary over to the next compaction, so that they accumulate, but
 * not when an extension made that summary: its `details` are the extension's to keep (see
 * `extractFileOperations` in pi's compaction.ts). This extension writes summaries in pi's own
 * format, so it carries them over itself. A summary pi made was carried over by pi already; one
 * another extension made, in another format, has nothing to carry.
 */
export function withCarriedFiles(preparation: Preparation, branchEntries: readonly SessionEntry[]): Preparation {
	if (preparation.previousSummary === undefined) return preparation;
	const previous = branchEntries.findLast((entry) => entry.type === "compaction" && entry.summary === preparation.previousSummary);
	if (previous?.type !== "compaction" || !previous.fromHook) return preparation;
	const details = typeof previous.details === "object" && previous.details !== null ? (previous.details as FileLists) : {};
	const read = stringList(details.readFiles);
	const modified = stringList(details.modifiedFiles);
	if (read.length === 0 && modified.length === 0) return preparation;
	const files = preparation.fileOps;
	return {
		...preparation,
		fileOps: {
			read: new Set([...files.read, ...read]),
			written: new Set(files.written),
			edited: new Set([...files.edited, ...modified]),
		},
	};
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export interface TakeoverOptions {
	settings: PiSettings;
	/** false: the summary is made without thinking, whatever the thinking level of the session. */
	summaryThinking: boolean;
	/** Where the call reports what it sees. */
	progress: Progress;
}

/**
 * Makes the summary pi asks about in `event`, and gives it back as the compaction to record.
 *
 * Undefined hands the compaction back to pi, which then makes the call itself: when there is no
 * model, when the user cancelled, and when the call failed. pi reports the first two; a failure
 * is noted for /compact-progress, and the footer goes on as in observe mode.
 */
export async function summarize(
	event: SessionBeforeCompactEvent,
	ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">,
	options: TakeoverOptions,
): Promise<{ compaction: CompactionResult } | undefined> {
	const model = ctx.model;
	if (!model) return undefined;
	const { progress, settings } = options;
	const preparation = withCarriedFiles(event.preparation, event.branchEntries);
	const tapped = tapStream(
		(request, context, streamOptions) => ctx.modelRegistry.streamSimple(request, context, requestOptions(settings, streamOptions)),
		sinkFor(progress),
	);
	const thinkingLevel = options.summaryThinking ? ctx.thinkingLevel : undefined;
	progress.idleTimeout(timeoutLabel(requestTimeoutMs(settings)));

	try {
		const result = await compact(
			preparation,
			model,
			undefined,
			undefined,
			event.customInstructions,
			event.signal,
			thinkingLevel,
			tapped,
			undefined,
			retryPolicy(settings),
			retryCallbacksFor(progress),
			undefined,
		);
		if (event.signal.aborted) return undefined;
		if (!result.summary.trim()) {
			progress.note("The model wrote an empty summary; pi's own call was used instead");
			progress.fellBack();
			return undefined;
		}
		return { compaction: result };
	} catch (error) {
		if (event.signal.aborted) return undefined;
		const reason = error instanceof Error ? error.message : String(error);
		progress.note(`This extension's summary call failed (${reason}); pi's own call was used instead`);
		progress.fellBack();
		return undefined;
	}
}

function sinkFor(progress: Progress): StreamSink {
	return {
		request: (step) => progress.requestStarted(step),
		delta: (kind, chars) => progress.received(kind, chars),
		activity: () => progress.activity(),
		broken: (reason) => progress.note(`A summary request ended without an answer: ${reason}`),
	};
}

/** What pi's retry loop tells the TUI, the footer hears here: a request failed and will be made again. */
function retryCallbacksFor(progress: Progress): RetryCallbacks {
	return {
		onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => progress.retry(attempt, maxAttempts, delayMs, errorMessage),
	};
}
