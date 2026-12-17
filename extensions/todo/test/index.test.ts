/**
 * The todo tool against a recording ExtensionAPI. The list is rebuilt from the snapshots
 * the tool's own results carry, so what matters is that every snapshot stays what it was.
 */

import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import todoExtension from "../src/index.ts";

interface TodoItem {
	id: number;
	text: string;
	done: boolean;
}
interface Details {
	action: string;
	todos: TodoItem[];
	nextId: number;
	error?: string;
}
interface ToolResult {
	content: Array<{ type: string; text: string }>;
	details: Details;
	isError?: boolean;
}
type TodoTool = ToolDefinition & { execute: (id: string, params: Record<string, unknown>) => Promise<ToolResult> };
type EventHandler = (event: unknown, ctx: unknown) => unknown;

/** The extension loaded against a recording host: its tool, its event handlers and every custom message it sent. */
function load() {
	const handlers = new Map<string, EventHandler>();
	const sent: Array<{ customType: string; content: string }> = [];
	let tool: TodoTool | undefined;
	const host = {
		on: (event: string, handler: EventHandler) => {
			handlers.set(event, handler);
		},
		registerTool: (definition: ToolDefinition) => {
			tool = definition as TodoTool;
		},
		registerCommand: () => {},
		sendMessage: (message: { customType: string; content: string }) => {
			sent.push(message);
		},
	} as unknown as ExtensionAPI;
	todoExtension(host);
	if (!tool) throw new Error("the todo tool was not registered");

	const run = (params: Record<string, unknown>) => tool!.execute("call", params) as Promise<ToolResult>;
	const list = async () => (await run({ action: "list" })).content[0]?.text;
	/** Replays a history onto the extension, the way pi's `session_tree` event does after a navigation. */
	const restore = async (results: ToolResult[]) => {
		const branch = results.map((result) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details: result.details } }));
		const ctx = { sessionManager: { getBranch: () => branch } } as unknown as ExtensionCommandContext;
		await handlers.get("session_tree")?.({ type: "session_tree" }, ctx);
	};
	return { run, list, restore, sent, handlers };
}

describe("todo tool", () => {
	it("keeps every snapshot as it was, so a branch point shows the list as it was then", async () => {
		// Regression: the snapshots shared the todo objects with the live list, so a later
		// toggle also flipped the item inside the earlier snapshots. Navigating back to the
		// point right after the add then showed the item as completed.
		const { run, list, restore } = load();
		const added = await run({ action: "add", text: "write tests" });
		expect(added.details).toMatchObject({ action: "add", todos: [{ id: 1, text: "write tests", done: false }], nextId: 2 });

		const toggled = await run({ action: "toggle", id: 1 });
		expect(toggled.details.todos[0]?.done).toBe(true);
		expect(added.details.todos[0]?.done, "the 'add' snapshot is untouched by the later toggle").toBe(false);

		await restore([added]);
		expect(await list()).toBe("[ ] #1: write tests");
		await restore([added, toggled]);
		expect(await list()).toBe("[x] #1: write tests");
	});

	it("replays past a result pi recorded without details, as it does for a call it refused or never ran", async () => {
		// Regression: a call that failed validation, was blocked by a hook or was aborted before it
		// ran is recorded with `details: {}` (pi's createErrorToolResult). Reading that as a snapshot
		// threw, and nothing after it on the branch was replayed.
		const { run, list, restore } = load();
		const added = await run({ action: "add", text: "write tests" });
		const refused = { content: [{ type: "text", text: "Error: id must be a number" }], details: {} } as unknown as ToolResult;
		const toggled = await run({ action: "toggle", id: 1 });

		await restore([added, refused]);
		expect(await list()).toBe("[ ] #1: write tests");
		await restore([added, refused, toggled]);
		expect(await list()).toBe("[x] #1: write tests");
	});

	it("replaces the whole plan with `set`, renumbered from 1, and continues the ids after it", async () => {
		const { run, list, restore } = load();
		await run({ action: "add", text: "stale" });
		const set = await run({ action: "set", items: ["first", "second"] });
		expect(set.details).toMatchObject({ action: "set", todos: [{ id: 1 }, { id: 2 }], nextId: 3 });
		await run({ action: "toggle", id: 2 });
		const added = await run({ action: "add", text: "third" });
		expect(added.details.todos.map((t) => [t.id, t.done])).toEqual([
			[1, false],
			[2, true],
			[3, false],
		]);

		// The plan as it was right after `set`: nothing toggled, nothing added.
		await restore([set]);
		expect(await list()).toBe("[ ] #1: first\n[ ] #2: second");
	});

	it("refuses what it cannot do and says why, without changing the list", async () => {
		const { run, list } = load();
		expect((await run({ action: "add" })).isError).toBe(true);
		expect((await run({ action: "toggle", id: 7 })).content[0]?.text).toBe("Todo #7 not found");
		expect((await run({ action: "set" })).details.error).toBe("items required");
		expect(await list()).toBe("No todos");
		const cleared = await run({ action: "clear" });
		expect(cleared.details).toMatchObject({ action: "clear", todos: [], nextId: 1 });
	});

	it("tells the model the list again when compaction or a branch summary dropped its tool results", async () => {
		const { run, sent, handlers, restore } = load();
		const added = await run({ action: "add", text: "write tests" });

		// A plain navigation keeps the tool results: nothing is repeated.
		await restore([added]);
		expect(sent).toHaveLength(0);

		await handlers.get("session_compact")?.({ type: "session_compact" }, {});
		const branch = [added].map((result) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details: result.details } }));
		await handlers.get("session_tree")?.({ type: "session_tree", summaryEntry: { id: "s" } }, { sessionManager: { getBranch: () => branch } });
		expect(sent.map((m) => m.customType)).toEqual(["todo-sync", "todo-sync"]);
		expect(sent[0]?.content).toContain("[ ] #1: write tests");
	});
});
