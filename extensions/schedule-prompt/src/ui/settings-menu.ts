/**
 * The Settings submenu of /schedule-prompt: the widget's visibility and where new
 * jobs are bound, shown as they are and changed in place.
 *
 * @module
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { saveSettings, type ScheduleSettings } from "../settings.ts";
import type { CronWidget } from "./cron-widget.ts";

/** Where the menu reads the settings, and where a change of its own goes: the extension keeps the one copy. */
export interface SettingsAccess {
	read(): ScheduleSettings;
	write(next: ScheduleSettings): void;
}

const WIDGET = "Widget visibility:";
const BIND = "Bind new jobs to session:";

/**
 * Shows the menu until the user goes back. It redraws after each change — the
 * menu is the truth display; only a change that could not be persisted is said
 * aloud, as a warning that the change lasts for the session only.
 */
export async function runSettingsMenu(ctx: ExtensionCommandContext, widget: CronWidget, access: SettingsAccess): Promise<void> {
	for (;;) {
		const settings = access.read();
		const bound = (settings.defaultJobScope ?? "session") === "session";
		const choice = await ctx.ui.select("Settings", [
			`${WIDGET} ${settings.widgetVisible !== false ? "shown" : "hidden"}`,
			`${BIND} ${bound ? "yes" : "no"}`,
			"Back",
		]);
		if (!choice || choice === "Back") return;

		if (choice.startsWith(WIDGET)) setWidget(ctx, widget, access, settings.widgetVisible === false);
		else if (choice.startsWith(BIND)) setBinding(ctx, access, bound ? "workdir" : "session");
	}
}

/** Shows or hides the widget, for the session and, when the file takes it, for good. */
function setWidget(ctx: ExtensionCommandContext, widget: CronWidget, access: SettingsAccess, shown: boolean): void {
	access.write({ ...access.read(), widgetVisible: shown });
	if (shown) widget.show(ctx);
	else widget.hide(ctx);
	if (!saveSettings(ctx.cwd, { widgetVisible: shown })) {
		ctx.ui.notify(`Widget ${shown ? "shown" : "hidden"} (session only; failed to persist)`, "warning");
	}
}

/** Binds new jobs to this session or to the directory, for the session and, when the file takes it, for good. Existing jobs keep their binding. */
function setBinding(ctx: ExtensionCommandContext, access: SettingsAccess, scope: "session" | "workdir"): void {
	access.write({ ...access.read(), defaultJobScope: scope });
	if (!saveSettings(ctx.cwd, { defaultJobScope: scope })) {
		ctx.ui.notify(`${BIND} ${scope === "session" ? "yes" : "no"} (session only; failed to persist)`, "warning");
	}
}
