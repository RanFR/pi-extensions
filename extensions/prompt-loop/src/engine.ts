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
/**
 * How long after the host let go of a prompt a run may take to show up. pi's promise for a
 * prompt resolves when the run is over, and settles first; a prompt it refused resolves at
 * once and no run ever follows. This gap tells the two apart.
 */
const START_GRACE_MS = 500;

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
	/** A `--new` replacement is in flight: the current leg is pi's old command context, which pi has already invalidated. */
	private replacing = false;
	/** Whether the leg may still be used: false after a replacement failed after pi had torn the old session down. */
	private legUsable = true;
	private nextCheckAt: number | undefined;
	private stopReason: LoopStopReason | undefined;
	private pendingStopReason: LoopStopReason | undefined;

	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private durationTimer: ReturnType<typeof setTimeout> | undefined;
	private uiTimer: ReturnType<typeof setInterval> | undefined;
	private startTimer: ReturnType<typeof setTimeout> | undefined;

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

		// Mid-replacement there is no context left to talk to; withSession finishes the stop on the new one.
		if (this.replacing) {
			this.phase = "stopping";
			this.pendingStopReason = "manual-stop";
			return true;
		}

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
		// Mid-replacement: the run about to start settles, and onSettled ends the loop on this.
		if (this.replacing) return;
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
		if (this.phase === "stopped" || this.replacing) return;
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

	/**
	 * Starts one run: in the current session, or in a fresh one when `--new` is set.
	 *
	 * A `--new` replacement is the delicate part. pi invalidates the command context this
	 * engine is holding as soon as it tears the old session down, and only hands over the new
	 * session's context later, in `withSession`. In between nothing may touch the leg — the
	 * UI refresh and poll timers included, since pi throws on a stale context and an
	 * exception from a timer takes the whole TUI down. `replacing` keeps them off.
	 */
	private async dispatchRun(): Promise<void> {
		if (this.phase === "stopped" || this.phase === "stopping" || this.dispatching) return;

		this.dispatching = true;
		this.inFlight = true;
		this.runsStarted += 1;
		this.phase = "running";
		this.refreshUI();

		// Set once a replacement handed over the new session's context.
		let replaced = false;
		try {
			if (this.config.newSession) {
				this.replacing = true;
				let result: { cancelled?: boolean } | undefined;
				try {
					result = await this.leg.newSession({
						withSession: (fresh) => {
							replaced = true;
							this.leg = fresh;
							this.replacing = false;
							if (this.phase === "stopped") return;
							if (this.phase === "stopping") {
								// Stopped while the replacement was in flight.
								const reason = this.pendingStopReason ?? "manual-stop";
								this.finalize(reason, this.buildSummaryMessage(reason));
								return;
							}
							return this.awaitRun(this.leg.sendPrompt(this.config.prompt));
						},
					});
				} finally {
					this.replacing = false;
				}
				if (result?.cancelled) {
					this.inFlight = false;
					this.finalize("aborted", "Prompt loop stopped: new session was cancelled.");
					return;
				}
			} else {
				await this.awaitRun(this.leg.sendPrompt(this.config.prompt));
			}
		} catch (err) {
			if (!this.inFlight) {
				// The run happened and already settled (onSettled counted it); this is only its
				// error report arriving late through the same promise.
				return;
			}
			this.inFlight = false;
			this.runsCompleted += 1;
			this.runsErrored += 1;

			if (this.config.newSession && !replaced) {
				// pi tears the old session down before it builds the new one, and it reports a
				// failed replacement itself. What is left of this loop has no context to use.
				this.legUsable = false;
				this.finalize("aborted", undefined);
				return;
			}

			// The host refused the prompt outright (no model selected, ...): no run exists, so
			// nothing will settle it. Say so, and let the next interval try again.
			const message = err instanceof Error ? err.message : String(err);
			this.leg.ui.notify(
				`Prompt loop run #${this.runsStarted} was not started: ${message}. Check the model (/model) and the provider login (/login); the loop tries again on the next interval.`,
				"error",
			);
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

	/**
	 * Waits for a dispatched run. The leg's promise ends when the run is over, which onSettled
	 * has counted by then, or rejects when the host refused the prompt. A host that only
	 * reports a refusal elsewhere (pi.sendUserMessage) resolves at once instead, with nothing
	 * to settle: that is caught here, after a grace period, and reported as a refusal.
	 */
	private async awaitRun(dispatch: Promise<void>): Promise<void> {
		await dispatch;
		while (this.inFlight && this.phase !== "stopped") {
			await new Promise<void>((resolve) => {
				this.startTimer = this.timers.setTimeout(() => {
					this.startTimer = undefined;
					resolve();
				}, START_GRACE_MS);
			});
			if (!this.inFlight) return;
			// Still queued behind a turn of the user's (see `followUp`): it will start after that one.
			if (this.leg.hasPendingMessages()) continue;
			throw new Error("the session took the prompt but started no run (no model or API key selected?)");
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
		if (this.startTimer !== undefined) {
			this.timers.clearTimeout(this.startTimer);
			this.startTimer = undefined;
		}
		if (this.uiTimer !== undefined) {
			this.timers.clearInterval(this.uiTimer);
			this.uiTimer = undefined;
		}
	}

	private refreshUI(): void {
		// Mid-replacement the leg is a context pi has invalidated: touching it throws, and from
		// a timer that takes the whole TUI down.
		if (this.phase === "stopped" || this.replacing) return;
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

		if (reason !== "shutdown" && this.legUsable) {
			this.leg.ui.setStatus(STATUS_KEY, undefined);
			this.leg.ui.setWidget(WIDGET_KEY, undefined);
			if (notifyMessage) {
				this.leg.ui.notify(notifyMessage, reason === "aborted" ? "warning" : "info");
			}
		}

		this.onFinish?.(this.getSnapshot());
	}
}
