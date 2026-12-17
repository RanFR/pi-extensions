/**
 * The ask_user_question dialogs, driven through the tool's `execute` with a
 * fake TUI: the component the dialog hands to `ctx.ui.custom()` is rendered and
 * fed keys here like the real TUI would.
 *
 * Contract worth pinning: `render()` is a pure, width-keyed cache and never
 * repaints on its own; input does (through `tui.requestRender()`); the dialog
 * resolves through `done` with an answer, or with null when cancelled/aborted.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Component, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import askUserQuestion from "../src/index.ts";

// The keyboard hints at the bottom of the frame are painted through pi's global theme.
beforeAll(() => {
	initTheme();
});

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESCAPE = "\x1b";
const SPACE = " ";

interface Overlay {
	component: Component;
	/** What the dialog passed to pi; resolved by the dialog itself. */
	settled: Promise<unknown>;
}

function mount(mode = "tui", hasUI = true) {
	let tool: ToolDefinition | undefined;
	askUserQuestion({ registerTool: (definition: ToolDefinition) => (tool = definition) } as unknown as Parameters<typeof askUserQuestion>[0]);

	const repaints = { count: 0 };
	const tui: TUI = { terminal: { columns: 80, rows: 24 }, requestRender: () => void repaints.count++ } as unknown as TUI;
	// Styling is irrelevant here: every role returns the text it was given.
	const theme = new Proxy(
		{},
		{
			get:
				() =>
				(...args: unknown[]) =>
					String(args.at(-1) ?? ""),
		},
	) as Parameters<Parameters<ToolDefinition["execute"]>[4]["ui"]["custom"]>[0];

	/** Dialogs opened through ui.custom(), oldest first. */
	const overlays: Overlay[] = [];
	const editor = vi.fn(async (_title: string): Promise<string | undefined> => undefined);
	const ctx = {
		mode,
		hasUI,
		ui: {
			custom: (factory: (...args: unknown[]) => Component) => {
				let resolve!: (value: unknown) => void;
				const settled = new Promise<unknown>((done) => (resolve = done));
				overlays.push({ component: factory(tui, theme, getKeybindings(), resolve), settled });
				return settled;
			},
			editor,
		},
	} as unknown as Parameters<ToolDefinition["execute"]>[4];

	if (!tool) throw new Error("the tool was not registered");
	return { tool, ctx, overlays, editor, repaints };
}

const CHOICE = { question: "Pick one", options: [{ label: "A" }, { label: "B" }, { label: "C" }] };

describe("ask_user_question: single-select", () => {
	it("renders each width once, repaints only on input, and answers with the highlighted option", async () => {
		const { tool, ctx, overlays, repaints } = mount();
		const run = tool.execute("call-1", CHOICE, undefined, undefined, ctx);
		const { component } = overlays[0]!;

		// Width-keyed cache: the same array for the same width, a new one per width.
		const at80 = component.render(80);
		expect(component.render(80)).toBe(at80);
		const at120 = component.render(120);
		expect(at120).not.toBe(at80);
		expect(at120[0]!.length).toBeGreaterThan(at80[0]!.length);
		// Rendering is not painting: nothing asked the TUI for a repaint yet.
		expect(repaints.count).toBe(0);
		expect(at80.join("\n")).toMatch(/^> 1\. A$/m);
		expect(at80.join("\n")).toMatch(/^ {2}Other$/m); // the escape hatch is never numbered

		component.handleInput?.(DOWN);
		expect(repaints.count).toBe(1);
		const moved = component.render(80);
		expect(moved).not.toBe(at80);
		expect(moved.join("\n")).toMatch(/^ {2}1\. A$/m);
		expect(moved.join("\n")).toMatch(/^> 2\. B$/m);

		component.handleInput?.(ENTER);
		const result = await run;
		expect(result.details).toEqual({
			status: "answered",
			question: "Pick one",
			context: undefined,
			mode: "single-select",
			answers: [{ type: "option", label: "B", value: "B", index: 2 }],
			message: undefined,
		});
		expect(result.content).toEqual([{ type: "text", text: "User selected: 2. B" }]);
	});

	it("Escape, and an aborted tool call, both cancel without an answer", async () => {
		const first = mount();
		const escaped = first.tool.execute("call-1", CHOICE, undefined, undefined, first.ctx);
		first.overlays[0]!.component.handleInput?.(ESCAPE);
		expect((await escaped).details).toMatchObject({ status: "cancelled", answers: [] });

		const second = mount();
		const controller = new AbortController();
		const aborted = second.tool.execute("call-2", CHOICE, controller.signal, undefined, second.ctx);
		controller.abort();
		const result = await aborted;
		expect(result.details).toMatchObject({ status: "cancelled", answers: [] });
		// Settled exactly once: a second abort must not resolve it again or throw.
		controller.abort();
		await expect(second.overlays[0]!.settled).resolves.toBeNull();
	});

	it("'Other' opens an inline editor and submits what was typed", async () => {
		const { tool, ctx, overlays } = mount();
		const run = tool.execute("call-1", CHOICE, undefined, undefined, ctx);
		const { component } = overlays[0]!;

		// Three options, then the "Other" row.
		for (let i = 0; i < 3; i++) component.handleInput?.(DOWN);
		component.handleInput?.(ENTER);
		expect(component.render(80).join("\n")).toContain("Write your custom answer:");

		// An empty answer keeps the editor open…
		component.handleInput?.(ENTER);
		// …typed text goes into the editor…
		for (const char of "yes please") component.handleInput?.(char);
		expect(component.render(80).join("\n")).toContain("yes please");
		component.handleInput?.(ENTER);

		expect((await run).details).toMatchObject({ status: "answered", answers: [{ type: "other", label: "yes please", value: "yes please" }] });
	});

	it("Esc in the editor goes back to the list, which answers as before", async () => {
		const { tool, ctx, overlays } = mount();
		const run = tool.execute("call-1", CHOICE, undefined, undefined, ctx);
		const { component } = overlays[0]!;
		const text = () => component.render(80).join("\n");

		for (let i = 0; i < 3; i++) component.handleInput?.(DOWN);
		component.handleInput?.(ENTER);
		expect(text()).toContain("Write your custom answer:");
		component.handleInput?.(ESCAPE);
		expect(text()).not.toContain("Write your custom answer:");
		expect(text()).toMatch(/^> Other$/m);

		component.handleInput?.(UP);
		component.handleInput?.(ENTER);
		expect((await run).details).toMatchObject({ status: "answered", answers: [{ type: "option", label: "C", index: 3 }] });
	});

	it("wraps a long question with every line starting where the first one does", () => {
		const { tool, ctx, overlays } = mount();
		tool.execute(
			"call-1",
			{ question: "A question long enough to wrap at twenty columns", options: [{ label: "A" }] },
			undefined,
			undefined,
			ctx,
		);
		const lines = overlays[0]!.component.render(20);
		expect(lines[1]).toMatch(/^ A question/);
		expect(lines[2]).toMatch(/^ \S/);
	});
});

describe("ask_user_question: multi-select", () => {
	it("Space toggles, Enter on the Submit row answers with every chosen option in list order", async () => {
		const { tool, ctx, overlays } = mount();
		const run = tool.execute("call-1", { ...CHOICE, multiSelect: true }, undefined, undefined, ctx);
		const { component } = overlays[0]!;

		const text = () => component.render(80).join("\n");
		// The first row has the focus from the start.
		expect(text()).toMatch(/^> \[ \] 1\. A$/m);
		expect(text()).toMatch(/^ {2}\[ \] Other$/m);
		expect(text()).toMatch(/^ {2}○ Submit$/m);
		expect(text()).toContain("Select at least one answer before submitting.");

		component.handleInput?.(SPACE); // A
		expect(text()).toMatch(/^> \[x\] 1\. A$/m);
		component.handleInput?.(DOWN);
		component.handleInput?.(DOWN);
		component.handleInput?.(SPACE); // C
		// Down twice more: "Other", then "Submit".
		component.handleInput?.(DOWN);
		component.handleInput?.(DOWN);
		expect(text()).toMatch(/^> ✓ Submit \(2 selected\)$/m);

		component.handleInput?.(ENTER);
		const result = await run;
		expect(result.details).toMatchObject({
			status: "answered",
			mode: "multi-select",
			answers: [
				{ type: "option", label: "A", index: 1 },
				{ type: "option", label: "C", index: 3 },
			],
		});
		expect(result.content).toEqual([{ type: "text", text: "User selected:\n- 1. A\n- 3. C" }]);
	});

	it("Enter toggles a choice too, and Enter on Submit with nothing chosen keeps the dialog open", async () => {
		const { tool, ctx, overlays } = mount();
		const run = tool.execute("call-1", { ...CHOICE, multiSelect: true }, undefined, undefined, ctx);
		const { component } = overlays[0]!;
		const text = () => component.render(80).join("\n");
		let settled = false;
		void run.then(() => (settled = true));

		// A, B, C, "Other": four steps down reach "Submit".
		for (let i = 0; i < 4; i++) component.handleInput?.(DOWN);
		component.handleInput?.(ENTER);
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(text()).toMatch(/^> ○ Submit$/m);

		for (let i = 0; i < 4; i++) component.handleInput?.(UP);
		component.handleInput?.(ENTER);
		expect(text()).toMatch(/^> \[x\] 1\. A$/m);
		for (let i = 0; i < 4; i++) component.handleInput?.(DOWN);
		expect(text()).toMatch(/^> ✓ Submit \(1 selected\)$/m);
		component.handleInput?.(ENTER);
		expect((await run).details).toMatchObject({ status: "answered", answers: [{ type: "option", label: "A", index: 1 }] });
	});

	it("Space on 'Other' asks for the answer and keeps it among the choices; Space again unchooses it", async () => {
		const { tool, ctx, overlays } = mount();
		const run = tool.execute("call-1", { ...CHOICE, multiSelect: true }, undefined, undefined, ctx);
		const { component } = overlays[0]!;
		const text = () => component.render(80).join("\n");

		for (let i = 0; i < 3; i++) component.handleInput?.(DOWN);
		component.handleInput?.(SPACE);
		expect(text()).toContain("Write your custom answer:");
		for (const char of "zz") component.handleInput?.(char);
		component.handleInput?.(ENTER);
		expect(text()).toMatch(/^> \[x\] Other — zz$/m);

		// Enter on a chosen "Other" edits the answer; leaving the editor keeps it.
		component.handleInput?.(ENTER);
		expect(text()).toContain("zz");
		component.handleInput?.(ESCAPE);
		expect(text()).toMatch(/^> \[x\] Other — zz$/m);

		component.handleInput?.(SPACE);
		expect(text()).toMatch(/^> \[ \] Other$/m);
		expect(text()).toContain("Select at least one answer before submitting.");

		component.handleInput?.(ESCAPE);
		expect((await run).details).toMatchObject({ status: "cancelled", answers: [] });
	});
});

describe("ask_user_question: where each dialog can run", () => {
	it("text mode goes through ui.editor and trims the answer", async () => {
		const { tool, ctx, editor } = mount();
		editor.mockResolvedValue("  Ada Lovelace  ");
		const result = await tool.execute("call-1", { question: "Name?" }, undefined, undefined, ctx);
		expect(editor).toHaveBeenCalledWith("Name?");
		expect(result.details).toMatchObject({ status: "answered", mode: "text", answers: [{ type: "text", label: "Ada Lovelace" }] });
		expect(result.content).toEqual([{ type: "text", text: "User answered: Ada Lovelace" }]);
	});

	it("reports `unavailable`, instead of a bogus cancellation, where the needed UI is missing", async () => {
		const print = mount("print", false);
		expect((await print.tool.execute("c", { question: "Name?" }, undefined, undefined, print.ctx)).details).toMatchObject({
			status: "unavailable",
			answers: [],
		});
		expect(print.editor).not.toHaveBeenCalled();

		// RPC has dialogs, but `ui.custom()` — the option lists — is TUI-only.
		const rpc = mount("rpc", true);
		const result = await rpc.tool.execute("c", CHOICE, undefined, undefined, rpc.ctx);
		expect(result.details).toMatchObject({ status: "unavailable", answers: [] });
		expect(rpc.overlays).toHaveLength(0);
	});

	it("an already aborted call is cancelled before anything is shown", async () => {
		const { tool, ctx, overlays } = mount();
		const controller = new AbortController();
		controller.abort();
		const result = await tool.execute("c", CHOICE, controller.signal, undefined, ctx);
		expect(result.details).toMatchObject({ status: "cancelled" });
		expect(overlays).toHaveLength(0);
	});
});
