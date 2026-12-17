import { describe, expect, it } from "vitest";
import { DIFF_FLAGS, READ_TIMEOUT_MS, UNQUOTED_PATHS } from "../src/git.ts";

describe("git as the extensions call it", () => {
	it("reads with paths unquoted, without color, and without programs of git's own choosing", () => {
		expect([...UNQUOTED_PATHS, "status", ...DIFF_FLAGS]).toEqual([
			"-c",
			"core.quotePath=false",
			"status",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
		]);
	});

	it("bounds a read-only command well below a person's patience", () => {
		expect(READ_TIMEOUT_MS).toBeGreaterThan(1_000);
		expect(READ_TIMEOUT_MS).toBeLessThan(120_000);
	});
});
