/**
 * Polling and lifecycle engine for prompt-loop.
 *
 * Schedules fixed-interval idle checks, dispatches prompt runs (in the current
 * session or a fresh session when `--new` is set), enforces max-count and
 * max-duration limits, and handles Esc aborts, API errors, and manual stops.
 */

import type { LoopConfig, LoopPhase, LoopSessionLeg, LoopSnapshot, LoopStopReason, LoopTimers, SettledInfo } from "./types.ts";
import { formatStatusText, formatWidgetLines, STATUS_KEY, WIDGET_KEY } from "./widget.ts";

const UI_REFRESH_MS = 1_000;

const SYSTEM_TIMERS: LoopTimers = {
	now: () => Date.now(),
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (id) => clearInterval(id),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (id) => clearTimeout(id),
};

export interface LoopEngineOptions {
	config: LoopConfig;
	leg: LoopSessionLeg;
	timers?: LoopTimers;
	onFinish?: (snapshot: LoopSnapshot) => void;
}

export class LoopEngine {
	private readonly config: LoopConfig;
	private leg: LoopSessionLeg;
	private readonly timers: LoopTimers;
	private readonly onFinish?: (snapshot: LoopSnapshot) => void;

	private phase: LoopPhase = "waiting";
	private startedAt = 0;
	private endedAt: number | undefined;
	private runsStarted = 0;
	private runsCompleted = 0;
	private runsErrored = 0;
	private inFlight = false;
	private dispatching = false;
	private nextCheckAt: number | undefined;
	private stopReason: LoopStopReason | undefined;
	private pendingStopReason: LoopStopReason | undefined;

	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private durationTimer: ReturnType<typeof setTimeout> | undefined;
	private uiTimer: ReturnType<typeof setInterval> | undefined;

	constructor(opts: LoopEngineOptions) {
		this.config = opts.config;
		this.leg = opts.leg;
		this.timers = opts.timers ?? SYSTEM_TIMERS;
		this.onFinish = opts.onFinish;
	}

	getSnapshot(): LoopSnapshot {
		return {
			config: this.config,
			phase: this.phase,
			startedAt: this.startedAt,
			...(this.endedAt !== undefined ? { endedAt: this.endedAt } : {}),
			runsStarted: this.runsStarted,
			runsCompleted: this.runsCompleted,
			runsErrored: this.runsErrored,
			inFlight: this.inFlight,
			...(this.nextCheckAt !== undefined ? { nextCheckAt: this.nextCheckAt } : {}),
			...(this.stopReason !== undefined ? { stopReason: this.stopReason } : {}),
		};
	}

	isActive(): boolean {
		return this.phase !== "stopped";
	}

	start(): void {
		this.startedAt = this.timers.now();
		this.phase = "waiting";
		this.nextCheckAt = this.startedAt + this.config.intervalMs;

		this.pollTimer = this.timers.setInterval(() => {
			this.onTick();
		}, this.config.intervalMs);

		if (this.config.maxDurationMs !== undefined) {
			this.durationTimer = this.timers.setTimeout(() => {
				this.onDurationExpired();
			}, this.config.maxDurationMs);
		}

		this.uiTimer = this.timers.setInterval(() => {
			this.refreshUI();
		}, UI_REFRESH_MS);

		// Start run #1 immediately if the session is currently idle.
		if (this.leg.isIdle() && !this.leg.hasPendingMessages()) {
			void this.dispatchRun();
		} else {
			this.leg.ui.notify("Prompt loop started; current session is busy, will run on next idle check.", "info");
			this.refreshUI();
		}
	}

	onSettled(info: SettledInfo): void {
		if (this.phase === "stopped" || !this.inFlight) return;

		this.inFlight = false;
		this.runsCompleted += 1;

		const stopReason = info.stopReason ?? this.leg.getLastAssistantStopReason();
		if (info.aborted || stopReason === "aborted") {
			this.finalize("aborted", "Prompt loop stopped: current run was aborted (Esc).");
			return;
		}

		if (stopReason === "error") {
			this.runsErrored += 1;
			this.leg.ui.notify(`Prompt loop run #${this.runsStarted} ended with an error; will continue on the next interval.`, "warning");
		}

		if (this.phase === "stopping") {
			const reason = this.pendingStopReason ?? "manual-stop";
			this.finalize(reason, this.buildSummaryMessage(reason));
			return;
		}

		if (this.config.maxCount !== undefined && this.runsCompleted >= this.config.maxCount) {
			this.finalize("max-count", this.buildSummaryMessage("max-count"));
			return;
		}

		if (this.isDurationExpired()) {
			this.finalize("max-duration", this.buildSummaryMessage("max-duration"));
			return;
		}

		this.phase = "waiting";
		this.refreshUI();
	}

	requestStop(immediate: boolean): boolean {
		if (this.phase === "stopped") return false;

		if (immediate) {
			const wasInFlight = this.inFlight;
			this.finalize("manual-stop", this.buildSummaryMessage("manual-stop"));
			if (wasInFlight) {
				this.leg.abort();
			}
			return true;
		}

		if (!this.inFlight) {
			this.finalize("manual-stop", this.buildSummaryMessage("manual-stop"));
			return true;
		}

		this.phase = "stopping";
		this.pendingStopReason = "manual-stop";
		this.clearPollAndDurationTimers();
		this.leg.ui.notify("Prompt loop will stop after the current run finishes.", "info");
		this.refreshUI();
		return true;
	}

	shutdown(): void {
		if (this.phase === "stopped") return;
		this.finalize("shutdown", undefined);
	}

	private isDurationExpired(): boolean {
		if (this.config.maxDurationMs === undefined) return false;
		return this.timers.now() - this.startedAt >= this.config.maxDurationMs;
	}

	private onDurationExpired(): void {
		if (this.phase === "stopped") return;
		this.clearPollAndDurationTimers();

		if (this.inFlight) {
			this.phase = "stopping";
			this.pendingStopReason = "max-duration";
			this.leg.ui.notify("Prompt loop reached max duration; waiting for the current run to finish.", "info");
			this.refreshUI();
		} else {
			this.finalize("max-duration", this.buildSummaryMessage("max-duration"));
		}
	}

	private onTick(): void {
		if (this.phase === "stopped") return;
		this.nextCheckAt = this.timers.now() + this.config.intervalMs;

		if (this.isDurationExpired()) {
			this.onDurationExpired();
			return;
		}

		if (this.config.maxCount !== undefined && this.runsStarted >= this.config.maxCount) {
			if (!this.inFlight) {
				this.finalize("max-count", this.buildSummaryMessage("max-count"));
			}
			return;
		}

		if (this.phase === "stopping") {
			if (!this.inFlight) {
				const reason = this.pendingStopReason ?? "manual-stop";
				this.finalize(reason, this.buildSummaryMessage(reason));
			}
			return;
		}

		if (this.inFlight || this.dispatching || !this.leg.isIdle() || this.leg.hasPendingMessages()) {
			this.refreshUI();
			return;
		}

		void this.dispatchRun();
	}

	private async dispatchRun(): Promise<void> {
		if (this.phase === "stopped" || this.phase === "stopping" || this.dispatching) return;

		this.dispatching = true;
		this.inFlight = true;
		this.runsStarted += 1;
		this.phase = "running";
		this.refreshUI();

		try {
			if (this.config.newSession) {
				const result = await this.leg.newSession({
					withSession: (fresh) => {
						this.leg = fresh;
						if (this.phase === "stopped") return;
						this.leg.sendPrompt(this.config.prompt);
					},
				});
				if (result?.cancelled) {
					this.inFlight = false;
					this.finalize("aborted", "Prompt loop stopped: new session was cancelled.");
					return;
				}
			} else {
				this.leg.sendPrompt(this.config.prompt);
			}
		} catch (err) {
			this.inFlight = false;
			this.runsCompleted += 1;
			this.runsErrored += 1;
			const message = err instanceof Error ? err.message : String(err);
			this.leg.ui.notify(`Prompt loop failed to dispatch run #${this.runsStarted}: ${message}`, "error");
			if (this.config.maxCount !== undefined && this.runsCompleted >= this.config.maxCount) {
				this.finalize("max-count", this.buildSummaryMessage("max-count"));
			} else if (this.isDurationExpired()) {
				this.finalize("max-duration", this.buildSummaryMessage("max-duration"));
			} else if (this.isActive()) {
				this.phase = "waiting";
			}
		} finally {
			this.dispatching = false;
			if (this.isActive()) {
				this.refreshUI();
			}
		}
	}

	private clearPollAndDurationTimers(): void {
		if (this.pollTimer !== undefined) {
			this.timers.clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (this.durationTimer !== undefined) {
			this.timers.clearTimeout(this.durationTimer);
			this.durationTimer = undefined;
		}
	}

	private clearAllTimers(): void {
		this.clearPollAndDurationTimers();
		if (this.uiTimer !== undefined) {
			this.timers.clearInterval(this.uiTimer);
			this.uiTimer = undefined;
		}
	}

	private refreshUI(): void {
		if (this.phase === "stopped") return;
		const snap = this.getSnapshot();
		const now = this.timers.now();
		this.leg.ui.setStatus(STATUS_KEY, formatStatusText(snap, now));
		this.leg.ui.setWidget(WIDGET_KEY, formatWidgetLines(snap, now));
	}

	private buildSummaryMessage(reason: LoopStopReason): string {
		const errPart = this.runsErrored > 0 ? `, errors: ${this.runsErrored}` : "";
		return `Prompt loop finished (${reason}): ${this.runsCompleted} completed${errPart}.`;
	}

	private finalize(reason: LoopStopReason, notifyMessage: string | undefined): void {
		if (this.phase === "stopped") return;
		this.clearAllTimers();
		this.phase = "stopped";
		this.inFlight = false;
		this.stopReason = reason;
		this.endedAt = this.timers.now();

		if (reason !== "shutdown") {
			this.leg.ui.setStatus(STATUS_KEY, undefined);
			this.leg.ui.setWidget(WIDGET_KEY, undefined);
			if (notifyMessage) {
				this.leg.ui.notify(notifyMessage, reason === "aborted" ? "warning" : "info");
			}
		}

		this.onFinish?.(this.getSnapshot());
	}
}
