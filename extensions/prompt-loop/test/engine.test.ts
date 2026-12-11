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
}

function createFakeLeg(): FakeLegController {
	let idle = true;
	let lastStopReason: string | undefined = "stop";
	let cancelNextNewSession = false;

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
		},
		setLastStopReason(r) {
			lastStopReason = r;
		},
		setCancelNextNewSession(c) {
			cancelNextNewSession = c;
		},
	};

	const leg: LoopSessionLeg = {
		isIdle: () => idle,
		hasPendingMessages: () => false,
		abort: () => {
			ctrl.abortCalls += 1;
		},
		getLastAssistantStopReason: () => lastStopReason,
		sendPrompt: (prompt) => {
			sentPrompts.push(prompt);
			idle = false;
		},
		ui: {
			notify: (message, type) => {
				notifications.push({ message, type });
			},
			setStatus: () => {},
			setWidget: () => {},
		},
		newSession: async (opts) => {
			ctrl.newSessionCalls += 1;
			if (cancelNextNewSession) {
				return { cancelled: true };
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

	it("starts immediately when idle and stops after maxCount executions", () => {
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

		// Still busy on first tick -> skipped
		vi.advanceTimersByTime(60_000);
		expect(fake.sentPrompts).toHaveLength(1);

		// Run #1 finishes
		fake.setIdle(true);
		engine.onSettled({ aborted: false });
		expect(engine.isActive()).toBe(true);
		expect(engine.getSnapshot().runsCompleted).toBe(1);

		// Next tick dispatches run #2
		vi.advanceTimersByTime(60_000);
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

	it("stops immediately on Esc abort, but continues on API error", () => {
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
		// Run #1 ends with API error -> continues
		fake.setIdle(true);
		fake.setLastStopReason("error");
		engine.onSettled({ aborted: false });
		expect(engine.isActive()).toBe(true);
		expect(engine.getSnapshot().runsErrored).toBe(1);

		// Next tick starts run #2
		vi.advanceTimersByTime(10_000);
		expect(fake.sentPrompts).toHaveLength(2);

		// Run #2 aborted via Esc -> stops immediately
		fake.setIdle(true);
		fake.setLastStopReason("aborted");
		engine.onSettled({ aborted: true });
		expect(engine.isActive()).toBe(false);
		expect(finished?.stopReason).toBe("aborted");
	});

	it("supports graceful stop and immediate stop --now", () => {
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
});
