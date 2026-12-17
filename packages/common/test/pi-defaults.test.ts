import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { conversationTurn, NO_TIMEOUT_MS, PI_DEFAULT_THINKING_LEVEL, type PiSettings, SPINNER_FRAMES, SPINNER_FRAME_MS } from "../src/pi-defaults.ts";

describe("conversationTurn", () => {
	it("reads the defaults from pi rather than from a copy of them", () => {
		const defaults = SettingsManager.inMemory();
		expect(conversationTurn({}).policy).toEqual(defaults.getRetrySettings());
		expect(conversationTurn({}).request).toEqual({
			timeoutMs: defaults.getHttpIdleTimeoutMs(),
			maxRetries: defaults.getProviderRetrySettings().maxRetries,
			maxRetryDelayMs: defaults.getProviderRetrySettings().maxRetryDelayMs,
		});
	});

	it("takes the retry budget and the timeouts the settings name", () => {
		const settings: PiSettings = {
			retry: { enabled: false, maxRetries: 1, baseDelayMs: 5, provider: { timeoutMs: 1234, maxRetries: 2, maxRetryDelayMs: 10 } },
			httpIdleTimeoutMs: 5_000,
		};
		expect(conversationTurn(settings)).toEqual({
			policy: { ...SettingsManager.inMemory(settings).getRetrySettings(), enabled: false, maxRetries: 1, baseDelayMs: 5 },
			request: { timeoutMs: 1234, maxRetries: 2, maxRetryDelayMs: 10 },
		});
	});

	it("passes no timeout at all when the idle timeout is off, as pi does", () => {
		expect(conversationTurn({ httpIdleTimeoutMs: 0 }).request.timeoutMs).toBe(NO_TIMEOUT_MS);
		expect(conversationTurn({ httpIdleTimeoutMs: "disabled" } as PiSettings).request.timeoutMs).toBe(NO_TIMEOUT_MS);
		expect(conversationTurn({ httpIdleTimeoutMs: 2_000 }).request.timeoutMs).toBe(2_000);
	});

	it("takes pi's default idle timeout for one pi cannot read", () => {
		const turn = conversationTurn({ httpIdleTimeoutMs: "soon" } as unknown as PiSettings);
		expect(turn.request.timeoutMs).toBe(SettingsManager.inMemory().getHttpIdleTimeoutMs());
	});
});

describe("what pi does not export", () => {
	// The one number: read from the installed pi itself, so that a pi release that changes it fails here.
	it("passes no timeout at all where the idle timeout is disabled, as pi's sdk does", () => {
		const sdk = readFileSync(join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "core", "sdk.js"), "utf8");
		expect(sdk).toContain(`httpIdleTimeoutMs === 0 ? ${NO_TIMEOUT_MS} : httpIdleTimeoutMs`);
	});

	// PI_DEFAULT_THINKING_LEVEL: session-clear's integration test starts a real session and fails when pi starts it on another level.
	it("starts a session on the thinking level pi starts it on", () => {
		expect(PI_DEFAULT_THINKING_LEVEL).toBe("medium");
	});

	// Nothing holds the frames to pi but the eye: pi-tui's loader.
	it("animates with distinct frames at a pace a person can see", () => {
		expect(new Set(SPINNER_FRAMES).size).toBeGreaterThan(1);
		expect(new Set(SPINNER_FRAMES).size).toBe(SPINNER_FRAMES.length);
		expect(SPINNER_FRAME_MS).toBeGreaterThan(0);
	});
});
