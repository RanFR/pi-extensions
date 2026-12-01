import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["extensions/*/test/**/*.test.ts"],
		environment: "node",
		// The schedule-prompt integration test boots a real AgentSession against a local fake model.
		testTimeout: 60_000,
		hookTimeout: 120_000,
	},
});
