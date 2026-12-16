import { type ExtensionAPI, type ExtensionCommandContext, initTheme, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import handoffExtension, { capConversation, getHandoffMessages } from "../src/index.ts";

// BorderedLoader renders key hints through pi's global theme.
initTheme();

function userEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	} as SessionEntry;
}

/** A session whose entries form one chain and whose leaf is the last of them. */
function session(entries: SessionEntry[]) {
	return { getEntries: () => entries, getLeafId: () => entries.at(-1)?.id ?? null };
}

describe("getHandoffMessages", () => {
	it("returns every message of the branch when there is no compaction", () => {
		const messages = getHandoffMessages(session([userEntry("m1", null, "hello"), userEntry("m2", "m1", "world")]));
		expect(messages).toHaveLength(2);
		expect(messages[0].role).toBe("user");
	});

	it("starts from the latest compaction summary and the entries it kept", () => {
		const messages = getHandoffMessages(
			session([
				userEntry("m1", null, "old message"),
				userEntry("m2", "m1", "kept message"),
				{
					type: "compaction",
					id: "c1",
					parentId: "m2",
					timestamp: "2026-01-01T00:01:00.000Z",
					summary: "summary text",
					firstKeptEntryId: "m2",
					tokensBefore: 1000,
				} as SessionEntry,
				userEntry("m3", "c1", "new message"),
			]),
		);
		expect(messages).toHaveLength(3);
		expect(messages[0]).toMatchObject({ role: "compactionSummary", summary: "summary text" });
		expect(messages[1]).toMatchObject({ role: "user", content: "kept message" });
		expect(messages[2]).toMatchObject({ role: "user", content: "new message" });
	});

	it("follows pi's context projection: a message removed from the context is not handed off", () => {
		// Regression: the transcript was rebuilt here with a simplified rule (compaction plus
		// messages), so a message the user had removed from the model's context with a context
		// edit still went into the handoff prompt.
		const messages = getHandoffMessages(
			session([
				userEntry("m1", null, "removed from the context"),
				userEntry("m2", "m1", "still in the context"),
				{
					type: "context_edit",
					id: "e1",
					parentId: "m2",
					timestamp: "2026-01-01T00:02:00.000Z",
					targetId: "m1",
					replacement: null,
				} as SessionEntry,
			]),
		);
		expect(messages.map((m) => (m as { content?: unknown }).content)).toEqual(["still in the context"]);
	});
});

/** A host that runs the generation the way the TUI does: ui.custom settles when the component calls done(). */
function setupGeneration(options: { complete: () => Promise<unknown>; contextWindow?: number }) {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const api = {
		registerCommand: (name: string, cmd: { handler: typeof handler }) => {
			if (name === "handoff") handler = cmd.handler;
		},
	} as unknown as ExtensionAPI;
	handoffExtension(api);
	const notify = vi.fn();
	const editor = vi.fn(async () => "GENERATED PROMPT");
	const newSession = vi.fn(async () => ({ cancelled: false }));
	const prompts: string[] = [];
	const ctx = {
		mode: "tui",
		// What pi sets outside print and JSON mode; without it a command reports on stderr.
		hasUI: true,
		model: { id: "mock", provider: "mock", contextWindow: options.contextWindow },
		sessionManager: {
			...session([userEntry("m1", null, `${"The ".repeat(50_000)}first message`), userEntry("m2", "m1", "the latest decision")]),
			getSessionFile: () => undefined,
		},
		modelRegistry: {
			complete: async (_model: unknown, context: { messages: Array<{ content: Array<{ type: string; text: string }> }> }) => {
				for (const message of context.messages) prompts.push(message.content.map((part) => part.text).join(""));
				return options.complete();
			},
		},
		ui: {
			notify,
			editor,
			custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => { dispose?: () => void }) =>
				new Promise((resolve) => {
					// The loader animates through requestRender and reads the terminal size.
					const tui = new Proxy({ terminal: { rows: 24, columns: 80 } }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : () => {}) });
					const component = factory(tui, { fg: (_c: string, text: string) => text }, null, (value) => {
						component.dispose?.();
						resolve(value);
					});
				}),
		},
		newSession,
	} as unknown as ExtensionCommandContext;
	if (!handler) throw new Error("handoff command was not registered");
	return { handler, ctx, notify, editor, newSession, prompts };
}

describe("handoff generation", () => {
	it("reports a failed model call as an error instead of opening the editor with an empty prompt", async () => {
		// Regression: pi-ai answers a refused request with stopReason "error" rather than by
		// rejecting, and only "aborted" was looked at. The empty text was taken for a result:
		// an empty "Edit handoff prompt" opened, and pressing Enter created a new session.
		const host = setupGeneration({
			complete: async () => ({ stopReason: "error", errorMessage: "prompt is too long: 291234 tokens", content: [] }),
		});
		await host.handler("next task", host.ctx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("prompt is too long"), "error");
		expect(host.editor).not.toHaveBeenCalled();
		expect(host.newSession).not.toHaveBeenCalled();
	});

	it("reports a model call that threw as an error, not as a cancellation", async () => {
		const host = setupGeneration({
			complete: async () => {
				throw new Error("socket hang up");
			},
		});
		await host.handler("next task", host.ctx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("socket hang up"), "error");
		expect(host.editor).not.toHaveBeenCalled();
	});

	it("still reports a cancelled generation as Cancelled", async () => {
		const host = setupGeneration({ complete: async () => ({ stopReason: "aborted", content: [] }) });
		await host.handler("next task", host.ctx);
		expect(host.notify).toHaveBeenCalledWith("Cancelled", "info");
		expect(host.editor).not.toHaveBeenCalled();
	});

	it("keeps the transcript within a quarter of the model's context window, cutting the oldest part", async () => {
		const host = setupGeneration({
			complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Task\nDo the next thing" }] }),
			contextWindow: 8000,
		});
		await host.handler("next task", host.ctx);
		const prompt = host.prompts[0] ?? "";
		expect(prompt).toContain("earlier conversation omitted");
		// 8000 tokens of context -> a 8000-character budget for the transcript.
		expect(prompt.length).toBeLessThan(8000 + 600);
		expect(prompt).toContain("the latest decision");
		expect(prompt.endsWith("next task")).toBe(true);
	});
});

describe("capConversation", () => {
	it("returns a short text unchanged and cuts a long one at a line boundary, keeping the end", () => {
		expect(capConversation("short", 100)).toBe("short");
		const text = `${"a".repeat(60)}\n${"b".repeat(60)}\nlast line`;
		const capped = capConversation(text, 70);
		expect(capped.startsWith("[… earlier conversation omitted:")).toBe(true);
		expect(capped.endsWith("last line")).toBe(true);
		expect(capped).not.toContain("a".repeat(60));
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
		const ctx = { mode: "rpc", hasUI: true, ui: { notify } } as unknown as ExtensionCommandContext;

		await handler("next task", ctx);
		expect(notify).toHaveBeenCalledWith("/handoff requires interactive mode", "error");
	});

	it("requires a goal argument", async () => {
		const handler = setupCommand();
		const notify = vi.fn();
		const ctx = {
			mode: "tui",
			// What pi sets outside print and JSON mode; without it a command reports on stderr.
			hasUI: true,
			model: { id: "mock" },
			ui: { notify },
		} as unknown as ExtensionCommandContext;

		await handler("   ", ctx);
		expect(notify).toHaveBeenCalledWith("Missing <goal>.\nUsage:\n  /handoff <goal>", "error");
	});

	it("notifies when there is no conversation to hand off", async () => {
		const handler = setupCommand();
		const notify = vi.fn();
		const ctx = {
			mode: "tui",
			// What pi sets outside print and JSON mode; without it a command reports on stderr.
			hasUI: true,
			model: { id: "mock" },
			ui: { notify },
			sessionManager: session([]),
		} as unknown as ExtensionCommandContext;

		await handler("next task", ctx);
		expect(notify).toHaveBeenCalledWith("No conversation to hand off", "error");
	});
});
