import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, effectiveSettings, forgetOverrides, isOverridden, override, readSettings } from "../src/settings.ts";

type PiSettings = Parameters<typeof readSettings>[0];

/** pi's settings with the given `compactionProgress` block. */
const withBlock = (block: unknown): PiSettings => ({ compactionProgress: block }) as PiSettings;

describe("readSettings", () => {
	it("gives the defaults when there is no block", () => {
		expect(readSettings({} as PiSettings)).toEqual(DEFAULT_SETTINGS);
		expect(readSettings(withBlock(undefined))).toEqual(DEFAULT_SETTINGS);
		expect(readSettings(withBlock(null))).toEqual(DEFAULT_SETTINGS);
	});

	it("reads the block", () => {
		expect(readSettings(withBlock({ mode: "detailed", summaryThinking: false, stopWarming: true }))).toEqual({
			mode: "detailed",
			summaryThinking: false,
			stopWarming: true,
		});
	});

	it("lets a field that is missing or malformed take its default, the others untouched", () => {
		expect(readSettings(withBlock({ mode: "DETAILED", summaryThinking: "no", stopWarming: true }))).toEqual({
			mode: "observe",
			summaryThinking: true,
			stopWarming: true,
		});
		expect(readSettings(withBlock("everything on"))).toEqual(DEFAULT_SETTINGS);
	});
});

describe("what /compact-progress changes", () => {
	afterEach(forgetOverrides);

	it("wins over settings.json, and says which setting it changed", () => {
		expect(effectiveSettings(withBlock({ mode: "observe" })).mode).toBe("observe");
		override({ mode: "detailed" });
		expect(effectiveSettings(withBlock({ mode: "observe" }))).toEqual({ ...DEFAULT_SETTINGS, mode: "detailed" });
		expect(isOverridden("mode")).toBe(true);
		expect(isOverridden("stopWarming")).toBe(false);
	});

	it("can turn a setting off, which is not the same as leaving it alone", () => {
		override({ summaryThinking: false });
		expect(effectiveSettings(withBlock({ summaryThinking: true })).summaryThinking).toBe(false);
		expect(isOverridden("summaryThinking")).toBe(true);
	});

	it("lasts until it is forgotten", () => {
		override({ stopWarming: true });
		forgetOverrides();
		expect(effectiveSettings(withBlock({}))).toEqual(DEFAULT_SETTINGS);
		expect(isOverridden("stopWarming")).toBe(false);
	});
});
