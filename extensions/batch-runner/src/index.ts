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
import { debug } from "./debug.ts";
import { startBatch, createStopHandle, type StartPoint, type StopHandle } from "./executor.ts";
import { ManifestParseError, parseManifest, tokenizeArgs } from "./parser.ts";
import * as progress from "./progress.ts";
import * as report from "./report.ts";
import { retriesFromSettings } from "./settings.ts";
import type { BatchContext, BatchLeg, BatchState, BatchTask, EngineDeps, SettledBus, TaskRecord } from "./types.ts";
import { DEFAULT_ON_EXHAUST } from "./types.ts";

// User-facing strings (usage, notifications, dialogs) are in English, like those
// of the other extensions. Manifest content (titles, prompts) is whatever the
// user wrote and is passed through untouched.
const USAGE = [
	"Usage:",
	"  /batch <manifest> [--dry-run] [--start N] [--retries N] [--on-exhaust pause|skip|abort]",
	"  /batch stop [--now]    stop after the current task / abort it and stop at once",
	"  /batch status          show the progress of the batch",
].join("\n");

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
 * (ReplacedSessionContext). Neither the 1.4.0, 1.5.2, 1.7.0, 1.8.0, 1.9.0 nor 1.9.1 package root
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

/**
 * The whole number `value` names, or undefined when it is anything but a run of
 * digits. `parseInt` accepted `1.5` as 1 and started the batch at the wrong task.
 */
function wholeNumber(value: string): number | undefined {
	return /^\d+$/.test(value) ? Number(value) : undefined;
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

	pi.registerCommand("batch", {
		description: "Run prompt tasks from a manifest sequentially (stop, status: control a run)",
		getArgumentCompletions: (prefix) => {
			// Note: pi 1.9.1's getArgumentCompletions(prefix) still provides no
			// session context, so the listing can only use process.cwd() (in the
			// rare case where the session cwd differs from the extension process
			// cwd, completions may not match — an upstream API limitation).
			const raw = prefix.trim();
			const openedQuote = raw.startsWith('"');
			const p = openedQuote ? raw.slice(1) : raw;
			const items: { value: string; label: string; description?: string }[] = [];
			if ("stop".startsWith(p)) items.push({ value: "stop", label: "stop", description: "Stop the running batch" });
			if ("status".startsWith(p)) items.push({ value: "status", label: "status", description: "Show the progress of the batch" });
			try {
				for (const entry of fs.readdirSync(process.cwd(), { withFileTypes: true })) {
					if (!entry.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue;
					if (p && !entry.name.startsWith(p)) continue;
					// pi inserts command-argument completions verbatim from `value`
					// (no automatic quoting): file names containing spaces must carry
					// their own double quotes, or tokenizeArgs splits them into
					// multiple tokens; when the user already typed an opening quote,
					// close it too (same semantics as pi's built-in file completion).
					const value = openedQuote || /\s/.test(entry.name) ? `"${entry.name}"` : entry.name;
					items.push({ value, label: entry.name });
				}
			} catch {
				// Unreadable directory: only complete the subcommands.
			}
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			try {
				await dispatch(args, ctx);
			} catch (e) {
				ctx.ui.notify(`/batch failed: ${e instanceof Error ? e.message : String(e)}`, "error");
			}
		},
	});

	// ------------------------------------------------------------------
	// Command dispatch
	// ------------------------------------------------------------------

	async function dispatch(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
		debug(`[cmd] dispatch args=${JSON.stringify(rawArgs)} mode=${ctx.mode} activeBatch=${activeBatch ? "yes" : "null"}`);
		// tokenizeArgs also strips pi's `@` file-mention prefix: the editor inserts
		// completions as `@path`, and the core hands command args over verbatim
		// (nothing expands `@` on the command path), so `/batch @list.md` must
		// resolve like `/batch list.md`.
		const tokens = tokenizeArgs(rawArgs.trim());
		if (tokens.length === 0) {
			ctx.ui.notify(USAGE, "info");
			return;
		}

		const head = tokens[0]!;
		if (head === "stop") {
			await stopBatch(ctx, tokens.includes("--now"));
			return;
		}
		if (head === "status") {
			showStatus(ctx);
			return;
		}
		// The settings are read here, on the pi facade of the factory run that
		// registered this handler: it is the current one while a command runs,
		// whereas the facade goes stale once the batch replaces the session.
		await startBatchCommand(tokens, ctx, retriesFromSettings(pi.getSettings().retry));
	}

	// ------------------------------------------------------------------
	// /batch stop
	// ------------------------------------------------------------------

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

	async function startBatchCommand(tokens: string[], ctx: ExtensionCommandContext, defaultRetries: number): Promise<void> {
		// Pre-flight checks.
		if (ctx.mode !== "tui") {
			const msg = "/batch needs the interactive TUI mode (print/rpc/json modes have no interactive UI)";
			ctx.ui.notify(msg, "error"); // Modes with a UI (rpc) go through notify.
			if (!ctx.hasUI) console.error(msg); // notify is a no-op in print/json; fall back to stderr.
			return;
		}
		if (activeBatch) {
			ctx.ui.notify("A batch is already running: see /batch status, and stop it with /batch stop [--now] before starting another", "error");
			return;
		}
		if (!ctx.isIdle()) {
			ctx.ui.notify("The agent is running; wait until it is idle before starting a batch", "error");
			return;
		}

		// Option parsing. Precedence for the retry count, highest first: an explicit
		// --retries on this command line; the value saved in the progress file when
		// resuming (see the resume branch below); the default from pi's settings
		// for a new batch. Only options passed on this command line override the
		// progress file's saved values.
		const config = { retries: defaultRetries, onExhaust: DEFAULT_ON_EXHAUST, startAt: 1, dryRun: false };
		let retriesExplicit = false;
		let onExhaustExplicit = false;
		let startExplicit = false;
		let fileArg: string | undefined;
		for (let k = 0; k < tokens.length; k++) {
			const tok = tokens[k]!;
			if (tok === "--dry-run") {
				config.dryRun = true;
			} else if (tok === "--start" || tok === "--retries" || tok === "--on-exhaust") {
				const value = tokens[++k];
				if (value === undefined) {
					ctx.ui.notify(`${tok} needs a value\n${USAGE}`, "error");
					return;
				}
				if (tok === "--start") {
					const n = wholeNumber(value);
					if (n === undefined || n < 1) {
						ctx.ui.notify(`--start needs a whole number ≥ 1, got: ${value}`, "error");
						return;
					}
					config.startAt = n;
					startExplicit = true;
				} else if (tok === "--retries") {
					const n = wholeNumber(value);
					if (n === undefined) {
						ctx.ui.notify(`--retries needs a whole number ≥ 0, got: ${value}`, "error");
						return;
					}
					config.retries = n;
					retriesExplicit = true;
				} else {
					if (value !== "pause" && value !== "skip" && value !== "abort") {
						ctx.ui.notify(`--on-exhaust takes pause, skip or abort only, got: ${value}`, "error");
						return;
					}
					config.onExhaust = value;
					onExhaustExplicit = true;
				}
			} else if (tok.startsWith("--")) {
				ctx.ui.notify(`Unknown option: ${tok}\n${USAGE}`, "error");
				return;
			} else if (fileArg === undefined) {
				fileArg = tok;
			} else {
				ctx.ui.notify(`Unexpected argument: ${tok} (quote a path that contains spaces)\n${USAGE}`, "error");
				return;
			}
		}
		if (!fileArg) {
			ctx.ui.notify(`Missing the manifest file\n${USAGE}`, "error");
			return;
		}

		// Read the manifest.
		const listFile = path.resolve(ctx.cwd, fileArg);
		if (!fs.existsSync(listFile)) {
			ctx.ui.notify(`Manifest not found: ${listFile}`, "error");
			return;
		}
		let tasks: BatchTask[];
		try {
			const content = fs.readFileSync(listFile, "utf-8");
			tasks = parseManifest(content);
		} catch (e) {
			const msg =
				e instanceof ManifestParseError
					? `Could not parse the manifest: ${e.message}`
					: `Could not read the manifest: ${e instanceof Error ? e.message : String(e)}`;
			ctx.ui.notify(msg, "error");
			return;
		}

		// --start bounds check: dry-run preview must fail too (otherwise the
		// preview would show all tasks and mislead the user).
		if (config.startAt > tasks.length) {
			ctx.ui.notify(`--start ${config.startAt} is beyond the ${tasks.length} tasks of the manifest`, "error");
			return;
		}

		// dry-run: preview only.
		if (config.dryRun) {
			previewTasks(ctx, listFile, tasks, config.startAt);
			return;
		}

		// Resume detection: <manifest>.progress.json (not done) with non-terminal tasks.
		const saved = progress.loadProgress(listFile);
		let startPoint: StartPoint | undefined;
		let state: BatchState | undefined;
		if (saved) {
			const firstOpen = saved.tasks.find((t) => t.status === "pending" || t.status === "running");
			if (firstOpen) {
				const choice = await ctx.ui.select("An unfinished batch was found", [
					"Resume from where it stopped",
					"Start over from the beginning",
					"Cancel",
				]);
				if (choice === "Cancel" || choice === undefined) {
					ctx.ui.notify("Cancelled", "info");
					return;
				}
				if (choice === "Resume from where it stopped") {
					// The manifest was re-parsed: merge prompt/title/mode from the
					// manifest (authoritative) while keeping status from the file.
					if (saved.tasks.length !== tasks.length) {
						ctx.ui.notify(
							"The manifest has a different number of tasks than the saved progress (was it edited?); start over from the beginning instead",
							"error",
						);
						return;
					}
					// Options explicitly passed on this command line override the old
					// values in the progress file; omitted ones carry over (avoiding a
					// silent fallback to defaults). --start is meaningless when
					// resuming (the breakpoint decides the start); if given, say so.
					const overrides: string[] = [];
					if (retriesExplicit) {
						saved.retries = config.retries;
						overrides.push(`--retries=${config.retries} overrides the saved setting`);
					}
					if (onExhaustExplicit) {
						saved.onExhaust = config.onExhaust;
						overrides.push(`--on-exhaust=${config.onExhaust} overrides the saved setting`);
					}
					if (startExplicit) overrides.push("--start ignored (a resume starts at the breakpoint; --start applies when starting over)");
					if (overrides.length > 0) ctx.ui.notify(`Resuming: ${overrides.join("; ")}`, "info");
					const resumed = resumePlan(saved, firstOpen.index - 1);
					if (resumed.notify) ctx.ui.notify(resumed.notify, "warning");
					state = {
						...saved,
						tasks: saved.tasks.map((r, k) => ({
							...r,
							// Tasks left "running" by the last interruption reset to
							// pending; attempts are not touched here — runTask zeroes
							// them on a pending task's first start (pinned by tests).
							status: r.status === "running" ? ("pending" as const) : r.status,
							mode: tasks[k]!.mode,
							title: tasks[k]!.title,
							name: tasks[k]!.name,
							prompt: tasks[k]!.prompt,
						})),
					};
					startPoint = resumed.startPoint;
				} else {
					progress.backupDoneProgress(listFile);
				}
			} else {
				progress.backupDoneProgress(listFile);
			}
		}

		if (!state) {
			// Brand-new batch.
			state = {
				listFile,
				batchTitle: path.basename(listFile).replace(/\.(md|txt)$/i, ""),
				startedAt: Date.now(),
				updatedAt: Date.now(),
				retries: config.retries,
				onExhaust: config.onExhaust,
				tasks: tasks.map((t, k): TaskRecord => ({
					index: k + 1,
					mode: t.mode,
					title: t.title,
					name: t.name,
					prompt: t.prompt,
					status: k + 1 < config.startAt ? "skipped" : "pending",
					attempts: 0,
					error: k + 1 < config.startAt ? `skipped by --start ${config.startAt}` : undefined,
				})),
			};
			startPoint = { kind: "direct", index: config.startAt - 1 };
		}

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
		if (!state || !startPoint) return; // unreachable: every branch above sets both
		await startBatch(deps, leg, state, startPoint, stop);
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
