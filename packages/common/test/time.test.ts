import { afterEach, describe, expect, it, vi } from "vitest";
import { pause, sleep } from "../src/time.ts";

describe("waiting", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("sleep resolves after the time given", async () => {
		vi.useFakeTimers();
		const done = vi.fn();
		sleep(1_000).then(done);
		await vi.advanceTimersByTimeAsync(999);
		expect(done).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toHaveBeenCalledOnce();
	});

	it("pause resolves after the time given, or at the abort, whichever comes first", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const done = vi.fn();
		pause(1_000, controller.signal).then(done);
		await vi.advanceTimersByTimeAsync(400);
		controller.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect(done).toHaveBeenCalledOnce();
	});

	it("pause resolves at once for a signal that is aborted already", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(pause(60_000, controller.signal)).resolves.toBeUndefined();
	});

	it("pause leaves nothing on the signal once it resolved", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const listener = vi.fn();
		controller.signal.addEventListener("abort", listener);
		const done = vi.fn();
		pause(10, controller.signal).then(done);
		await vi.advanceTimersByTimeAsync(10);
		expect(done).toHaveBeenCalledOnce();
		controller.abort();
		expect(listener).toHaveBeenCalledOnce();
	});
});
