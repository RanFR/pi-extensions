/**
 * `/diff` command: shows the working-tree diff (staged + unstaged + untracked).
 *
 * Opens a scrollable full-screen viewer in TUI mode; outside TUI mode it prints the
 * diff to stdout (print mode) or writes a patch file and reports its path.
 *
 * An untracked file that could not be diffed is reported by name. The diff itself stays
 * exact, so stdout and the patch file remain usable as patches.
 *
 * Adapts material from OpenAI Codex (https://github.com/openai/codex), Apache-2.0.
 * See LICENSE and NOTICE in the extension root.
 *
 * @module
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, type KeybindingsManager, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { command } from "@pi-extensions/command-kit";
import { getWorkingTreeDiff } from "../git.ts";

/** Cap viewer content so giant diffs cannot stall the TUI. */
const MAX_DIFF_CHARS = 2_000_000;

/**
 * Full-screen scrollable viewer for diff text.
 *
 * Keys: j/k or ↑/↓ line scroll · PgUp/PgDn/Space page · g/Home top ·
 * Shift+G/End bottom · q/Enter/Esc close.
 */
class DiffViewer {
	private scrollTop = 0;
	private cached: { width: number; lines: string[] } | undefined;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: () => void;
	private readonly requestRender: () => void;
	private readonly title: string;
	private readonly rows: string[];
	private readonly viewportRows: number;

	constructor(view: {
		theme: Theme;
		keybindings: KeybindingsManager;
		done: () => void;
		requestRender: () => void;
		title: string;
		rows: string[];
		viewportRows: number;
	}) {
		this.theme = view.theme;
		this.keybindings = view.keybindings;
		this.done = view.done;
		this.requestRender = view.requestRender;
		this.title = view.title;
		this.rows = view.rows;
		this.viewportRows = view.viewportRows;
	}

	/** Handles a key press, scrolling the viewport or closing the viewer. */
	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "return")) {
			this.done();
			return;
		}
		let delta = 0;
		if (this.keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) delta = -1;
		else if (this.keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) delta = 1;
		else if (matchesKey(data, Key.pageUp)) delta = -Math.max(1, this.viewportRows - 1);
		else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.space)) delta = Math.max(1, this.viewportRows - 1);
		else if (matchesKey(data, "home") || matchesKey(data, "g")) {
			this.scrollTop = 0;
			this.invalidate();
			this.requestRender();
			return;
		} else if (matchesKey(data, "end") || matchesKey(data, "shift+g")) {
			this.scrollTop = Math.max(0, this.rows.length - this.viewportRows);
			this.invalidate();
			this.requestRender();
			return;
		}
		if (delta === 0) return;
		this.scrollTop = Math.max(0, Math.min(this.scrollTop + delta, Math.max(0, this.rows.length - this.viewportRows)));
		this.invalidate();
		this.requestRender();
	}

	/** Colors a diff line by its prefix (+, -, @@, and file headers). */
	private styleLine(line: string): string {
		if (line.startsWith("+++") || line.startsWith("---")) return this.theme.fg("dim", line);
		if (line.startsWith("@@")) return this.theme.fg("accent", line);
		if (line.startsWith("+")) return this.theme.fg("success", line);
		if (line.startsWith("-")) return this.theme.fg("error", line);
		return line;
	}

	/**
	 * Renders the viewport: title, position label, visible rows, and footer.
	 * Cached by width; call {@link invalidate} after scrolling.
	 */
	render(width: number): string[] {
		if (this.cached && this.cached.width === width) return this.cached.lines;

		const total = this.rows.length;
		const header = this.theme.fg("accent", this.theme.bold(this.title));
		const position = this.theme.fg("dim", this.positionLabel(total));
		const visible = this.rows.slice(this.scrollTop, this.scrollTop + this.viewportRows);
		const body = visible.length > 0 ? visible.map((line) => truncateToWidth(this.styleLine(line), width)) : [this.theme.fg("dim", "(empty)")];
		const footer = this.theme.fg("dim", "↑/↓ scroll • PgUp/PgDn page • g/Home top • Shift+G/End bottom • q/Esc close");

		const lines = [header, position, ...body, footer];
		this.cached = { width, lines };
		return lines;
	}

	/** Formats the "lines X-Y of Z" position indicator. */
	private positionLabel(total: number): string {
		const end = Math.min(total, this.scrollTop + this.viewportRows);
		return `lines ${total === 0 ? 0 : this.scrollTop + 1}-${end} of ${total}`;
	}

	/** Drops the render cache so the next paint reflects the scroll position. */
	invalidate(): void {
		this.cached = undefined;
	}
}

/**
 * Opens the diff viewer as a custom TUI component sized to the terminal.
 *
 * @param diff - Full diff text (one viewer row per line).
 * @param ctx - Command context providing the custom UI host.
 */
async function showDiffViewer(diff: string, ctx: ExtensionCommandContext): Promise<void> {
	await ctx.ui.custom((tui, theme, keybindings, done) => {
		const rows = diff.split("\n");
		const viewportRows = Math.max(3, tui.terminal.rows - 5);
		return new DiffViewer({
			theme,
			keybindings,
			done: () => done(undefined),
			requestRender: () => tui.requestRender(),
			title: "D I F F",
			rows,
			viewportRows,
		});
	});
}

/** The patch file of the previous /diff in this process; removed when the next one is written. */
let previousPatch: string | undefined;

/**
 * Writes the diff to `diff.patch` inside a directory of its own under the OS temp
 * directory, removes the previous run's file, and returns the path.
 *
 * The diff holds whatever the working tree holds, untracked secrets included, so it must
 * not sit where other users can read it (the directory is created for this one file, and
 * the file is readable by its owner only where the OS has such a notion), and it must not
 * pile up: one patch file per pi process.
 *
 * @returns Absolute path of the written patch file.
 */
async function writePatchFile(diff: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-diff-"));
	const path = join(dir, "diff.patch");
	await writeFile(path, diff, { encoding: "utf8", mode: 0o600 });
	if (previousPatch !== undefined) await rm(dirname(previousPatch), { recursive: true, force: true }).catch(() => {});
	previousPatch = path;
	return path;
}

/**
 * Registers the `/diff` command.
 *
 * Behavior by mode: TUI opens the scrollable viewer, print streams the diff
 * to stdout, other non-TUI modes write a patch file and notify.
 *
 * @param pi - Extension API used to register the command and run git.
 */
export function registerDiffCommand(pi: ExtensionAPI): void {
	command(pi, "diff", {
		summary: "Show git diff incl. untracked files",
		run: async (_args, ctx) => {
			if (ctx.hasUI) ctx.ui.setStatus("diff", "Computing diff...");
			const result = await getWorkingTreeDiff(pi.exec, ctx.cwd);
			if (ctx.hasUI) ctx.ui.setStatus("diff", undefined);

			if (!result.ok) {
				if (ctx.hasUI) ctx.ui.notify(`/diff — ${result.error}`, "error");
				return;
			}
			// Before the empty check: a diff may be empty precisely because a file could not be shown.
			if (result.warnings.length > 0) {
				const message = `/diff — ${result.warnings.join("; ")}`;
				if (ctx.hasUI) ctx.ui.notify(message, "warning");
				else console.error(message);
			}

			const diff = result.diff;
			if (diff.trim().length === 0) {
				if (ctx.hasUI) ctx.ui.notify("No changes detected", "info");
				return;
			}

			if (ctx.mode === "tui") {
				// Only what the viewer has to render is capped: a giant diff stalls the TUI.
				// Stdout and the patch file are for scripts and must stay complete and exact.
				const viewable =
					diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... diff truncated at ${MAX_DIFF_CHARS} characters\n` : diff;
				await showDiffViewer(viewable, ctx);
				return;
			}
			if (ctx.mode === "print") {
				// No TUI to corrupt in print mode; emit the diff for scripts.
				process.stdout.write(`${diff}\n`);
				return;
			}
			const path = await writePatchFile(diff);
			if (ctx.hasUI) ctx.ui.notify(`Diff written to ${path}`, "info");
		},
	});
}
