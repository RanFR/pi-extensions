/**
 * batch-runner: batch-processing extension for pi.
 *
 * Runs multiple prompt tasks from a manifest file sequentially in a single TUI
 * window:
 * - By default each task runs in a fresh session (context isolation);
 * - Tasks marked "continue" reuse the previous task's session;
 * - A failed task is retried at task level (--retries; unless given, the
 *   default follows pi's `retry.maxRetries` setting, see src/settings.ts); once
 *   retries are exhausted, behavior follows --on-exhaust (default pause);
 * - When everything finishes, a summary is shown and pi stays open.
 *
 * Usage:
 *   /batch <manifest> [--dry-run] [--start N] [--retries N] [--on-exhaust pause|skip|abort]
 *   /batch stop [--now]
 *   /batch status
 *
 * TUI mode only; startup is rejected in print/rpc/json mode.
 *
 * @module
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { command, files, sub, wholeNumber } from "@pi-extensions/command-kit";
import { messageOf } from "@pi-extensions/common";
import { debug } from "./debug.ts";
import { createStopHandle, type StartPoint, type StopHandle, startBatch } from "./executor.ts";
import { ManifestParseError, parseManifest } from "./parser.ts";
import * as progress from "./progress.ts";
import * as report from "./report.ts";
import { retriesFromSettings } from "./settings.ts";
import type { BatchContext, BatchLeg, BatchState, BatchTask, EngineDeps, OnExhaust, SettledBus, TaskRecord } from "./types.ts";
import { DEFAULT_ON_EXHAUST } from "./types.ts";

// User-facing strings (notifications, dialogs) are in English, like those of the
// other extensions. Manifest content (titles, prompts) is whatever the user wrote
// and is passed through untouched.

/**
 * Module-level "wiring" state.
 *
 * Observed behavior (pi 1.4.0, re-checked on 1.5.2 with no changes): every
 * session replacement (newSession/switchSession) creates a new resourceLoader
 * and re-runs the extension factory function (jiti only caches the factory
 * function object itself; the module is evaluated once). `let` variables inside
 * the factory body are rebuilt on each run and do not survive replacements;
 * only module-level variables persist.
 *
 * Therefore only "wiring" state may live here: event-listener slots and
 * re-entrancy flags. Batch data always uses the progress file as the single
 * source of truth.
 *
 * Warning: /reload re-evaluates this module in a new generation, zeroing both
 * settledListener and activeBatch. The running engine closure still holds the
 * old SettledBus (written into the old module instance's slot), while events
 * are only dispatched to handlers registered by the new instance → the engine
 * never receives agent_settled, the watchdog misjudges every task as
 * send-failed, and the batch degenerates into a failure loop. /reload is
 * forbidden while a batch runs (see README "运行中干预").
 */
let settledListener: ((event: { aborted: boolean }) => void) | undefined;
let activeBatch: ActiveBatch | null = null;

interface ActiveBatch {
	stop: StopHandle;
	listFile: string;
}

/**
 * Fresh context type received by session-switch callbacks
 * (ReplacedSessionContext). Neither the 1.4.0, 1.5.2, 1.7.0, 1.8.0, 1.9.0, 1.9.1, 1.10.0 nor 1.11.0 package root
 * exports the type name, so it is derived structurally from newSession's
 * withSession callback signature.
 */
type ReplacedSessionContext = Parameters<NonNullable<NonNullable<Parameters<ExtensionCommandContext["newSession"]>[0]>["withSession"]>>[0];

/** Adapts a real context into the narrow view the executor needs (structural subset of ExtensionCommandContext / ReplacedSessionContext). */
function adaptCtx(ctx: ExtensionCommandContext): BatchContext {
	return {
		isIdle: () => ctx.isIdle(),
		hasPendingMessages: () => ctx.hasPendingMessages(),
		waitForIdle: () => ctx.waitForIdle(),
		abort: () => ctx.abort(),
		sessionManager: {
			getSessionFile: () => ctx.sessionManager.getSessionFile(),
			getBranch: () => ctx.sessionManager.getBranch().map(adaptEntry),
		},
		ui: {
			select: (title, options) => ctx.ui.select(title, options),
			notify: (message, type) => ctx.ui.notify(message, type),
			setStatus: (key, text) => ctx.ui.setStatus(key, text),
			setWidget: (key, content) => ctx.ui.setWidget(key, content),
		},
		newSession: (opts) => {
			// Naming goes through `setup` straight into the session manager:
			// the old pi facade is stale after the session replacement.
			const name = opts.name;
			return ctx.newSession({
				...(name
					? {
							// biome-ignore lint/suspicious/useAwait: It is awaited, or left to run, as a promise by its callers.
							setup: async (sm: { appendSessionInfo: (name: string) => string }) => {
								sm.appendSessionInfo(name);
							},
						}
					: {}),
				withSession: (fresh) => opts.withSession(adaptFreshLeg(fresh)),
			});
		},
		switchSession: (p, opts) =>
			ctx.switchSession(p, {
				withSession: (fresh) => opts.withSession(adaptFreshLeg(fresh)),
			}),
	};
}

/** Wraps the real post-switch context into the complete leg the executor needs (fresh context + matching send function). */
function adaptFreshLeg(fresh: ReplacedSessionContext): BatchLeg {
	return {
		ctx: adaptCtx(fresh),
		send: (content, options) => fresh.sendUserMessage(content, options),
	};
}

/** Narrows a real session-branch entry into the read-only view the executor inspects. */
function adaptEntry(entry: SessionEntry): ReturnType<BatchContext["sessionManager"]["getBranch"]>[number] {
	if (entry.type === "message") {
		const m = entry.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
		return {
			type: entry.type,
			message: m ? { role: m.role ?? "", stopReason: m.stopReason, errorMessage: m.errorMessage } : undefined,
		};
	}
	return { type: entry.type };
}

export default function batchRunnerExtension(pi: ExtensionAPI): void {
	// agent_settled event bridge: re-register the handler on the current runner
	// at every factory execution (the old Extension object is discarded along
	// with the old runner). The handler connects to the engine through the
	// module-level listener slot and captures no pi/ctx runtime objects.
	pi.on("agent_settled", (event) => {
		settledListener?.({ aborted: event.aborted });
	});
	const settledBus: SettledBus = {
		subscribe(cb) {
			settledListener = cb;
			return () => {
				if (settledListener === cb) settledListener = undefined;
			};
		},
	};

	// pi's completion has no session context, so the manifest completes with the files
	// of the working directory of the process; where the session's differs, they may
	// not match.
	const manifests = () => files(() => process.cwd(), { extensions: [".md", ".txt"] });

	command(pi, "batch", {
		summary: "Run the prompt tasks of a manifest one after another",
		params: { manifest: { description: "The file that lists the tasks; in quotes when its name has spaces", complete: manifests() } },
		flags: {
			dryRun: "List the tasks and run none of them",
			start: { description: "Begin with task N", placeholder: "N", parse: wholeNumber(1) },
			retries: {
				description: "How often a failed task is tried again; pi's retry.maxRetries when left out",
				placeholder: "N",
				parse: wholeNumber(0),
			},
			onExhaust: { description: "What happens once the retries of a task are used up", choices: ["pause", "skip", "abort"] },
		},
		needsUI: "tui",
		details: ["Only in the interactive terminal."],
		subs: {
			stop: sub({
				summary: "End the running batch",
				flags: { now: "Abort the task in progress and stop at once" },
				run: ({ flags }, ctx) => stopBatch(ctx, flags.now),
			}),
			status: sub({ summary: "Show the progress of the batch", run: (_args, ctx) => showStatus(ctx) }),
		},
		run: async ({ params, flags }, ctx) => {
			try {
				await startBatchCommand(
					params.manifest,
					{ dryRun: flags.dryRun, startAt: flags.start, retries: flags.retries, onExhaust: flags.onExhaust },
					ctx,
					retriesFromSettings(pi.getSettings().retry),
				);
			} catch (e) {
				ctx.ui.notify(`/batch failed: ${e instanceof Error ? e.message : String(e)}`, "error");
			}
		},
	});

	// ------------------------------------------------------------------
	// /batch stop
	// ------------------------------------------------------------------

	// biome-ignore lint/suspicious/useAwait: It is awaited, or left to run, as a promise by its callers.
	async function stopBatch(ctx: ExtensionCommandContext, immediately: boolean): Promise<void> {
		debug(`[cmd] stop requested immediately=${immediately} activeBatch=${activeBatch ? activeBatch.listFile : "null"}`);
		if (!activeBatch) {
			ctx.ui.notify("No batch is running", "info");
			return;
		}
		if (immediately) {
			activeBatch.stop.stopFlag = "now";
			ctx.ui.notify("Aborting the current task and stopping the batch...", "warning");
			debug("[cmd] stopFlag=now");
			try {
				ctx.abort();
			} catch (e) {
				ctx.ui.notify(`Could not abort: ${e instanceof Error ? e.message : String(e)}`, "error");
			}
		} else {
			activeBatch.stop.stopFlag = "gentle";
			debug("[cmd] stopFlag=gentle");
			ctx.ui.notify("The batch stops once the current task ends; no further task will start...", "info");
		}
	}

	// ------------------------------------------------------------------
	// /batch status
	// ------------------------------------------------------------------

	function showStatus(ctx: ExtensionCommandContext): void {
		const listFile = activeBatch?.listFile;
		const state = listFile ? progress.loadProgress(listFile) : findLatestProgress(ctx);
		if (!state) {
			ctx.ui.notify("No batch is running or left unfinished", "info");
			return;
		}
		ctx.ui.notify(report.summaryLine(state), "info");
		ctx.ui.setWidget("batch-summary", report.widgetLines(state, Date.now()));
	}

	/** Fallback when activeBatch is lost (e.g. after /reload): scan *.progress.json in the current cwd. */
	function findLatestProgress(ctx: ExtensionCommandContext): BatchState | null {
		// With multiple candidates, pick the most recently modified (ties broken
		// by file name) to avoid depending on readdir order.
		try {
			let best: { name: string; mtime: number; state: BatchState } | undefined;
			for (const entry of fs.readdirSync(ctx.cwd)) {
				if (!entry.endsWith(".progress.json")) continue;
				const listFile = entry.slice(0, -".progress.json".length);
				const state = progress.loadProgress(path.resolve(ctx.cwd, listFile));
				if (!state) continue;
				let mtime = 0;
				try {
					mtime = fs.statSync(path.join(ctx.cwd, entry)).mtimeMs;
				} catch {
					// stat failure counts as oldest; still a candidate.
				}
				if (!best || mtime > best.mtime || (mtime === best.mtime && entry > best.name)) {
					best = { name: entry, mtime, state };
				}
			}
			return best?.state ?? null;
		} catch {
			// ignore
		}
		return null;
	}

	// ------------------------------------------------------------------
	// /batch <manifest> [options]
	// ------------------------------------------------------------------

	/** What the command line asked for; what it left out takes a default. */
	interface StartOptions {
		dryRun: boolean;
		startAt?: number;
		retries?: number;
		onExhaust?: OnExhaust;
	}

	/** The options of a batch once every default has filled its place. */
	interface ResolvedOptions {
		retries: number;
		onExhaust: OnExhaust;
		startAt: number;
		dryRun: boolean;
	}

	/** Everything the planning helpers need about this command invocation. */
	interface PlanInput {
		/** The manifest's tasks. */
		tasks: BatchTask[];
		/** Options as asked on this command line (undefined = not given). */
		asked: StartOptions;
		/** Options with defaults filled in. */
		options: ResolvedOptions;
	}

	/** Whether another batch, or a running agent, is in the way; says so when one is. */
	function blocked(ctx: ExtensionCommandContext): boolean {
		if (activeBatch) {
			ctx.ui.notify("A batch is already running: see /batch status, and stop it with /batch stop [--now] before starting another", "error");
			return true;
		}
		if (!ctx.isIdle()) {
			ctx.ui.notify("The agent is running; wait until it is idle before starting a batch", "error");
			return true;
		}
		return false;
	}

	/** The manifest at `fileArg`, relative to the working directory; null when it cannot be read or parsed, which is then said. */
	function readManifest(ctx: ExtensionCommandContext, fileArg: string): { listFile: string; tasks: BatchTask[] } | null {
		const listFile = path.resolve(ctx.cwd, fileArg);
		if (!fs.existsSync(listFile)) {
			ctx.ui.notify(`Manifest not found: ${listFile}`, "error");
			return null;
		}
		try {
			return { listFile, tasks: parseManifest(fs.readFileSync(listFile, "utf-8")) };
		} catch (e) {
			const reason = e instanceof ManifestParseError ? "Could not parse the manifest" : "Could not read the manifest";
			ctx.ui.notify(`${reason}: ${messageOf(e)}`, "error");
			return null;
		}
	}

	/** A batch nobody has run yet: every task pending but the ones before `--start`, which are skipped. */
	function freshBatch(listFile: string, tasks: BatchTask[], options: ResolvedOptions): { state: BatchState; startPoint: StartPoint } {
		return {
			startPoint: { kind: "direct", index: options.startAt - 1 },
			state: {
				listFile,
				batchTitle: path.basename(listFile).replace(/\.(md|txt)$/i, ""),
				startedAt: Date.now(),
				updatedAt: Date.now(),
				retries: options.retries,
				onExhaust: options.onExhaust,
				tasks: tasks.map((t, k): TaskRecord => {
					const skipped = k + 1 < options.startAt;
					return {
						index: k + 1,
						mode: t.mode,
						title: t.title,
						name: t.name,
						prompt: t.prompt,
						status: skipped ? "skipped" : "pending",
						attempts: 0,
						error: skipped ? `skipped by --start ${options.startAt}` : undefined,
					};
				}),
			},
		};
	}

	/**
	 * The unfinished batch of the progress file, with the manifest merged in (its
	 * prompt, title and mode are authoritative; the status is the file's). Null when
	 * the manifest no longer fits the progress, which is then said.
	 */
	function resumedBatch(
		ctx: ExtensionCommandContext,
		saved: BatchState,
		firstOpen: TaskRecord,
		{ tasks, asked, options }: PlanInput,
	): { state: BatchState; startPoint: StartPoint } | null {
		if (saved.tasks.length !== tasks.length) {
			ctx.ui.notify(
				"The manifest has a different number of tasks than the saved progress (was it edited?); start over from the beginning instead",
				"error",
			);
			return null;
		}
		// Options explicitly passed on this command line override the old values in
		// the progress file; omitted ones carry over (avoiding a silent fallback to
		// defaults). --start is meaningless when resuming (the breakpoint decides the
		// start); if given, say so.
		const overrides: string[] = [];
		if (asked.retries !== undefined) {
			saved.retries = options.retries;
			overrides.push(`--retries=${options.retries} overrides the saved setting`);
		}
		if (asked.onExhaust !== undefined) {
			saved.onExhaust = options.onExhaust;
			overrides.push(`--on-exhaust=${options.onExhaust} overrides the saved setting`);
		}
		if (asked.startAt !== undefined) overrides.push("--start ignored (a resume starts at the breakpoint; --start applies when starting over)");
		if (overrides.length > 0) ctx.ui.notify(`Resuming: ${overrides.join("; ")}`, "info");

		const resumed = resumePlan(saved, firstOpen.index - 1);
		if (resumed.notify) ctx.ui.notify(resumed.notify, "warning");
		return {
			startPoint: resumed.startPoint,
			state: {
				...saved,
				tasks: saved.tasks.map((r, k) => ({
					...r,
					// Tasks left "running" by the last interruption reset to pending;
					// attempts are not touched here — runTask zeroes them on a pending
					// task's first start (pinned by tests).
					status: r.status === "running" ? ("pending" as const) : r.status,
					mode: tasks[k]!.mode,
					title: tasks[k]!.title,
					name: tasks[k]!.name,
					prompt: tasks[k]!.prompt,
				})),
			},
		};
	}

	/**
	 * The batch to run. An unfinished one in the progress file is asked about
	 * first: resumed, or started over with the old progress moved aside. Null when
	 * the user cancelled (and was told).
	 */
	async function planBatch(
		ctx: ExtensionCommandContext,
		listFile: string,
		{ tasks, asked, options }: PlanInput,
	): Promise<{ state: BatchState; startPoint: StartPoint } | null> {
		const saved = progress.loadProgress(listFile);
		const firstOpen = saved?.tasks.find((t) => t.status === "pending" || t.status === "running");
		if (!saved || !firstOpen) {
			// Resume detection: <manifest>.progress.json (not done) with non-terminal tasks.
			if (saved) progress.backupDoneProgress(listFile);
			return freshBatch(listFile, tasks, options);
		}
		const choice = await ctx.ui.select("An unfinished batch was found", [
			"Resume from where it stopped",
			"Start over from the beginning",
			"Cancel",
		]);
		if (choice === undefined || choice === "Cancel") {
			ctx.ui.notify("Cancelled", "info");
			return null;
		}
		if (choice === "Resume from where it stopped") return resumedBatch(ctx, saved, firstOpen, { tasks, asked, options });
		progress.backupDoneProgress(listFile);
		return freshBatch(listFile, tasks, options);
	}

	async function startBatchCommand(fileArg: string, asked: StartOptions, ctx: ExtensionCommandContext, defaultRetries: number): Promise<void> {
		debug(`[cmd] start manifest=${JSON.stringify(fileArg)} mode=${ctx.mode} activeBatch=${activeBatch ? "yes" : "null"}`);
		if (blocked(ctx)) return;
		const manifest = readManifest(ctx, fileArg);
		if (!manifest) return;
		const { listFile, tasks } = manifest;

		// Precedence for the retry count, highest first: an explicit --retries on this
		// command line; the value saved in the progress file when resuming; the default
		// from pi's settings for a new batch. Only options passed on this command line
		// override the progress file's saved values.
		const options: ResolvedOptions = {
			retries: asked.retries ?? defaultRetries,
			onExhaust: asked.onExhaust ?? DEFAULT_ON_EXHAUST,
			startAt: asked.startAt ?? 1,
			dryRun: asked.dryRun,
		};

		// --start bounds check: dry-run preview must fail too (otherwise the
		// preview would show all tasks and mislead the user).
		if (options.startAt > tasks.length) {
			ctx.ui.notify(`--start ${options.startAt} is beyond the ${tasks.length} tasks of the manifest`, "error");
			return;
		}

		// dry-run: preview only.
		if (options.dryRun) {
			previewTasks(ctx, listFile, tasks, options.startAt);
			return;
		}

		const plan = await planBatch(ctx, listFile, { tasks, asked, options });
		if (!plan) return;
		const { state, startPoint } = plan;

		// Initialize the run.
		const stop = createStopHandle();
		activeBatch = { stop, listFile };
		progress.saveProgress(state);
		ctx.ui.setStatus("batch", report.statusText(state, Date.now()));

		// The bell is the executor's default (a terminal bell); nothing to override here.
		const deps: EngineDeps = {
			settled: settledBus,
			onBatchEnd: () => {
				activeBatch = null;
			},
		};
		const leg: BatchLeg = { ctx: adaptCtx(ctx), send: (content, options) => pi.sendUserMessage(content, options) };
		await startBatch({ deps, leg, state, start: startPoint, stop });
	}

	/**
	 * Plans the resume start point. Every open task has a plan: the breakpoint task
	 * itself (mode "new" or first task), its predecessor's session when that file
	 * still exists, or a fresh session with a notice when it does not.
	 */
	function resumePlan(saved: BatchState, openIndex: number): { startPoint: StartPoint; notify?: string } {
		const record = saved.tasks[openIndex]!;
		if (record.mode === "new") {
			return { startPoint: { kind: "direct", index: openIndex } };
		}
		if (openIndex === 0) {
			// The first task is marked "continue": per the documented behavior,
			// continue in the current interactive session.
			return { startPoint: { kind: "direct", index: 0 } };
		}
		const prev = saved.tasks[openIndex - 1]!;
		if (prev.sessionFile && fs.existsSync(prev.sessionFile)) {
			return { startPoint: { kind: "switch", sessionFile: prev.sessionFile, index: openIndex } };
		}
		return {
			startPoint: { kind: "fresh", index: openIndex },
			notify: `The session that task ${record.index} continues from is gone; it and the rest of the "continue" chain run in fresh sessions`,
		};
	}

	/** dry-run preview: output via notify so it scrolls naturally instead of pinning a permanent widget. */
	function previewTasks(ctx: ExtensionCommandContext, listFile: string, tasks: ReturnType<typeof parseManifest>, startAt: number): void {
		const lines: string[] = [];
		lines.push(`── Batch preview · ${path.basename(listFile)} · ${tasks.length} tasks${startAt > 1 ? ` · starting at ${startAt}` : ""}`);
		for (const t of tasks) {
			const skipNote = t.index < startAt ? " (skipped by --start)" : "";
			const nameNote = t.name ? ` · session name: ${t.name}` : "";
			lines.push(`${statusIcon(t.mode)} ${String(t.index).padStart(2, " ")} ${t.title}${skipNote}${nameNote}`);
		}
		lines.push(`Dry run: ${tasks.length} tasks listed, none executed. Drop --dry-run to run them.`);
		ctx.ui.notify(lines.join("\n"), "info");
	}

	function statusIcon(mode: "new" | "continue"): string {
		return mode === "new" ? "[new]" : "[continue]";
	}
}
