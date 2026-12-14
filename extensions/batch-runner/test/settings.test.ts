import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { retriesFromSettings } from "../src/settings.ts";
import { DEFAULT_RETRIES } from "../src/types.ts";

/** The real shape of `pi.getSettings().retry`, so the tests pin that it is accepted as is. */
type PiRetry = NonNullable<ReturnType<ExtensionAPI["getSettings"]>["retry"]>;

describe("retriesFromSettings", () => {
	it("unset retry section → built-in default", () => {
		expect(retriesFromSettings(undefined)).toBe(DEFAULT_RETRIES);
		expect(DEFAULT_RETRIES).toBe(3);
	});

	it("empty retry section → built-in default (pi's own default is the same 3)", () => {
		expect(retriesFromSettings({})).toBe(3);
	});

	it("follows retry.maxRetries", () => {
		expect(retriesFromSettings({ maxRetries: 5 })).toBe(5);
		expect(retriesFromSettings({ enabled: true, maxRetries: 5 })).toBe(5);
	});

	it("retry.maxRetries 0 is a valid setting and is followed", () => {
		expect(retriesFromSettings({ maxRetries: 0 })).toBe(0);
		expect(retriesFromSettings({ enabled: true, maxRetries: 0 })).toBe(0);
	});

	it("retry.enabled false → built-in default, even when maxRetries is set", () => {
		expect(retriesFromSettings({ enabled: false })).toBe(3);
		expect(retriesFromSettings({ enabled: false, maxRetries: 0 })).toBe(3);
		expect(retriesFromSettings({ enabled: false, maxRetries: 7 })).toBe(3);
	});

	it("only a strict false disables (mirrors pi's getRetryEnabled)", () => {
		expect(retriesFromSettings({ enabled: true, maxRetries: 2 })).toBe(2);
	});

	it("settings.json is not validated by pi: values that are not a non-negative safe integer fall back", () => {
		const invalid: unknown[] = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null];
		for (const maxRetries of invalid) {
			expect(retriesFromSettings({ maxRetries: maxRetries as number })).toBe(3);
		}
	});

	it("the full pi retry section is accepted; only enabled and maxRetries matter", () => {
		const retry: PiRetry = {
			enabled: true,
			maxRetries: 4,
			baseDelayMs: 2_000,
			maxAgentDelayMs: 60_000,
			provider: { maxRetries: 9 },
		};
		expect(retriesFromSettings(retry)).toBe(4);
	});
});
