import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScheduleSettings } from "../src/settings.ts";
import { type SettingsAccess, runSettingsMenu } from "../src/ui/settings-menu.ts";
import type { CronWidget } from "../src/ui/cron-widget.ts";

/** Answers the menu's questions in order, and records what was said to the user. */
function host(answers: (string | undefined)[], cwd: string) {
	let settings: ScheduleSettings = {};
	const access: SettingsAccess = { read: () => settings, write: (next) => (settings = next) };
	const widget = { show: vi.fn(), hide: vi.fn() };
	const notifications: string[] = [];
	const ctx = {
		cwd,
		ui: {
			select: vi.fn(async (_title: string, _choices: string[]) => answers.shift()),
			notify: vi.fn((message: string) => void notifications.push(message)),
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, access, widget: widget as unknown as CronWidget, notifications, settings: () => settings };
}

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function tempDir(): string {
	const root = mkdtempSync(join(tmpdir(), "schedule-prompt-menu-"));
	roots.push(root);
	return root;
}

describe("the Settings menu", () => {
	it("shows the settings as they are, changes them, and keeps them", async () => {
		const cwd = tempDir();
		const h = host(["Widget visibility: shown", "Bind new jobs to session: yes", "Back"], cwd);
		await runSettingsMenu(h.ctx, h.widget, h.access);

		expect(h.ctx.ui.select).toHaveBeenNthCalledWith(1, "Settings", ["Widget visibility: shown", "Bind new jobs to session: yes", "Back"]);
		expect(h.widget.hide).toHaveBeenCalledOnce();
		expect(h.widget.show).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(join(cwd, ".pi", "schedule-prompts-settings.json"), "utf8"))).toMatchObject({
			widgetVisible: false,
			defaultJobScope: "workdir",
		});
		// The next round of the menu shows what changed.
		expect(h.ctx.ui.select).toHaveBeenNthCalledWith(3, "Settings", ["Widget visibility: hidden", "Bind new jobs to session: no", "Back"]);
		expect(h.settings()).toEqual({ widgetVisible: false, defaultJobScope: "workdir" });
		expect(h.notifications).toEqual([]);
	});

	it("says when a change could not be kept, and makes it for the session all the same", async () => {
		// A file where the settings directory would go: nothing can be written under it.
		const root = tempDir();
		const cwd = join(root, "file");
		writeFileSync(cwd, "");
		const h = host(["Widget visibility: shown", "Back"], cwd);
		await runSettingsMenu(h.ctx, h.widget, h.access);

		expect(h.widget.hide).toHaveBeenCalledOnce();
		expect(h.settings().widgetVisible).toBe(false);
		expect(h.notifications).toEqual(["Widget hidden (session only; failed to persist)"]);
	});

	it("goes back without a change on Back, or when the menu is dismissed", async () => {
		for (const answer of ["Back", undefined]) {
			const h = host([answer], tempDir());
			await runSettingsMenu(h.ctx, h.widget, h.access);
			expect(h.widget.hide).not.toHaveBeenCalled();
			expect(h.settings()).toEqual({});
		}
	});
});
