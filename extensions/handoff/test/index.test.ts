import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import handoffExtension, { getHandoffMessages } from "../src/index.ts";

function userEntry(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	} as SessionEntry;
}

describe("getHandoffMessages", () => {
	it("returns all message entries when no compaction exists", () => {
		const branch: SessionEntry[] = [userEntry("m1", "hello"), userEntry("m2", "world")];
		const messages = getHandoffMessages(branch);
		expect(messages).toHaveLength(2);
		expect(messages[0].role).toBe("user");
	});

	it("starts from the latest compaction summary and kept entries", () => {
		const branch: SessionEntry[] = [
			userEntry("m1", "old message"),
			userEntry("m2", "kept message"),
			{
				type: "compaction",
				id: "c1",
				parentId: "m2",
				timestamp: "2026-01-01T00:01:00.000Z",
				summary: "summary text",
				firstKeptEntryId: "m2",
				tokensBefore: 1000,
			} as SessionEntry,
			userEntry("m3", "new message"),
		];

		const messages = getHandoffMessages(branch);
		expect(messages).toHaveLength(3);
		expect(messages[0]).toMatchObject({ role: "compactionSummary", summary: "summary text" });
		expect(messages[1]).toMatchObject({ role: "user", content: "kept message" });
		expect(messages[2]).toMatchObject({ role: "user", content: "new message" });
	});
});

describe("handoff command validation", () => {
	function setupCommand() {
		let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
		const api = {
			registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
				if (name === "handoff") handler = cmd.handler;
			},
		} as unknown as ExtensionAPI;

		handoffExtension(api);
		if (!handler) throw new Error("handoff command was not registered");
		return handler;
	}

	it("rejects non-tui mode", async () => {
		const handler = setupCommand();
		const notify = vi.fn();
		const ctx = { mode: "rpc", ui: { notify } } as unknown as ExtensionCommandContext;

		await handler("next task", ctx);
		expect(notify).toHaveBeenCalledWith("handoff requires interactive mode", "error");
	});

	it("requires a goal argument", async () => {
		const handler = setupCommand();
		const notify = vi.fn();
		const ctx = {
			mode: "tui",
			model: { id: "mock" },
			ui: { notify },
		} as unknown as ExtensionCommandContext;

		await handler("   ", ctx);
		expect(notify).toHaveBeenCalledWith("Usage: /handoff <goal for new thread>", "error");
	});

	it("notifies when there is no conversation to hand off", async () => {
		const handler = setupCommand();
		const notify = vi.fn();
		const ctx = {
			mode: "tui",
			model: { id: "mock" },
			ui: { notify },
			sessionManager: { getBranch: () => [] },
		} as unknown as ExtensionCommandContext;

		await handler("next task", ctx);
		expect(notify).toHaveBeenCalledWith("No conversation to hand off", "error");
	});
});
