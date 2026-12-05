/**
 * The footer status of /commit and its interrupt hook, on fake timers: what is
 * shown in which mode, that the animation and the countdown really move, that a
 * stopped status stays gone, and that the interrupt key is swallowed exactly
 * while a step listens for it.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, KeybindingsManager, setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenForInterrupt, startStatus } from "../src/progress.ts";

type Handler = (data: string) => unknown;

let originalKeybindings: KeybindingsManager;

// `app.interrupt` is pi's own binding (pi-tui ships only the tui.* set), so the
// hint and the matcher need it installed here as pi does at startup.
beforeEach(() => {
	originalKeybindings = getKeybindings();
	setKeybindings(new KeybindingsManager({ "app.interrupt": { defaultKeys: "escape", description: "Interrupt" } }));
	vi.useFakeTimers();
});

afterEach(() => {
	setKeybindings(originalKeybindings);
	vi.useRealTimers();
});

function makeCtx(mode: string, hasUI: boolean, onTerminalInput?: (handler: Handler) => () => void) {
	const statuses: Array<[string, string | undefined]> = [];
	const ctx = {
		mode,
		hasUI,
		ui: {
			// Styling is irrelevant here: every role returns the text it was given.
			theme: new Proxy(
				{},
				{
					get:
						() =>
						(...args: unknown[]) =>
							String(args.at(-1) ?? ""),
				},
			),
			setStatus: (key: string, text: string | undefined) => void statuses.push([key, text]),
			onTerminalInput,
		},
	} as unknown as ExtensionCommandContext;
	/** Every status text in order. */
	const lines = () => statuses.map(([, text]) => text);
	return { ctx, statuses, lines };
}

describe("startStatus", () => {
	it("without a UI shows nothing, and the clock still runs", () => {
		vi.setSystemTime(1_000_000);
		const { ctx, statuses } = makeCtx("print", false);
		const status = startStatus(ctx, "waiting for the model");
		expect(status.elapsed()).toBe("0s");
		vi.advanceTimersByTime(65_000);
		expect(status.elapsed()).toBe("1m05s");
		vi.advanceTimersByTime(3_596_000);
		expect(status.elapsed()).toBe("61m01s");
		expect(statuses).toEqual([]);
	});

	it("in the TUI animates the footer: the spinner turns and the elapsed time counts up", () => {
		const { ctx, lines } = makeCtx("tui", true);
		const status = startStatus(ctx, "waiting for the model");
		expect(lines()).toEqual(["⠋ commit: waiting for the model (0s)"]);
		vi.advanceTimersByTime(80); // one frame
		expect(lines().at(-1)).toBe("⠙ commit: waiting for the model (0s)");
		vi.advanceTimersByTime(1_000);
		expect(lines().at(-1)).toMatch(/ commit: waiting for the model \(1s\)$/);
		status.stop();
	});

	it("reports a new phase everywhere, and a detail only where the footer animates", () => {
		const animated = makeCtx("tui", true);
		const animatedStatus = startStatus(animated.ctx, "waiting for the model");
		animatedStatus.detail("214 chars");
		expect(animated.lines().at(-1)).toMatch(/ commit: waiting for the model, 214 chars \(\d+s\)$/);
		animatedStatus.phase("generating commit message");
		expect(animated.lines().at(-1)).toMatch(/ commit: generating commit message \(\d+s\)$/);
		animatedStatus.stop();

		// A detail changes with every stream event; without an animation there is no
		// repaint to piggyback on, so only phase changes are worth a message.
		const still = makeCtx("rpc", true);
		const stillStatus = startStatus(still.ctx, "waiting for the model");
		stillStatus.detail("214 chars");
		expect(still.lines()).toEqual(["commit: waiting for the model"]);
		stillStatus.phase("generating commit message");
		expect(still.lines()).toEqual(["commit: waiting for the model", "commit: generating commit message"]);
		stillStatus.stop();
	});

	it("shows a retry countdown that counts down, keeping only the first line of the reason", () => {
		const { ctx, lines } = makeCtx("tui", true);
		const status = startStatus(ctx, "waiting for the model");
		status.retry(1, 3, 5_000, "upstream reset the connection\nsecond line, dropped");
		expect(lines().at(-1)).toMatch(/ commit: retry 1\/3 in 5s: upstream reset the connection \(\d+s\)$/);
		vi.advanceTimersByTime(2_000);
		expect(lines().at(-1)).toMatch(/ commit: retry 1\/3 in 3s: upstream reset the connection \(2s\)$/);
		status.phase("waiting for the model");
		expect(lines().at(-1)).toMatch(/ commit: waiting for the model \(2s\)$/);
		status.stop();
	});

	it("cuts a long reason to the room the footer has", () => {
		const { ctx, lines } = makeCtx("rpc", true);
		const status = startStatus(ctx, "waiting for the model");
		status.retry(2, 3, 1_000, "x".repeat(100));
		expect(lines().at(-1)).toBe(`commit: retry 2/3 in 1s: ${"x".repeat(57)}...`);
		status.stop();
	});

	it("stop() removes the status and keeps it removed", () => {
		const { ctx, statuses, lines } = makeCtx("tui", true);
		const status = startStatus(ctx, "waiting for the model");
		status.stop();
		expect(statuses.at(-1)).toEqual(["commit", undefined]);
		const shown = lines().length;

		status.phase("a later phase");
		status.retry(1, 2, 1_000, "reason");
		vi.advanceTimersByTime(1_000);
		status.stop();
		expect(lines()).toHaveLength(shown);
	});

	it("names the interrupt key when the step can be cancelled", () => {
		const cancellable = makeCtx("tui", true);
		startStatus(cancellable.ctx, "waiting for the model", { cancellable: true });
		expect(cancellable.lines()[0]).toMatch(/ \(escape to cancel\)$/);

		const plain = makeCtx("tui", true);
		startStatus(plain.ctx, "waiting for the model");
		expect(plain.lines()[0]).not.toContain("cancel");
	});
});

describe("listenForInterrupt", () => {
	const ESCAPE = "\x1b";
	// The kitty-protocol release of Escape.
	const ESCAPE_RELEASE = "\x1b[27;1:3u";

	it("subscribes only in a terminal", () => {
		for (const mode of ["print", "rpc", "json"]) {
			const onTerminalInput = vi.fn(() => () => {});
			const { ctx } = makeCtx(mode, true, onTerminalInput);
			const onInterrupt = vi.fn();
			const stopListening = listenForInterrupt(ctx, onInterrupt);
			expect(onTerminalInput, mode).not.toHaveBeenCalled();
			expect(() => stopListening()).not.toThrow();
		}
	});

	it("swallows the interrupt key while the step runs, passes everything else through, and lets go afterwards", () => {
		let handler: Handler | undefined;
		const unsubscribe = vi.fn();
		const { ctx } = makeCtx("tui", true, (registered) => {
			handler = registered;
			return unsubscribe;
		});
		const onInterrupt = vi.fn();
		const stopListening = listenForInterrupt(ctx, onInterrupt);
		const deliver = (data: string) => (handler as Handler | undefined)?.(data);

		expect(deliver("x")).toBeUndefined(); // any other key
		expect(isKeyRelease(ESCAPE_RELEASE)).toBe(true); // the fixture is what it claims
		expect(deliver(ESCAPE_RELEASE)).toBeUndefined(); // the key being let go again
		expect(deliver(ESCAPE)).toEqual({ consume: true });
		expect(deliver(ESCAPE)).toEqual({ consume: true });
		expect(onInterrupt).toHaveBeenCalledTimes(2);

		stopListening();
		stopListening(); // harmless when repeated
		expect(unsubscribe).toHaveBeenCalled();
		// Past the step the interrupt key is pi's again.
		expect(deliver(ESCAPE)).toBeUndefined();
		expect(onInterrupt).toHaveBeenCalledTimes(2);
	});
});
