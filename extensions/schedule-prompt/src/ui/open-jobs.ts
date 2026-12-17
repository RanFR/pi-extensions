/**
 * The Jobs view of /schedule-prompt: every job this session can see, with add,
 * toggle, remove and run-now — a pi overlay docked at the bottom of the screen.
 *
 * @module
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { OverlayHandle } from "@earendil-works/pi-tui";
import type { CronScheduler } from "../scheduler.ts";
import type { ScheduleSettings } from "../settings.ts";
import type { CronStorage } from "../storage.ts";
import { runAddFlow } from "./add-flow.ts";
import { JobsView } from "./jobs-view.ts";

/** What the view works on. */
export interface JobsHost {
	storage: CronStorage;
	scheduler: CronScheduler;
	/** The settings the add flow reads (where a new job is bound by default). */
	settings: ScheduleSettings;
}

/**
 * Opens the Jobs view and resolves when it is closed.
 *
 * The view is a pi overlay (`ui.custom`), which exists only in the terminal UI:
 * RPC and JSON mode answer `custom()` with undefined and print mode cannot show
 * anything. There the command would silently do nothing, so this says why instead.
 */
export async function openJobsView(ctx: ExtensionCommandContext, host: JobsHost): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("The Jobs view needs pi's terminal UI. Use the schedule_prompt tool, or run /schedule-prompt inside pi.", "warning");
		return;
	}
	const sessionId = ctx.sessionManager.getSessionId();

	// Hide the Jobs overlay while the add flow's dialogs are open — otherwise it
	// sits on top of them and steals input.
	let overlay: OverlayHandle | undefined;
	const runAdd = async () => {
		overlay?.setHidden(true);
		try {
			await runAddFlow(ctx, host.storage, host.scheduler, host.settings, sessionId);
		} finally {
			overlay?.setHidden(false);
			overlay?.focus();
		}
	};

	await ctx.ui.custom<void>(
		(tui, theme, keybindings, done) =>
			new JobsView({
				storage: host.storage,
				scheduler: host.scheduler,
				sessionId,
				runAdd,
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
			// the editor's place at the bottom. An overlay without `anchor` defaults
			// to the center, so the view used to jump to the middle of the screen
			// the moment it opened. With full width the horizontal anchor is
			// irrelevant; `bottom-*` is what keeps the flow in one place.
			overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" },
			onHandle: (handle) => {
				overlay = handle;
			},
		},
	);
}
