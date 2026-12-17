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

		if (choice.startsWith(WIDGET)) {
			const shown = settings.widgetVisible === false;
			access.write({ ...settings, widgetVisible: shown });
			if (shown) widget.show(ctx);
			else widget.hide(ctx);
			if (!saveSettings(ctx.cwd, { widgetVisible: shown })) {
				ctx.ui.notify(`Widget ${shown ? "shown" : "hidden"} (session only; failed to persist)`, "warning");
			}
		} else if (choice.startsWith(BIND)) {
			// Affects newly-created jobs only; existing jobs keep their binding.
			const scope = bound ? "workdir" : "session";
			access.write({ ...settings, defaultJobScope: scope });
			if (!saveSettings(ctx.cwd, { defaultJobScope: scope })) {
				ctx.ui.notify(`${BIND} ${scope === "session" ? "yes" : "no"} (session only; failed to persist)`, "warning");
			}
		}
	}
}
