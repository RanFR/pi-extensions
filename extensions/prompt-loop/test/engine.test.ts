import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoopEngine } from "../src/engine.ts";
import type { LoopConfig, LoopSessionLeg, LoopSnapshot } from "../src/types.ts";

interface FakeLegController {
	leg: LoopSessionLeg;
	sentPrompts: string[];
	notifications: Array<{ message: string; type?: string }>;
	newSessionCalls: number;
	abortCalls: number;
	setIdle(idle: boolean): void;
	setLastStopReason(reason: string | undefined): void;
	setCancelNextNewSession(cancel: boolean): void;
	/** Makes the next sendPrompt reject, as pi does when no model is selected. */
	refuseNextPrompt(message: string): void;
	/** Makes the next newSession() reject, as pi does when the replacement fails. */
	failNextNewSession(message: string): void;
	/** Holds the next newSession() until the returned function is called, and makes every use of the current leg throw meanwhile, as pi does once it invalidated that context. */
	deferNextNewSession(): () => void;
}

function createFakeLeg(): FakeLegController {
	let idle = true;
	let lastStopReason: string | undefined = "stop";
	let cancelNextNewSession = false;
	let refusal: string | undefined;
	let replacementFailure: string | undefined;
	let deferred: (() => void) | undefined;
	/** Set while a deferred replacement is in flight: the leg is pi's invalidated context. */
	let stale = false;
	/** Ends the run in progress, as pi's prompt promise does. */
	let finishRun: (() => void) | undefined;
	const live = (): void => {
		if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
	};

	const sentPrompts: string[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const ctrl: FakeLegController = {
		leg: undefined as unknown as LoopSessionLeg,
		sentPrompts,
		notifications,
		newSessionCalls: 0,
		abortCalls: 0,
		setIdle(v) {
			idle = v;
			if (v) {
				finishRun?.();
				finishRun = undefined;
			}
		},
		setLastStopReason(r) {
			lastStopReason = r;
		},
		setCancelNextNewSession(c) {
			cancelNextNewSession = c;
		},
		refuseNextPrompt(message) {
			refusal = message;
		},
		failNextNewSession(message) {
			replacementFailure = message;
		},
		deferNextNewSession() {
			let release: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			deferred = async () => {
				stale = true;
				await gate;
				stale = false;
			};
			return release;
		},
	};

	const leg: LoopSessionLeg = {
		isIdle: () => {
			live();
			return idle;
		},
		hasPendingMessages: () => {
			live();
			return false;
		},
		abort: () => {
			live();
			ctrl.abortCalls += 1;
		},
		getLastAssistantStopReason: () => {
			live();
			return lastStopReason;
		},
		sendPrompt: async (prompt) => {
			live();
			if (refusal !== undefined) {
				const message = refusal;
				refusal = undefined;
				throw new Error(message);
			}
			sentPrompts.push(prompt);
			idle = false;
			// The host's promise for a prompt ends when the run is over.
			return new Promise<void>((resolve) => {
				finishRun = resolve;
			});
		},
		ui: {
			notify: (message, type) => {
				live();
				notifications.push({ message, type });
			},
			setStatus: () => {
				live();
			},
			setWidget: () => {
				live();
			},
		},
		newSession: async (opts) => {
			live();
			ctrl.newSessionCalls += 1;
			if (cancelNextNewSession) {
				return { cancelled: true };
			}
			if (replacementFailure !== undefined) {
				const message = replacementFailure;
				replacementFailure = undefined;
				throw new Error(message);
			}
			if (deferred !== undefined) {
				const hold = deferred;
				deferred = undefined;
				await hold();
			}
			await opts.withSession(leg);
			return { cancelled: false };
		},
	};

	ctrl.leg = leg;
	return ctrl;
}

function baseConfig(overrides: Partial<LoopConfig> = {}): LoopConfig {
	return {
		intervalMs: 60_000,
		newSession: false,
		prompt: "check status",
		promptSource: "inline",
		...overrides,
	};
}

describe("LoopEngine", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("starts immediately when idle and stops after maxCount executions", async () => {
		const fake = createFakeLeg();
		let finished: LoopSnapshot | undefined;
		const engine = new LoopEngine({
			config: baseConfig({ intervalMs: 60_000, maxCount: 2 }),
			leg: fake.leg,
			onFinish: (snap) => {
				finished = snap;
			},
		});

		engine.start();
		expect(fake.sentPrompts).toEqual(["check status"]);
		expect(engine.getSnapshot().runsStarted).toBe(1);

		await vi.advanceTimersByTimeAsync(0);

		// Still busy on first tick -> skipped
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.sentPrompts).toHaveLength(1);

		// Run #1 finishes
		fake.setIdle(true);
		engine.onSettled({ aborted: false });
		expect(engine.isActive()).toBe(true);
		expect(engine.getSnapshot().runsCompleted).toBe(1);

		// Next tick dispatches run #2
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fake.sentPrompts).toHaveLength(2);

		// Run #2 finishes -> reaches maxCount
		fake.setIdle(true);
		engine.onSettled({ aborted: false });
		expect(engine.isActive()).toBe(false);
		expect(finished?.stopReason).toBe("max-count");
		expect(finished?.runsCompleted).toBe(2);
	});

	it("waits for current run to finish when maxDuration expires mid-run", () => {
		const fake = createFakeLeg();
		let finished: LoopSnapshot | undefined;
		const engine = new LoopEngine({
			config: baseConfig({ intervalMs: 60_000, maxDurationMs: 90_000 }),
			leg: fake.leg,
			onFinish: (snap) => {
				finished = snap;
			},
		});

		engine.start();
		expect(fake.sentPrompts).toHaveLength(1);

		// Duration expires while run #1 is still in flight
		vi.advanceTimersByTime(90_000);
		expect(engine.isActive()).toBe(true);
		expect(engine.getSnapshot().phase).toBe("stopping");
		expect(fake.abortCalls).toBe(0);

		// Run #1 completes -> loop finalizes gracefully
		fake.setIdle(true);
		engine.onSettled({ aborted: false });
		expect(engine.isActive()).toBe(false);
		expect(finished?.stopReason).toBe("max-duration");
	});

	it("stops immediately on Esc abort, but continues on API error", async () => {
		const fake = createFakeLeg();
		let finished: LoopSnapshot | undefined;
		const engine = new LoopEngine({
			config: baseConfig({ intervalMs: 10_000, maxCount: 5 }),
			leg: fake.leg,
			onFinish: (snap) => {
				finished = snap;
			},
		});

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		// Run #1 ends with API error -> continues
		fake.setIdle(true);
		fake.setLastStopReason("error");
		engine.onSettled({ aborted: false });
		expect(engine.isActive()).toBe(true);
		expect(engine.getSnapshot().runsErrored).toBe(1);

		// Next tick starts run #2
		await vi.advanceTimersByTimeAsync(10_000);
		expect(fake.sentPrompts).toHaveLength(2);

		// Run #2 aborted via Esc -> stops immediately
		fake.setIdle(true);
		fake.setLastStopReason("aborted");
		engine.onSettled({ aborted: true });
		expect(engine.isActive()).toBe(false);
		expect(finished?.stopReason).toBe("aborted");
	});

	it("supports graceful stop and immediate stop --now", async () => {
		const fake = createFakeLeg();
		let finished: LoopSnapshot | undefined;
		const engine = new LoopEngine({
			config: baseConfig({ intervalMs: 10_000 }),
			leg: fake.leg,
			onFinish: (snap) => {
				finished = snap;
			},
		});

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		engine.requestStop(false);
		expect(engine.isActive()).toBe(true);
		expect(engine.getSnapshot().phase).toBe("stopping");
		expect(fake.abortCalls).toBe(0);

		engine.requestStop(true);
		expect(engine.isActive()).toBe(false);
		expect(fake.abortCalls).toBe(1);
		expect(finished?.stopReason).toBe("manual-stop");
	});

	it("opens a new session on each run when newSession is true", async () => {
		const fake = createFakeLeg();
		const engine = new LoopEngine({
			config: baseConfig({ intervalMs: 10_000, maxCount: 2, newSession: true }),
			leg: fake.leg,
		});

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.newSessionCalls).toBe(1);
		expect(fake.sentPrompts).toHaveLength(1);

		fake.setIdle(true);
		engine.onSettled({ aborted: false });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(fake.newSessionCalls).toBe(2);
		expect(fake.sentPrompts).toHaveLength(2);
	});
	it("a refused prompt (no model selected) is reported as a run that never started, and the next interval tries again", async () => {
		const fake = createFakeLeg();
		const engine = new LoopEngine({ config: baseConfig({ intervalMs: 10_000, maxCount: 2 }), leg: fake.leg });
		fake.refuseNextPrompt("No model selected");

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		// Regression: pi refuses the prompt and never settles a run, so the loop used to sit in
		// `running` for good, also after a model was picked.
		expect(engine.getSnapshot().phase).toBe("waiting");
		expect(engine.getSnapshot()).toMatchObject({ runsStarted: 1, runsCompleted: 1, runsErrored: 1, inFlight: false });
		expect(fake.notifications.at(-1)?.message).toContain("run #1 was not started: No model selected");
		expect(fake.notifications.at(-1)?.message).toContain("/model");
		expect(fake.notifications.at(-1)?.type).toBe("error");

		await vi.advanceTimersByTimeAsync(10_000);
		expect(fake.sentPrompts).toHaveLength(1);
	});

	it("--new: while the replacement is in flight, nothing touches the context pi has invalidated", async () => {
		// Regression: the one-second UI refresh and the poll kept using the old command context
		// between pi tearing the old session down and handing over the new one. pi throws on a
		// stale context, and from a timer that takes the whole TUI down.
		const fake = createFakeLeg();
		const engine = new LoopEngine({ config: baseConfig({ intervalMs: 1000, maxCount: 3, newSession: true }), leg: fake.leg });

		const release = fake.deferNextNewSession();
		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.newSessionCalls).toBe(1);
		expect(engine.getSnapshot().phase).toBe("running");

		// A UI refresh, a poll and the user's stop request all land inside the window.
		await vi.advanceTimersByTimeAsync(1000);
		expect(engine.requestStop(true)).toBe(true);
		expect(engine.getSnapshot().phase).toBe("stopping");

		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(engine.isActive()).toBe(false);
		expect(engine.getSnapshot().stopReason).toBe("manual-stop");
		// Stopped before the new session could be used for a run.
		expect(fake.sentPrompts).toHaveLength(0);
		expect(fake.abortCalls).toBe(0);
	});

	it("--new: a replacement that fails after the old session is gone ends the loop instead of retrying on a dead context", async () => {
		const fake = createFakeLeg();
		let finished: LoopSnapshot | undefined;
		const engine = new LoopEngine({
			config: baseConfig({ intervalMs: 10_000, newSession: true }),
			leg: fake.leg,
			onFinish: (snap) => {
				finished = snap;
			},
		});
		fake.failNextNewSession("Failed to create session");

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(engine.isActive()).toBe(false);
		expect(finished?.stopReason).toBe("aborted");
		// Nothing is reported through the context that is gone, and nothing retries on it.
		expect(fake.notifications).toHaveLength(0);
		vi.advanceTimersByTime(10_000);
		expect(fake.newSessionCalls).toBe(1);
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.newSessionCalls).toBe(1);
	});
});
