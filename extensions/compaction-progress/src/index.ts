/**
 * compaction-progress: the footer says how far a context compaction has got.
 *
 * pi's own indicator is a spinner and a fixed line for as long as the summary takes, which on a
 * slow model is hours. This extension puts one line in the footer: how long the compaction has
 * taken, what phase it is in and, at the user's choice, what the model has written so far.
 *
 * - observe (the default): pi makes the summary call as it always does. The extension listens
 *   to what happens around the call: when it starts, when a request goes out, how it ends.
 * - detailed: the extension makes the call, through pi's own `compact()` and the model registry,
 *   with a tap on the stream. That shows the output as it arrives. See takeover.ts for what else
 *   differs, and the README for the rest.
 *
 * The same hooks can take work off a slow model, at the user's choice: a summary made without
 * thinking, and no cache refreshes while the compaction runs.
 *
 * Usage:
 *   /compact-progress                 the report of the current or last compaction
 *   /compact-progress mode observe    time and phases (the default)
 *   /compact-progress mode detailed   also what the model has written
 *   /compact-progress thinking off    the summary without thinking (detailed mode)
 *   /compact-progress warming stop    no cache refreshes while pi compacts
 *
 * Settings, in settings.json: "compactionProgress": { "mode", "summaryThinking", "stopWarming" }.
 *
 * @module
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { command, type Completer, sub, UsageError } from "@pi-extensions/command-kit";
import { type CompactionEnd, CompactionMonitor } from "./monitor.ts";
import { effectiveSettings, isOverridden, override, type ProgressSettings } from "./settings.ts";
import { summarize } from "./takeover.ts";

const COMMAND = "compact-progress";
/** Every line goes through the same footer status, so that each replaces the last. */
const STATUS_KEY = "compaction-progress";
/** How often the footer is rewritten while a compaction runs, for the elapsed time. */
const TICK_MS = 1_000;
/** How long the last line of a compaction stays after the compaction ended. */
const HOLD_MS = 15_000;

const MODES = ["observe", "detailed"] as const;
const ON_OFF = ["on", "off"] as const;
const STOP_ALLOW = ["stop", "allow"] as const;

export default function (pi: ExtensionAPI) {
	// Every change of phase reaches the footer at once, where nothing ticks to rewrite it later.
	const monitor = new CompactionMonitor(() => paint());
	/**
	 * The footer of the session that is compacting. The timer has no context of its own, so the
	 * one of the event that began the compaction is kept for it.
	 */
	let ui: ExtensionUIContext | undefined;
	/** Only the terminal redraws on its own; only there does every second get its own line. */
	let animated = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let hold: ReturnType<typeof setTimeout> | undefined;
	/** The line in the footer, and the phase it was written in. */
	let shown: string | undefined;
	let shownPhase = monitor.phaseKey();

	/** Puts the monitor's line in the footer. */
	const paint = (): void => {
		if (!ui) return;
		const line = monitor.line();
		if (line === undefined || line === shown) return;
		const phase = monitor.phaseKey();
		// Where nothing ticks, a new line is written when the phase changes, not when the second does.
		if (!animated && phase === shownPhase) return;
		shown = line;
		shownPhase = phase;
		ui.setStatus(STATUS_KEY, line);
	};

	const stopTimers = (): void => {
		if (timer) clearInterval(timer);
		if (hold) clearTimeout(hold);
		timer = undefined;
		hold = undefined;
	};

	const clearStatus = (): void => {
		shown = undefined;
		ui?.setStatus(STATUS_KEY, undefined);
	};

	/** A compaction began: its line goes up now, and in the terminal it is rewritten every second. */
	const begin = (ctx: ExtensionContext): void => {
		stopTimers();
		ui = ctx.hasUI ? ctx.ui : undefined;
		animated = ctx.hasUI && ctx.mode === "tui";
		paint();
		if (animated) {
			timer = setInterval(() => {
				if (monitor.active) paint();
			}, TICK_MS);
		}
	};

	/** The compaction ended: its last line stays for a while, then the footer is given back. */
	const end = (result: CompactionEnd): void => {
		monitor.finish(result);
		if (timer) clearInterval(timer);
		timer = undefined;
		if (!ui) return;
		hold = setTimeout(() => {
			hold = undefined;
			// A compaction that began in the meantime has a line of its own.
			if (!monitor.active) clearStatus();
		}, HOLD_MS);
	};

	pi.on("session_before_compact", async (event, ctx) => {
		const settings = pi.getSettings();
		const current = effectiveSettings(settings);
		const { preparation } = event;
		monitor.start({
			reason: event.reason,
			mode: current.mode,
			tokensBefore: preparation.tokensBefore,
			messages: preparation.messagesToSummarize.length + preparation.turnPrefixMessages.length,
			steps: preparation.isSplitTurn ? 2 : 1,
		});
		begin(ctx);
		// observe: undefined leaves the compaction to pi, and the line to the events below.
		if (current.mode !== "detailed") return;
		const result = await summarize(event, ctx, { settings, summaryThinking: current.summaryThinking, progress: monitor });
		return result;
	});

	/**
	 * observe mode: the only sign pi gives that a summary request went out. It fires for every
	 * request of every caller, so pi's requests are timed by it, not counted by it.
	 */
	pi.on("before_provider_headers", () => {
		if (monitor.mode === "observe") monitor.requestStarted();
	});

	pi.on("session_compact", (event) => {
		end({ outcome: "done", summaryChars: event.compactionEntry.summary.length, usage: event.compactionEntry.usage });
	});

	pi.on("session_compact_failed", (event) => {
		end(event.aborted ? { outcome: "cancelled" } : { outcome: "failed", error: event.errorMessage });
	});

	pi.on("cache_warming_decision", () => {
		if (!monitor.active || !effectiveSettings(pi.getSettings()).stopWarming) return undefined;
		return { action: "stop" as const };
	});

	pi.on("session_shutdown", () => {
		stopTimers();
		clearStatus();
		ui = undefined;
	});

	const settingsReport = (): string => {
		const current = effectiveSettings(pi.getSettings());
		const origin = (field: keyof ProgressSettings) => (isOverridden(field) ? "set by /compact-progress" : "settings.json");
		return [
			`Mode: ${current.mode} (${origin("mode")})`,
			`Summary thinking: ${current.summaryThinking ? "on" : "off"} (${origin("summaryThinking")})`,
			`Cache refreshes while compacting: ${current.stopWarming ? "held back" : "allowed"} (${origin("stopWarming")})`,
		].join("\n");
	};

	command(pi, COMMAND, {
		summary: "Show in the footer how far a context compaction has got",
		subs: {
			mode: sub({
				summary: "What the footer shows: observe, the time and the phase; detailed, also what the model writes",
				params: {
					value: { description: "observe or detailed", placeholder: "observe|detailed", parse: oneOf(MODES), complete: choices(MODES) },
				},
				run: ({ params }, ctx) => {
					// The kit hands a parameter back as a string; reading it once more with its parser gives it its type.
					const mode = oneOf(MODES)(params.value);
					override({ mode });
					const shows = mode === "detailed" ? "what the model writes, as it writes it" : "the time and the phase";
					tell(ctx, `Compactions show ${shows} from the next one on, until pi exits or is reloaded`);
				},
			}),
			thinking: sub({
				summary: "Make the summary at the thinking level of the session, or without thinking",
				params: { value: { description: "on or off", placeholder: "on|off", parse: oneOf(ON_OFF), complete: choices(ON_OFF) } },
				run: ({ params }, ctx) => {
					const on = params.value === "on";
					override({ summaryThinking: on });
					tell(
						ctx,
						on
							? "The summary is made at the thinking level of the session again"
							: "The summary is made without thinking in detailed mode, until pi exits or is reloaded",
					);
				},
			}),
			warming: sub({
				summary: "Hold cache refreshes back while pi compacts, or let them run",
				params: {
					value: { description: "stop or allow", placeholder: "stop|allow", parse: oneOf(STOP_ALLOW), complete: choices(STOP_ALLOW) },
				},
				run: ({ params }, ctx) => {
					const stop = params.value === "stop";
					override({ stopWarming: stop });
					tell(
						ctx,
						stop
							? "Cache refreshes wait until a compaction is over, until pi exits or is reloaded"
							: "Cache refreshes run during compactions again",
					);
				},
			}),
		},
		details: [
			"While pi compacts the context, the footer shows one line: how long it has taken, whether it is waiting for the model, thinking, writing the summary or waiting to retry, and how large the context was. After it ends, the line says how it ended and stays for 15 seconds.",
			"observe leaves pi's summary call as it is and shows time and phases. detailed has the extension make that call, so that the line also shows how much the model has written and how fast, and says when nothing has arrived for a minute. The summary is written the same way, by pi's own compact(); when the call fails, pi's call takes over.",
			"thinking off makes the summary without thinking, which on a slow model can be most of the time. It takes effect in detailed mode only.",
			"warming stop holds cache refreshes back while pi compacts, so that nothing else competes with the summary on the model.",
			'A subcommand changes its setting until pi exits or is reloaded. The defaults come from the "compactionProgress" block of settings.json: { "mode": "observe", "summaryThinking": true, "stopWarming": false }.',
			"Without arguments: the report of the current or last compaction, and the settings in effect.",
		],
		examples: ["/compact-progress", "/compact-progress mode detailed", "/compact-progress thinking off", "/compact-progress warming stop"],
		run: (_args, ctx) => tell(ctx, [monitor.report() ?? "No compaction since pi started.", "", settingsReport()].join("\n")),
	});
}

/** Reads one of `values`. Anything else is refused the way the kit refuses an option a command does not have. */
function oneOf<T extends string>(values: readonly T[]): (raw: string) => T {
	return (raw) => {
		const value = values.find((candidate) => candidate === raw);
		if (value === undefined) throw new UsageError(`"${raw}" is not one of ${values.join(", ")}.`);
		return value;
	};
}

/** Offers `values`, from the first letter typed. */
function choices(values: readonly string[]): Completer {
	return ({ prefix }) => values.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
}

/** Shows `text` where the user reads: as a notification, or on stderr where pi has no UI to notify. */
function tell(ctx: ExtensionCommandContext, text: string): void {
	if (ctx.hasUI) ctx.ui.notify(text, "info");
	else console.error(text);
}
