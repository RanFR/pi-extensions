/**
 * schedule-prompt — A pi extension for scheduling agent prompts
 *
 * Provides:
 * - A `schedule_prompt` tool for managing scheduled prompts
 * - A widget displaying all scheduled prompts with status
 * - /schedule-prompt command for interactive management
 * - Persistence via .pi/schedule-prompts.json (jobs) and .pi/schedule-prompts-settings.json (settings)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type OverlayHandle, Text } from "@earendil-works/pi-tui";
import { command } from "@pi-extensions/command-kit";
import { CronScheduler } from "./scheduler.ts";
import { loadSettings, type ScheduleSettings, saveSettings } from "./settings.ts";
import { CronStorage } from "./storage.ts";
import { isSubagentSession } from "./subagent.ts";
import { createCronTool } from "./tool.ts";
import type { ScheduledPromptDetails } from "./types.ts";
import { runAddFlow } from "./ui/add-flow.ts";
import { CronWidget } from "./ui/cron-widget.ts";
import { JobsView } from "./ui/jobs-view.ts";

export default function (pi: ExtensionAPI) {
	let storage: CronStorage;
	let scheduler: CronScheduler;
	let widget: CronWidget;
	// Refreshed in initializeSession; mutated by Settings submenu. The tool and
	// widget read via closure so toggles take effect without re-registering.
	let settings: ScheduleSettings = {};
	// False until session_start initializes this instance — and permanently false in
	// the subagent sessions this extension spawns itself (see subagent.ts). Those
	// sessions still get the tool and command, which refuse instead of touching a
	// scheduler that does not exist.
	let schedulingActive = false;
	const isWidgetVisible = () => settings.widgetVisible !== false;

	// Register custom message renderer for scheduled prompts. The renderer owns its
	// layout, so it applies the padding pi hands it (`outputPad`) — otherwise the
	// marker sits one column left of every other chat row.
	pi.registerMessageRenderer("scheduled_prompt", (message, options, theme) => {
		const details = message.details as ScheduledPromptDetails | undefined;
		const jobName = details?.jobName || "Unknown";
		const tag = details?.model ? ` (subagent: ${details.model})` : "";
		// Prompts are quoted; results and errors are shown as-is.
		const suffix = (text: string | undefined, quoted: boolean) => {
			if (!text) return "";
			return theme.fg("dim", ` → ${quoted ? `"${text}"` : text}`);
		};

		let line: string;
		switch (details?.mode) {
			case "subagent_start":
				line = theme.fg("accent", `🕐 Scheduled${tag}: ${jobName}`) + suffix(details.prompt, true);
				break;
			case "subagent_done":
				line = theme.fg("accent", `✓ Scheduled${tag} finished: ${jobName}`) + suffix(details.output, false);
				break;
			case "subagent_error":
				line = theme.fg("error", `✗ Scheduled${tag} failed: ${jobName}`) + suffix(details.error, false);
				break;
			default:
				line = theme.fg("accent", `🕐 Scheduled: ${jobName}`) + suffix(details?.prompt, true);
		}

		return new Text(line, options.outputPad, 0);
	});

	// Register the tool once with getter functions
	const tool = createCronTool(
		() => storage,
		() => scheduler,
		() => settings.defaultJobScope ?? "session",
		() => schedulingActive,
	);
	pi.registerTool(tool);

	// --- Session initialization ---

	const initializeSession = (ctx: ExtensionContext) => {
		// Idempotent: tear down any prior instance before creating a new one.
		// Without this, every `session_start` (fires on reload/resume/fork too, not
		// only on fresh startup) leaks a live croner timer into the event loop,
		// accumulating duplicate fires for every recurring job over time.
		cleanupSession(ctx);

		settings = loadSettings(ctx.cwd, (message) => ctx.ui.notify(message, "warning"));
		storage = new CronStorage(ctx.cwd, (message) => ctx.ui.notify(message, "error"));
		scheduler = new CronScheduler(storage, pi, ctx);
		widget = new CronWidget(storage, scheduler, pi, isWidgetVisible, ctx.sessionManager.getSessionId());

		scheduler.start();
		schedulingActive = true;

		// Show widget
		if (isWidgetVisible()) {
			widget.show(ctx);
		}
	};

	const cleanupSession = (ctx: ExtensionContext) => {
		// Stop scheduler
		if (scheduler) {
			scheduler.stop();
		}

		// Hide widget
		if (widget) {
			widget.hide(ctx);
			widget.destroy();
		}
	};

	// What a session sweeps on its own when it ends or is replaced: the one-shots that
	// already fired. A job a person switched off — to pause a recurring one, or to
	// postpone a one-shot — stays until they remove it or run the explicit cleanup.
	const autoCleanupSpentJobs = (ctx: ExtensionContext) => {
		// Only our own (or unbound) spent jobs — never another session's.
		if (!storage || !scheduler) return;
		const removed = scheduler.cleanupSpentOnceJobs(ctx.sessionManager.getSessionId());
		if (removed.length > 0) {
			ctx.ui.notify(`Auto-cleanup: removing ${removed.length} one-shot job(s) that already ran`, "info");
		}
	};

	// --- Lifecycle events ---

	pi.on("session_start", async (event, ctx) => {
		// This extension is among the extensions a job can load into its own subagent
		// (extensions: true). That copy must not schedule: it would double-fire every
		// shared job from a second scheduler that outlives the subagent. The spawning
		// side already keeps us out of the subagent's extension list; this flag is the
		// guarantee for the copies that slip through.
		if (isSubagentSession(event)) return;

		if (event.reason !== "startup") {
			autoCleanupSpentJobs(ctx);
		}
		schedulingActive = false;
		initializeSession(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!schedulingActive) return;
		schedulingActive = false;
		autoCleanupSpentJobs(ctx);
		cleanupSession(ctx);
	});

	// --- Register /schedule-prompt command ---

	command(pi, "schedule-prompt", {
		summary: "Manage scheduled prompts interactively",
		run: async (_args, ctx) => {
			if (!schedulingActive) {
				ctx.ui.notify("schedule-prompt is not available inside a scheduled subagent session.", "warning");
				return;
			}

			const mySessionId = ctx.sessionManager.getSessionId();

			const action = await ctx.ui.select("Scheduled Prompts", ["Jobs", "Settings"]);
			if (!action) return;

			switch (action) {
				case "Jobs": {
					// The Jobs view is a pi overlay (`ui.custom`), which exists only in the
					// terminal UI: RPC and JSON mode answer `custom()` with undefined and
					// print mode cannot show anything. There the command would silently do
					// nothing, so say why instead. The Settings submenu below only needs
					// `select()`, which RPC mode does support, and stays available.
					if (ctx.mode !== "tui") {
						ctx.ui.notify(
							"The Jobs view needs pi's terminal UI. Use the schedule_prompt tool, or run /schedule-prompt inside pi.",
							"warning",
						);
						return;
					}
					// Hide the Jobs overlay while the add flow's dialogs are open —
					// otherwise it sits on top of them and steals input.
					let jobsOverlay: OverlayHandle | undefined;
					const wrappedRunAdd = async () => {
						jobsOverlay?.setHidden(true);
						try {
							await runAddFlow(ctx, storage, scheduler, settings, mySessionId);
						} finally {
							jobsOverlay?.setHidden(false);
							jobsOverlay?.focus();
						}
					};
					await ctx.ui.custom<void>(
						(tui, theme, keybindings, done) =>
							new JobsView({
								storage,
								scheduler,
								sessionId: mySessionId,
								runAdd: wrappedRunAdd,
								notify: (message) => ctx.ui.notify(message, "error"),
								theme,
								keybindings,
								requestRender: () => tui.requestRender(),
								done: () => done(undefined),
							}),
						{
							overlay: true,
							// Dock at the bottom of the screen: the menu this opens from and the
							// add-flow dialogs that open over it are pi's own dialogs, which take
							// the editor's place at the bottom. An overlay without `anchor`
							// defaults to the center, so the Jobs view used to jump to the middle
							// of the screen the moment it opened. With full width the horizontal
							// anchor is irrelevant; `bottom-*` is what keeps the flow in one place.
							overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" },
							onHandle: (h) => {
								jobsOverlay = h;
							},
						},
					);
					break;
				}

				case "Settings": {
					// Loop so the menu redraws with current state after each change —
					// the menu is the truth display; only persist failures need a toast.
					while (true) {
						const widgetState = isWidgetVisible() ? "shown" : "hidden";
						const bound = (settings.defaultJobScope ?? "session") === "session";
						const choice = await ctx.ui.select("Settings", [
							`Widget visibility: ${widgetState}`,
							`Bind new jobs to session: ${bound ? "yes" : "no"}`,
							"Back",
						]);
						if (!choice || choice === "Back") return;
						if (choice.startsWith("Widget visibility:")) {
							const next = !isWidgetVisible();
							settings = { ...settings, widgetVisible: next };
							next ? widget.show(ctx) : widget.hide(ctx);
							const persisted = saveSettings(ctx.cwd, { widgetVisible: next });
							if (!persisted) {
								ctx.ui.notify(`Widget ${next ? "shown" : "hidden"} (session only; failed to persist)`, "warning");
							}
						} else if (choice.startsWith("Bind new jobs to session:")) {
							// Affects newly-created jobs only; existing jobs keep their binding.
							const next = bound ? "workdir" : "session";
							settings = { ...settings, defaultJobScope: next };
							const persisted = saveSettings(ctx.cwd, { defaultJobScope: next });
							if (!persisted) {
								ctx.ui.notify(
									`Bind new jobs to session: ${next === "session" ? "yes" : "no"} (session only; failed to persist)`,
									"warning",
								);
							}
						}
					}
				}
			}
		},
	});
}
