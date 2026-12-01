/**
 * The helpers of scripts/lib: where the bundle's verification finds pi, and how it
 * recognizes an extension's entry file on every platform.
 */

import { describe, expect, it } from "vitest";
import { isExtensionEntry } from "../scripts/lib/pi-package.mjs";

describe("isExtensionEntry", () => {
	it("matches the entry file whichever separator the host built the path with", () => {
		// Regression: the comparison used forward slashes only, so on Windows, where pi's
		// resolvedPath comes out of path.resolve with backslashes, no extension of the
		// bundle was ever recognized and verification failed seven times over.
		expect(isExtensionEntry("/tmp/verify/agent/extensions/codex-tools/index.ts", "codex-tools", "./index.ts")).toBe(true);
		expect(
			isExtensionEntry(
				"C:\\Users\\runneradmin\\work\\verify\\agent\\extensions\\pi-schedule-prompt\\src\\index.ts",
				"pi-schedule-prompt",
				"./src/index.ts",
			),
		).toBe(true);
	});

	it("accepts a package.json entry with or without the leading ./", () => {
		expect(isExtensionEntry("/x/extensions/commit/index.ts", "commit", "index.ts")).toBe(true);
		expect(isExtensionEntry("/x/extensions/commit/index.ts", "commit", "./index.ts")).toBe(true);
	});

	it("is about the folder and the entry file, not about how a path ends", () => {
		expect(isExtensionEntry("/x/extensions/codex-tools/review.ts", "codex-tools", "./index.ts")).toBe(false);
		expect(isExtensionEntry("/x/extensions/other-codex-tools/index.ts", "codex-tools", "./index.ts")).toBe(false);
		expect(isExtensionEntry("/x/extensions/codex-tools/index.ts.bak", "codex-tools", "./index.ts")).toBe(false);
	});
});
