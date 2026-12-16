import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// extensions/<name>/test/ belong to one extension; test/ covers the repository itself
		// (build scripts, configuration, conventions that span every extension).
		include: ["extensions/*/test/**/*.test.ts", "packages/*/test/**/*.test.ts", "test/**/*.test.ts"],
		environment: "node",
		// The schedule-prompt integration test boots a real AgentSession against a local fake model.
		testTimeout: 60_000,
		hookTimeout: 120_000,
	},
});
