/**
 * session-name: names a new session from its first prompt.
 *
 * A session's first prompt starts its run, and a second, small request on the side asks the
 * model for a name. It lands through pi.setSessionName() a few seconds later and does not
 * hold up the answer. A prompt short enough to be a name is used as it is, without a call.
 *
 * A session that already has a name keeps it (pi --name, /name, a fork of a named session),
 * and one that already holds a user prompt is left alone: /resume, /fork and `pi -c` never
 * rename anything.
 *
 * The answer goes out first and the request for the name a moment later: a provider that
 * serves one request at a time must not put the answer behind the name. pi awaits the
 * session_shutdown handler before it drops the runtime, so a name that is nearly done still
 * lands when the session is switched or pi exits; print mode would otherwise lose it
 * whenever the answer came before the name.
 *
 * A request that runs past its 20 seconds is noticed once per pi process: the first notice says
 * the session stays unnamed and that /session-name names it by hand, the rest stay silent, and
 * naming that lands again lets a later timeout say so once more. /session-name itself reports
 * a timeout any time.
 *
 * Usage:
 *   /session-name         name the session from its prompts so far, replacing its name
 *   /session-name off     no automatic naming, until pi exits or reloads
 *   /session-name on      automatic naming again
 *
 * Settings, in settings.json: "sessionName": { "enabled": true, "model": "provider/model-id" }.
 *
 * @module
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
	BorderedLoader,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { command, sub } from "@pi-extensions/command-kit";
import { messageOf, pause, sleep } from "@pi-extensions/common";
import { requestTitle, type TitleOutcome } from "./naming.ts";
import { buildNamingRequest, shortPromptTitle } from "./title.ts";

const COMMAND = "session-name";
/** How long session shutdown waits for a name that is nearly done before it cancels the request. */
const SHUTDOWN_GRACE_MS = 5_000;
/** How long cancelling may take before shutdown moves on. */
const SETTLE_MS = 500;
/**
 * The answer is sent first, the request for the name this much later. A provider that serves
 * one request at a time, a local llama.cpp with its default single slot for example, serves
 * whichever arrives first: the name is short, but it would still hold up the answer.
 */
const HEAD_START_MS = 1_000;
const CANCELLED: TitleOutcome = { ok: false, reason: "cancelled", error: "cancelled" };

/**
 * `/session-name off`, until `/session-name on` or a reload.
 *
 * Module level on purpose: pi runs the factory again for every new, resumed or forked
 * session, and the switch is meant to outlive those.
 */
let autoNamingDisabled = false;

/**
 * Whether an automatic naming request that ran out of time has been noticed once. Module level
 * on purpose, like the switch above: the notice belongs to the pi process, not to one session,
 * and `/reload` or a restart clears it. Naming that lands again clears it too, so a later round
 * of timeouts says so once more.
 */
let timeoutNoticeShown = false;

/** Forgets what outlives sessions: the `/session-name off` switch and the noticed timeout. Exported for unit tests, which live many sessions in one process. */
export function resetProcessState(): void {
	autoNamingDisabled = false;
	timeoutNoticeShown = false;
}

/** The `sessionName` block of settings.json. */
interface SessionNameSettings {
	/** Automatic naming after a session's first prompt. Default true. */
	enabled: boolean;
	/** `provider/model-id` of the model that writes the names. The session's model when unset. */
	model?: string;
}

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

/** Reads the `sessionName` block. A field that is missing or malformed takes its default rather than a guess. Exported for unit tests. */
export function readSettings(settings: Settings): SessionNameSettings {
	const raw: unknown = (settings as { sessionName?: unknown }).sessionName;
	const block = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const model = typeof block.model === "string" ? block.model.trim() : "";
	return {
		enabled: typeof block.enabled === "boolean" ? block.enabled : true,
		...(model ? { model } : {}),
	};
}

/** Whether the session holds a user prompt already, an images-only one included. Exported for unit tests. */
export function hasUserPrompt(entries: readonly SessionEntry[]): boolean {
	return entries.some((entry) => entry.type === "message" && entry.message.role === "user");
}

/** The text of the user prompts on the branch, oldest first. Assistant messages and tool results are not looked at. Exported for unit tests. */
export function userPromptTexts(entries: readonly SessionEntry[]): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		const text = typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (text.trim()) texts.push(text.trim());
	}
	return texts;
}

/** The model that writes the names, or why there is none. */
type NamingTarget = { model: Model<Api>; warnings: string[] } | { error: string };

function namingTarget(ctx: Pick<ExtensionContext, "model" | "modelRegistry">, settings: SessionNameSettings): NamingTarget {
	const current = ctx.model;
	if (!settings.model) return current ? { model: current, warnings: [] } : { error: "No model selected" };
	// The provider ends at the first slash: model ids have slashes of their own.
	const slash = settings.model.indexOf("/");
	const configured = slash > 0 ? ctx.modelRegistry.find(settings.model.slice(0, slash), settings.model.slice(slash + 1)) : undefined;
	const problem = `sessionName.model ${JSON.stringify(settings.model)} is ${configured ? "not signed in" : "not a known model"}`;
	if (!configured || !ctx.modelRegistry.hasConfiguredAuth(configured)) {
		// Named all the same, with the model the conversation uses; the warning says why.
		return current ? { model: current, warnings: [`${problem}; naming with the session model`] } : { error: problem };
	}
	return { model: configured, warnings: [] };
}

/** `request` under a loader that the interrupt key cancels. Where there is no terminal to show one (RPC, print), it just runs. */
async function underLoader(ctx: ExtensionCommandContext, request: (signal: AbortSignal) => Promise<TitleOutcome>): Promise<TitleOutcome> {
	if (ctx.mode !== "tui") return request(new AbortController().signal);
	const outcome = await ctx.ui.custom<TitleOutcome>((tui, theme, _keybindings, done) => {
		const loader = new BorderedLoader(tui, theme, "Naming session...");
		loader.onAbort = () => done(CANCELLED);
		request(loader.signal).then(done);
		return loader;
	});
	// The interrupt key closes the loader through onAbort; a host that closes it another way returns nothing, which cancels too.
	return outcome ?? CANCELLED;
}

export default function sessionNameExtension(pi: ExtensionAPI): void {
	/** The request in flight, if any, name included. There is at most one: the next one cancels the one before it. */
	let inFlight: { controller: AbortController; done: Promise<unknown>; awaitedOnShutdown: boolean } | undefined;
	/** Set when session_shutdown stops waiting: pi drops the runtime next, and nothing may be named any more. */
	let gone = false;
	/** Aborted at session shutdown, and it ends the head start: the answer is over, so the name need no longer wait for it to go out first. */
	const rush = new AbortController();

	/**
	 * Runs `call` as the request in flight and returns what it returns. `signal` aborts when
	 * the request has to stop: a later request, or a shutdown that is done waiting for it.
	 */
	function tracked<T>(awaitedOnShutdown: boolean, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const controller = new AbortController();
		inFlight?.controller.abort();
		const result = call(controller.signal);
		const done = result.then(
			() => undefined,
			() => undefined,
		);
		inFlight = { controller, done, awaitedOnShutdown };
		void done.then(() => {
			if (inFlight?.controller === controller) inFlight = undefined;
		});
		return result;
	}

	/** Records what the call spent and sets the name, unless the session was given one meanwhile and `replace` is false. */
	function applyName(ctx: ExtensionContext, outcome: Extract<TitleOutcome, { ok: true }>, replace: boolean): void {
		try {
			pi.appendUsage({ kind: COMMAND, provider: outcome.provider, model: outcome.model, usage: outcome.usage });
			// A name given meanwhile (/name, another extension) is the user's.
			if (!replace && pi.getSessionName()) return;
			pi.setSessionName(outcome.title);
		} catch (error) {
			ctx.ui.notify(`Could not name the session: ${messageOf(error)}`, "warning");
			return;
		}
		// The model answers again: a later round of timeouts may say so once more.
		timeoutNoticeShown = false;
		ctx.ui.notify(`Session named: ${outcome.title}`, "info");
	}

	/** `/session-name`: a name for the session from all of its prompts, replacing the one it has. */
	async function rename(ctx: ExtensionCommandContext): Promise<void> {
		const prompts = userPromptTexts(ctx.sessionManager.getBranch());
		if (prompts.length === 0) {
			ctx.ui.notify("Nothing to name yet: send a prompt first", "warning");
			return;
		}
		const target = namingTarget(ctx, readSettings(pi.getSettings()));
		if ("error" in target) {
			ctx.ui.notify(target.error, "error");
			return;
		}
		for (const warning of target.warnings) ctx.ui.notify(warning, "warning");

		// Read now: the loader below takes as long as the model does.
		const registry = ctx.modelRegistry;
		const request = buildNamingRequest(prompts);
		const outcome = await tracked(false, (signal) =>
			underLoader(ctx, (loaderSignal) =>
				requestTitle(registry, { model: target.model, request, signal: AbortSignal.any([signal, loaderSignal]) }),
			),
		);
		// The session ended while the loader was up: its runtime is gone, and there is nothing to tell.
		if (gone) return;
		if (!outcome.ok) {
			if (outcome.reason === "cancelled") ctx.ui.notify("Cancelled", "info");
			else ctx.ui.notify(`Could not name the session: ${outcome.error}`, "error");
			return;
		}
		applyName(ctx, outcome, true);
	}

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user" || autoNamingDisabled || gone) return;
		const prompt = event.prompt.trim();
		// An in-memory session (--no-session) is never listed, so it has no use for a name.
		if (!prompt || !ctx.sessionManager.getSessionFile()) return;
		// First prompts only: a session that has a name keeps it, one that has a prompt was named or chosen not to be.
		if (pi.getSessionName() || hasUserPrompt(ctx.sessionManager.getBranch())) return;

		const settings = readSettings(pi.getSettings());
		if (!settings.enabled) return;

		// Short enough to be its own name: no call, nothing to wait for.
		const own = shortPromptTitle(prompt);
		if (own) {
			pi.setSessionName(own);
			return;
		}

		const target = namingTarget(ctx, settings);
		if ("error" in target) {
			ctx.ui.notify(`Could not name the session: ${target.error}`, "warning");
			return;
		}
		for (const warning of target.warnings) ctx.ui.notify(warning, "warning");

		// Not awaited: the answer starts now, and the name lands when it is ready. Asking and
		// setting belong to the tracked request alike, so a shutdown that waits for it waits
		// for the name to be set, not only for the model to answer.
		void tracked(true, async (signal) => {
			await pause(HEAD_START_MS, AbortSignal.any([signal, rush.signal]));
			const outcome = await requestTitle(ctx.modelRegistry, { model: target.model, request: buildNamingRequest([prompt]), signal });
			if (gone) return outcome;
			if (outcome.ok) applyName(ctx, outcome, false);
			// A notice for every timeout would only be noise: a model that serves one request at a time
			// times out behind every long answer. The first one says anything: the session stays
			// unnamed, /session-name names it by hand, the rest stay silent. /session-name reports a
			// timeout any time.
			else if (outcome.reason === "timeout") {
				if (!timeoutNoticeShown) {
					timeoutNoticeShown = true;
					ctx.ui.notify(
						`Could not name the session: ${outcome.error}. /session-name names it manually; further timeouts stay silent`,
						"warning",
					);
				}
			} else if (outcome.reason === "error") ctx.ui.notify(`Could not name the session: ${outcome.error}`, "warning");
			return outcome;
			// Nothing here has anyone to report to; an unhandled rejection would still take pi down.
		}).catch(() => undefined);
	});

	pi.on("session_shutdown", async () => {
		rush.abort();
		const flight = inFlight;
		// pi awaits this handler before it invalidates the runtime, so a name that is nearly done is still set.
		if (flight?.awaitedOnShutdown) await Promise.race([flight.done, sleep(SHUTDOWN_GRACE_MS)]);
		gone = true;
		if (!flight) return;
		// Its result would land in a session that is gone.
		flight.controller.abort();
		await Promise.race([flight.done, sleep(SETTLE_MS)]);
	});

	/** `/session-name off` and `/session-name on`. */
	const switchAutomaticNaming = (naming: boolean, ctx: ExtensionCommandContext): void => {
		autoNamingDisabled = !naming;
		ctx.ui.notify(autoNamingDisabled ? "Automatic naming is off until pi exits or reloads" : "Automatic naming is on", "info");
	};

	command(pi, COMMAND, {
		summary: "Name the session from its prompts so far",
		subs: {
			off: sub({ summary: "No automatic naming until pi exits or reloads", run: (_args, ctx) => switchAutomaticNaming(false, ctx) }),
			on: sub({ summary: "Name new sessions again", run: (_args, ctx) => switchAutomaticNaming(true, ctx) }),
		},
		run: (_args, ctx) => rename(ctx),
	});
}
