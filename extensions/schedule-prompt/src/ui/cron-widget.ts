/**
 * CronWidget — displays scheduled prompts below the editor
 *
 * Shows a table with status, name, schedule, next run, last run, and run count
 * Auto-refreshes every 30 seconds to update relative times
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { CronScheduler, formatISOShort, humanizeCron } from "../scheduler.ts";
import type { CronStorage } from "../storage.ts";
import type { CronJob } from "../types.ts";
import { jobStatusIcon, truncate } from "./status.ts";

const WIDGET_ID = "schedule-prompts";

/** Re-render interval that keeps the relative-time labels ("in 5m") current. */
const REFRESH_MS = 30_000;

/** Column widths of the job table. */
const NAME_W = 15;
const SCHEDULE_W = 15;
const PROMPT_W = 25;
const TIME_W = 10;
const MODEL_W = 12;

/** Format relative time (e.g., "in 5m", "2h ago") */
function formatRelativeTime(date: Date | string): string {
	const now = Date.now();
	const target = typeof date === "string" ? new Date(date).getTime() : date.getTime();
	const diff = target - now;
	const seconds = Math.floor(Math.abs(diff) / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);

	let timeStr: string;
	if (days > 0) {
		timeStr = `${days}d`;
	} else if (hours > 0) {
		timeStr = `${hours}h`;
	} else if (minutes > 0) {
		timeStr = `${minutes}m`;
	} else {
		timeStr = `${seconds}s`;
	}

	return diff > 0 ? `in ${timeStr}` : `${timeStr} ago`;
}

/** `text` cut to `width` and padded back to it. Padding is added before coloring
 *  so the ANSI escape codes don't count towards the column width. */
function pad(text: string, width: number): string {
	return truncate(text, width).padEnd(width);
}

/** Short form of a job's schedule for the schedule column. */
function scheduleLabel(job: CronJob): string {
	if (job.type === "cron") return humanizeCron(job.schedule);
	if (job.type === "once" && job.schedule.includes("T")) return formatISOShort(job.schedule);
	return job.schedule;
}

/**
 * Create and manage the cron widget
 */
export class CronWidget {
	private readonly storage: CronStorage;
	private readonly scheduler: CronScheduler;
	private readonly pi: ExtensionAPI;
	private readonly isVisible: () => boolean;
	/** Session this widget belongs to; jobs bound to another session are not its rows. */
	private readonly sessionId: string | undefined;
	private refreshInterval?: NodeJS.Timeout;
	private ctx?: ExtensionContext;
	/** Render trigger captured from the mount factory. Refreshes re-render the
	 *  mounted component instead of re-registering it — `ui.setWidget` disposes
	 *  and recreates the component and rebuilds the widget containers on every
	 *  call, while `requestRender` alone re-runs `render()` which reads live
	 *  storage state anyway. */
	private requestRender?: () => void;
	private mounted = false;
	private cachedJobs: CronJob[] = [];
	private unsubscribe: () => void;

	constructor(deps: { storage: CronStorage; scheduler: CronScheduler; pi: ExtensionAPI; isVisible: () => boolean; sessionId?: string }) {
		this.storage = deps.storage;
		this.scheduler = deps.scheduler;
		this.pi = deps.pi;
		this.isVisible = deps.isVisible;
		this.sessionId = deps.sessionId;
		// Re-render on add/remove/update/fire/error so the row count, status icons,
		// and counters stay current without waiting for the 30s tick.
		this.unsubscribe = this.pi.events.on("cron:change", () => this.refresh());
	}

	/** Jobs this session loads — same predicate as the scheduler. */
	private loadedJobs() {
		return this.storage.getAllJobs().filter((j) => CronScheduler.isLoadedFor(j, this.sessionId));
	}

	show(ctx: ExtensionContext): void {
		this.ctx = ctx;
		this.cachedJobs = this.loadedJobs();

		if (!this.isVisible() || this.cachedJobs.length === 0) {
			this.hide(ctx);
			return;
		}

		if (!this.mounted) {
			this.mounted = true;
			ctx.ui.setWidget(
				WIDGET_ID,
				(tui: TUI, theme: Theme) => {
					this.requestRender = () => tui.requestRender();
					return {
						render: (width: number) => this.renderWidget(width, theme),
						invalidate: () => {},
					};
				},
				{ placement: "belowEditor" },
			);
		}

		this.requestRender?.();

		// 30s tick re-renders so relative-time labels ("in 5m") update even when
		// nothing else changes. Same path as cron:change-driven refresh.
		if (!this.refreshInterval) {
			this.refreshInterval = setInterval(() => this.refresh(), REFRESH_MS);
		}
	}

	hide(ctx: ExtensionContext): void {
		if (this.mounted) {
			this.mounted = false;
			this.requestRender = undefined;
			ctx.ui.setWidget(WIDGET_ID, undefined);
		}
		if (this.refreshInterval) {
			clearInterval(this.refreshInterval);
			this.refreshInterval = undefined;
		}
	}

	/** Bring the widget in line with the latest storage state: unmounts when
	 *  hidden/empty, mounts when becoming visible/non-empty, otherwise just
	 *  requests a re-render of the mounted component. */
	private refresh(): void {
		if (!this.ctx) return;
		this.show(this.ctx);
	}

	private renderWidget(width: number, theme: Theme): readonly string[] {
		const jobs = this.cachedJobs;
		const borderColor = (s: string) => theme.fg("accent", s);

		const container = new Container();
		container.addChild(new DynamicBorder(borderColor));
		container.addChild(new Text(theme.fg("accent", theme.bold("Scheduled Prompts")) + theme.fg("dim", ` (${jobs.length} jobs)`), 1, 0));
		container.addChild(new Spacer(1));
		const innerWidth = Math.max(20, width - 2);
		container.addChild(new Text(jobs.map((job) => this.renderRow(job, theme, innerWidth)).join("\n"), 1, 0));
		container.addChild(new DynamicBorder(borderColor));

		return container.render(width);
	}

	private renderRow(job: CronJob, theme: Theme, maxWidth: number): string {
		const compact = maxWidth < 96;
		const nameW = compact ? Math.min(NAME_W, 14) : NAME_W;
		const schedW = compact ? Math.min(SCHEDULE_W, 14) : SCHEDULE_W;
		const promptW = compact ? Math.max(10, Math.min(PROMPT_W, maxWidth - nameW - schedW - TIME_W - 14)) : PROMPT_W;

		const name = pad(job.name, nameW);
		const nameText = job.enabled ? theme.fg("text", name) : theme.fg("muted", name);
		const scheduleText = theme.fg("dim", pad(scheduleLabel(job), schedW));
		const promptText = theme.fg("dim", pad(job.prompt, promptW));

		// Next run works for all job types, not just cron — see computeNextRun.
		const nextRun = this.scheduler.computeNextRun(job);
		const nextText = pad(nextRun ? formatRelativeTime(nextRun) : "-", TIME_W);
		const lastText = compact ? "" : ` ${job.lastRun ? pad(formatRelativeTime(job.lastRun), TIME_W) : theme.fg("dim", pad("never", TIME_W))}`;
		const countText = theme.fg("accent", (job.runCount ?? 0).toString().padEnd(3));

		// Model badge (only for jobs that run in a subagent).
		// Trailing "!" marks jobs that wake the parent agent on completion (notify=true).
		const modelBadge = job.model ? ` ${theme.fg("accent", `[${truncate(job.model, MODEL_W)}${job.notify ? "!" : ""}]`)}` : "";

		const row = ` ${jobStatusIcon(job, theme)} ${nameText} ${scheduleText} ${promptText} ${nextText}${lastText} ${countText}${modelBadge}`;
		return truncateToWidth(row, maxWidth);
	}

	/**
	 * Cleanup
	 */
	destroy(): void {
		this.unsubscribe();
		if (this.refreshInterval) {
			clearInterval(this.refreshInterval);
		}
	}
}
