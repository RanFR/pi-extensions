/**
 * prompt-loop: sends a prompt again and again, at a fixed interval.
 *
 * It waits for the interval and checks whether the session is idle; when it is, the
 * prompt goes out again, until the count (--count), the time (--duration), the
 * interrupt key or `/loop stop` ends the loop.
 *
 * Usage:
 *   /loop <interval> [--count N] [--duration D] [--new] [--file <path>] <prompt>
 *   /loop status
 *   /loop stop [--now]
 *
 * Only where something can be shown: the interactive terminal, or RPC.
 *
 * @module
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { command, files, sub, wholeNumber } from "@pi-extensions/command-kit";
import { LoopEngine } from "./engine.ts";
import { readDuration } from "./parser.ts";
import type { LoopConfig, LoopSessionLeg, LoopSnapshot } from "./types.ts";
import { formatStatusReport } from "./widget.ts";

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

	/** `/loop status`: the running loop, or the last one. */
	function showStatus(ctx: ExtensionCommandContext): void {
		const snap = activeEngine?.getSnapshot() ?? lastSnapshot;
		if (!snap) {
			ctx.ui.notify("No prompt loop has been started yet.", "info");
			return;
		}
		ctx.ui.notify(formatStatusReport(snap, Date.now()), "info");
	}

	/** `/loop stop`: after the run in progress, or at once. */
	function stopLoop(ctx: ExtensionCommandContext, now: boolean): void {
		if (!activeEngine?.isActive()) {
			ctx.ui.notify("No active prompt loop to stop.", "info");
			return;
		}
		activeEngine.requestStop(now);
	}

	/** `/loop <interval> [options] <prompt>`: the prompt from the line or from --file, then the engine starts. */
	// biome-ignore lint/suspicious/useAwait: It is awaited, or left to run, as a promise by its callers.
	async function startLoop(
		asked: { intervalMs: number; maxCount?: number; maxDurationMs?: number; newSession: boolean; file?: string; prompt?: string },
		ctx: ExtensionCommandContext,
	): Promise<void> {
		if (activeEngine?.isActive()) {
			ctx.ui.notify("A prompt loop is already running. Use `/loop stop` before starting a new one.", "warning");
			return;
		}

		let prompt: string;
		let promptSource: string;
		if (asked.file !== undefined) {
			const resolved = path.resolve(ctx.cwd, asked.file);
			try {
				prompt = fs.readFileSync(resolved, "utf8").trim();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to read prompt file "${asked.file}": ${msg}`, "error");
				return;
			}
			if (!prompt) {
				ctx.ui.notify(`Prompt file "${asked.file}" is empty.`, "error");
				return;
			}
			promptSource = asked.file;
		} else {
			prompt = asked.prompt ?? "";
			promptSource = "inline";
		}

		const config: LoopConfig = {
			intervalMs: asked.intervalMs,
			...(asked.maxCount !== undefined ? { maxCount: asked.maxCount } : {}),
			...(asked.maxDurationMs !== undefined ? { maxDurationMs: asked.maxDurationMs } : {}),
			newSession: asked.newSession,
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
	}

	command(pi, "loop", {
		summary: "Send a prompt again and again, at a fixed interval",
		params: { interval: { description: "How long to wait between two runs: 30s, 5m, 1h or 1h30m", parse: readDuration } },
		flags: {
			count: { description: "Stop after this many runs", aliases: ["--max", "-n"], placeholder: "N", parse: wholeNumber(1) },
			duration: { description: "Stop once this much time has passed", aliases: ["--max-time", "-d"], placeholder: "D", parse: readDuration },
			new: "Run every repetition in a session of its own",
			// pi's completion has no session context: the files of the working directory of the process.
			file: {
				description: "Read the prompt from this file instead of the command line",
				aliases: ["-f"],
				placeholder: "<path>",
				complete: files(() => process.cwd()),
			},
		},
		rest: { name: "prompt", description: "What to send on every run, as typed", optional: true },
		needsUI: "any",
		validate: ({ flags, rest }) => {
			if (flags.file !== undefined && !flags.file.trim()) return "--file names no file.";
			if (flags.file !== undefined && rest !== undefined) return "Name a file with --file, or write the prompt on the command line: not both.";
			if (flags.file === undefined && rest === undefined) return "Missing <prompt>: write it on the command line, or name a file with --file.";
			return undefined;
		},
		examples: ["/loop 5m --count 10 Check build status and fix any failing tests", "/loop 10m --duration 2h --new --file prompts/check.md"],
		subs: {
			status: sub({ summary: "Show the current or the last loop", needsUI: "any", run: (_args, ctx) => showStatus(ctx) }),
			stop: sub({
				summary: "End the running loop",
				flags: { now: "Abort the run in progress instead of letting it finish" },
				needsUI: "any",
				run: ({ flags }, ctx) => stopLoop(ctx, flags.now),
			}),
		},
		run: ({ params, flags, rest }, ctx) =>
			startLoop(
				{
					intervalMs: params.interval,
					maxCount: flags.count,
					maxDurationMs: flags.duration,
					newSession: flags.new,
					file: flags.file,
					prompt: rest,
				},
				ctx,
			),
	});
}
