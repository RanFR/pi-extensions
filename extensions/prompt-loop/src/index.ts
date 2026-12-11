/**
 * prompt-loop: fixed-interval prompt repetition extension for pi.
 *
 * Polls at a fixed interval to check whether the current prompt execution has
 * finished; when idle, dispatches the given prompt again until max execution
 * count, max duration, Esc abort, or `/loop stop` is reached.
 *
 * Usage:
 *   /loop <interval> [--count N] [--duration D] [--new] <prompt>
 *   /loop <interval> [--count N] [--duration D] [--new] --file <path>
 *   /loop status
 *   /loop stop [--now]
 *
 * TUI mode only; startup is rejected in print/rpc/json mode.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { LoopEngine } from "./engine.ts";
import { LoopParseError, parseLoopCommand } from "./parser.ts";
import type { LoopConfig, LoopSessionLeg, LoopSnapshot } from "./types.ts";
import { formatStatusReport } from "./widget.ts";

const USAGE = [
	"Usage:",
	"  /loop <interval> [--count N] [--duration D] [--new] <prompt>",
	"  /loop <interval> [--count N] [--duration D] [--new] --file <path>",
	"  /loop status         show current or last loop status",
	"  /loop stop [--now]   stop after current run / abort and stop immediately",
	"",
	"Examples:",
	"  /loop 5m --count 10 Check build status and fix any failing tests",
	"  /loop 10m --duration 2h --new --file @prompts/check.md",
].join("\n");

/**
 * Module-level wiring state so an active loop survives `newSession()` factory
 * re-runs (pi re-runs the extension factory on session replacement while
 * keeping the module instance cached).
 */
let activeEngine: LoopEngine | null = null;
let lastSnapshot: LoopSnapshot | null = null;
let replacingSession = false;

type ReplacedSessionContext = Parameters<NonNullable<NonNullable<Parameters<ExtensionCommandContext["newSession"]>[0]>["withSession"]>>[0];

function extractLastAssistantStopReason(entries: readonly SessionEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "message") continue;
		const msg = entry.message as { role?: unknown; stopReason?: unknown } | undefined;
		if (msg?.role === "assistant") {
			return typeof msg.stopReason === "string" ? msg.stopReason : undefined;
		}
	}
	return undefined;
}

function adaptFreshLeg(fresh: ReplacedSessionContext): LoopSessionLeg {
	return {
		isIdle: () => fresh.isIdle(),
		hasPendingMessages: () => fresh.hasPendingMessages(),
		abort: () => fresh.abort(),
		getLastAssistantStopReason: () => extractLastAssistantStopReason(fresh.sessionManager.getBranch()),
		sendPrompt: async (prompt) => {
			if (!fresh.model) throw new Error("No model selected");
			// This context's own sendUserMessage rejects when pi refuses the prompt.
			await fresh.sendUserMessage(prompt, { deliverAs: "followUp" });
		},
		ui: {
			notify: (message, type) => fresh.ui.notify(message, type),
			setStatus: (key, text) => fresh.ui.setStatus(key, text),
			setWidget: (key, content) => fresh.ui.setWidget(key, content),
		},
		newSession: async (opts) => {
			replacingSession = true;
			try {
				return await fresh.newSession({
					withSession: async (next) => {
						await opts.withSession(adaptFreshLeg(next));
					},
				});
			} finally {
				replacingSession = false;
			}
		},
	};
}

function adaptCommandLeg(pi: ExtensionAPI, ctx: ExtensionCommandContext): LoopSessionLeg {
	return {
		isIdle: () => ctx.isIdle(),
		hasPendingMessages: () => ctx.hasPendingMessages(),
		abort: () => ctx.abort(),
		getLastAssistantStopReason: () => extractLastAssistantStopReason(ctx.sessionManager.getBranch()),
		sendPrompt: async (prompt) => {
			// The refusals pi makes up front are checked here: pi.sendUserMessage only reports a
			// refusal elsewhere and resolves, which left the loop waiting for a run that never
			// started. `followUp` queues the prompt behind a turn the user is typing instead of
			// refusing it as "already processing".
			if (!ctx.model) throw new Error("No model selected");
			await pi.sendUserMessage(prompt, { deliverAs: "followUp" });
		},
		ui: {
			notify: (message, type) => ctx.ui.notify(message, type),
			setStatus: (key, text) => ctx.ui.setStatus(key, text),
			setWidget: (key, content) => ctx.ui.setWidget(key, content),
		},
		newSession: async (opts) => {
			replacingSession = true;
			try {
				return await ctx.newSession({
					withSession: async (fresh) => {
						await opts.withSession(adaptFreshLeg(fresh));
					},
				});
			} finally {
				replacingSession = false;
			}
		},
	};
}

export default function promptLoopExtension(pi: ExtensionAPI): void {
	pi.on("agent_settled", (event) => {
		activeEngine?.onSettled({ aborted: event.aborted });
	});

	pi.on("session_shutdown", () => {
		if (replacingSession) return;
		activeEngine?.shutdown();
		activeEngine = null;
	});

	pi.registerCommand("loop", {
		description: "Repeatedly run a prompt on a fixed-interval idle check with max count or max duration",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/loop requires interactive TUI mode.", "error");
				return;
			}

			let parsed: ReturnType<typeof parseLoopCommand>;
			try {
				parsed = parseLoopCommand(args);
			} catch (err) {
				const msg = err instanceof LoopParseError ? err.message : String(err);
				ctx.ui.notify(`${msg}\n\n${USAGE}`, "error");
				return;
			}

			if (parsed.kind === "help") {
				ctx.ui.notify(USAGE, "info");
				return;
			}

			if (parsed.kind === "status") {
				const snap = activeEngine?.getSnapshot() ?? lastSnapshot;
				if (!snap) {
					ctx.ui.notify("No prompt loop has been started yet.", "info");
					return;
				}
				ctx.ui.notify(formatStatusReport(snap, Date.now()), "info");
				return;
			}

			if (parsed.kind === "stop") {
				if (!activeEngine?.isActive()) {
					ctx.ui.notify("No active prompt loop to stop.", "info");
					return;
				}
				activeEngine.requestStop(parsed.now);
				return;
			}

			// parsed.kind === "start"
			if (activeEngine?.isActive()) {
				ctx.ui.notify("A prompt loop is already running. Use `/loop stop` before starting a new one.", "warning");
				return;
			}

			let prompt: string;
			let promptSource: string;
			if (parsed.filePath !== undefined) {
				const resolved = path.resolve(ctx.cwd, parsed.filePath);
				try {
					prompt = fs.readFileSync(resolved, "utf8").trim();
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					ctx.ui.notify(`Failed to read prompt file "${parsed.filePath}": ${msg}`, "error");
					return;
				}
				if (!prompt) {
					ctx.ui.notify(`Prompt file "${parsed.filePath}" is empty.`, "error");
					return;
				}
				promptSource = parsed.filePath;
			} else {
				prompt = parsed.inlinePrompt ?? "";
				promptSource = "inline";
			}

			const config: LoopConfig = {
				intervalMs: parsed.intervalMs,
				...(parsed.maxCount !== undefined ? { maxCount: parsed.maxCount } : {}),
				...(parsed.maxDurationMs !== undefined ? { maxDurationMs: parsed.maxDurationMs } : {}),
				newSession: parsed.newSession,
				prompt,
				promptSource,
			};

			const engine = new LoopEngine({
				config,
				leg: adaptCommandLeg(pi, ctx),
				onFinish: (snapshot) => {
					lastSnapshot = snapshot;
					if (activeEngine === engine) {
						activeEngine = null;
					}
				},
			});

			activeEngine = engine;
			engine.start();
		},
	});
}
