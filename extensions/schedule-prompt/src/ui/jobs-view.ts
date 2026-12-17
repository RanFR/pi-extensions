/**
 * JobsView — single TUI overlay that consolidates view + add + toggle + remove
 * + cleanup for scheduled prompts. Foreign-session jobs render read-only in a
 * separate group; actions (t/x/c) ignore them.
 *
 * Keys: the arrow keys and the cancel key are the host's `tui.select.*` bindings, read off
 * the keybindings pi hands over; the single letters of the actions are this view's own.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type KeybindingsManager, matchesKey } from "@earendil-works/pi-tui";
import { CronScheduler } from "../scheduler.ts";
import type { CronStorage } from "../storage.ts";
import type { CronJob } from "../types.ts";
import { jobStatusIcon, truncate } from "./status.ts";

type ConfirmState = { kind: "remove"; id: string; name: string } | { kind: "cleanup"; count: number };

const NAME_W = 18;
const SCHED_W = 16;
const PROMPT_W = 30;

/** What the Jobs view needs from the command that opens it. */
export interface JobsViewOptions {
	storage: CronStorage;
	scheduler: CronScheduler;
	/** Session the view belongs to; the jobs bound to another session are listed read-only. */
	sessionId: string | undefined;
	/** Opens the add flow. The view waits for it and reads the store again when it returns. */
	runAdd: () => Promise<void>;
	/** Reports what went wrong in the add flow. */
	notify: (message: string) => void;
	theme: Theme;
	/** The host's key configuration, for the arrow keys and the cancel key. */
	keybindings: KeybindingsManager;
	requestRender: () => void;
	done: () => void;
}

export class JobsView implements Component {
	private readonly storage: CronStorage;
	private readonly scheduler: CronScheduler;
	private readonly mySessionId: string | undefined;
	private readonly runAdd: () => Promise<void>;
	private readonly notify: (message: string) => void;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly requestRender: () => void;
	private readonly done: () => void;
	private mine: CronJob[] = [];
	private foreign: CronJob[] = [];
	private selectedIndex = 0;
	private confirm: ConfirmState | null = null;

	constructor(options: JobsViewOptions) {
		this.storage = options.storage;
		this.scheduler = options.scheduler;
		this.mySessionId = options.sessionId;
		this.runAdd = options.runAdd;
		this.notify = options.notify;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.requestRender = options.requestRender;
		this.done = options.done;
		this.refresh();
	}

	invalidate(): void {
		// No cached render output.
	}

	private refresh(): void {
		const all = this.storage.getAllJobs();
		this.mine = all.filter((j) => CronScheduler.isLoadedFor(j, this.mySessionId));
		this.foreign = all.filter((j) => !CronScheduler.isLoadedFor(j, this.mySessionId));
		const max = Math.max(0, this.mine.length + this.foreign.length - 1);
		if (this.selectedIndex > max) this.selectedIndex = max;
	}

	private selectedJob(): CronJob | undefined {
		return this.selectedIndex < this.mine.length ? this.mine[this.selectedIndex] : this.foreign[this.selectedIndex - this.mine.length];
	}

	private isSelectionForeign(): boolean {
		return this.selectedIndex >= this.mine.length;
	}

	handleInput(data: string): void {
		if (this.confirm) {
			this.handleConfirmInput(data);
			return;
		}
		this.handleNormalInput(data);
	}

	private handleConfirmInput(data: string): void {
		if (matchesKey(data, "y")) {
			if (this.confirm?.kind === "remove") {
				this.storage.removeJob(this.confirm.id);
				this.scheduler.removeJob(this.confirm.id);
			} else if (this.confirm?.kind === "cleanup") {
				this.scheduler.cleanupDisabledJobs(this.mySessionId);
			}
			this.confirm = null;
			this.refresh();
			return;
		}
		if (matchesKey(data, "n") || this.keybindings.matches(data, "tui.select.cancel")) {
			this.confirm = null;
		}
	}

	private handleNormalInput(data: string): void {
		if (matchesKey(data, "q") || this.keybindings.matches(data, "tui.select.cancel")) {
			this.done();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.up")) {
			if (this.selectedIndex > 0) this.selectedIndex--;
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			const max = this.mine.length + this.foreign.length - 1;
			if (this.selectedIndex < max) this.selectedIndex++;
			return;
		}
		if (matchesKey(data, "a")) {
			this.runAdd()
				.catch((err) => this.notify(`add flow failed: ${err instanceof Error ? err.message : String(err)}`))
				.finally(() => {
					this.refresh();
					this.requestRender();
				});
			return;
		}

		const sel = this.selectedJob();
		if (!sel) return;

		if (matchesKey(data, "t")) {
			if (this.isSelectionForeign()) return;
			const enabled = !sel.enabled;
			this.storage.updateJob(sel.id, { enabled });
			this.scheduler.updateJob(sel.id, { ...sel, enabled });
			this.refresh();
			return;
		}
		if (matchesKey(data, "s")) {
			// Toggle this job's binding: session-bound ↔ shared. Other pi sessions
			// already running in this cwd won't see the change until they restart;
			// their in-memory schedulers are stale until session_start.
			if (this.isSelectionForeign()) return;
			const session = sel.session ? undefined : this.mySessionId;
			this.storage.updateJob(sel.id, { session });
			this.scheduler.updateJob(sel.id, { ...sel, session });
			this.refresh();
			return;
		}
		if (matchesKey(data, "x")) {
			if (this.isSelectionForeign()) return;
			this.confirm = { kind: "remove", id: sel.id, name: sel.name };
			return;
		}
		if (matchesKey(data, "c")) {
			const count = this.mine.filter((j) => !j.enabled).length;
			if (count === 0) return;
			this.confirm = { kind: "cleanup", count };
		}
	}

	render(width: number): string[] {
		const lines: string[] = [];
		const total = this.mine.length + this.foreign.length;
		const rule = this.theme.fg("dim", "─".repeat(Math.max(1, width)));

		lines.push(rule);

		// Header (or active confirm prompt — overrides the hint line)
		if (this.confirm?.kind === "remove") {
			lines.push(this.theme.fg("warning", ` Remove "${this.confirm.name}"? (y/n)`));
		} else if (this.confirm?.kind === "cleanup") {
			lines.push(this.theme.fg("warning", ` Remove ${this.confirm.count} disabled job(s) in this session? (y/n)`));
		} else if (total === 0) {
			lines.push(` ${this.theme.fg("accent", this.theme.bold("Jobs"))}  —  a add   q quit`);
		} else {
			lines.push(
				` ${this.theme.fg("accent", this.theme.bold("Jobs"))}  —  ↑↓ select   a add   t toggle   s scope   x remove   c cleanup   q quit`,
			);
		}
		lines.push(rule);

		if (total === 0) {
			lines.push("");
			lines.push("  No scheduled prompts. Press `a` to add one or `q` to quit.");
			lines.push("");
			lines.push(rule);
			return lines;
		}

		for (let i = 0; i < this.mine.length; i++) {
			lines.push(this.formatRow(this.mine[i]!, i, false));
		}

		if (this.foreign.length > 0) {
			lines.push("");
			lines.push(this.theme.fg("dim", "  Other sessions (read-only):"));
			for (let i = 0; i < this.foreign.length; i++) {
				lines.push(this.formatRow(this.foreign[i]!, this.mine.length + i, true));
			}
		}

		const sel = this.selectedJob();
		if (sel) {
			lines.push(rule);
			const next = !this.isSelectionForeign() ? this.scheduler.computeNextRun(sel) : null;
			const meta = [
				`Type: ${sel.type}`,
				next ? `Next: ${next.toISOString()}` : null,
				sel.lastRun ? `Last: ${sel.lastRun}` : null,
				`Runs: ${sel.runCount}`,
			]
				.filter(Boolean)
				.join("   ");
			lines.push(this.theme.fg("dim", ` Selected: ${sel.name} (${sel.id})`));
			lines.push(this.theme.fg("dim", ` ${meta}`));
			lines.push(this.theme.fg("dim", ` Prompt: ${truncate(sel.prompt, 200)}`));
		}
		lines.push(rule);

		return lines;
	}

	private formatRow(job: CronJob, index: number, isForeign: boolean): string {
		const indicator = index === this.selectedIndex ? "▶" : " ";

		// Foreign rows are colorless (the surrounding `Other sessions` label and
		// dim-styled selected-details footer carry the visual cue). Embedding a
		// colored icon inside a dim-wrapped string produces nested ANSI which some
		// terminals render inconsistently — keeping foreign rows uncolored avoids
		// that class of issue.
		const icon = jobStatusIcon(job, isForeign ? undefined : this.theme);

		const name = truncate(job.name, NAME_W).padEnd(NAME_W);
		const sched = truncate(CronScheduler.describeSchedule(job.type, job.schedule), SCHED_W).padEnd(SCHED_W);
		const prompt = truncate(job.prompt, PROMPT_W).padEnd(PROMPT_W);
		// Foreign jobs are always session-bound, so only own rows can be shared.
		const tag = job.session ? "" : this.theme.fg("dim", " [shared]");

		return ` ${indicator} ${icon} ${name}  ${sched}  ${prompt}${tag}`;
	}
}
