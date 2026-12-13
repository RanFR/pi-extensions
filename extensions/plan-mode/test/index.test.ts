import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import planModeExtension from "../src/index.ts";

type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void> | void;
type AnyHandler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function setup(
	options: {
		activeTools?: string[];
		selectChoice?: string;
		editorText?: string;
		entries?: unknown[];
		branch?: unknown[];
	} = {},
) {
	let activeTools = options.activeTools ?? ["read", "bash", "edit", "write"];
	let entries = options.entries ?? [];
	let branch = options.branch ?? entries;
	const commands = new Map<string, CommandHandler>();
	const handlers = new Map<string, AnyHandler[]>();

	const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	const setActiveTools = vi.fn<ExtensionAPI["setActiveTools"]>((toolNames) => {
		activeTools = [...toolNames];
	});
	const appendEntry = vi.fn<ExtensionAPI["appendEntry"]>();

	const api = {
		registerFlag: vi.fn(),
		registerCommand(name: string, command: { handler: CommandHandler }) {
			commands.set(name, command.handler);
		},
		registerShortcut: vi.fn(),
		on(event: string, handler: unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler as AnyHandler);
			handlers.set(event, list);
		},
		getFlag: vi.fn(() => false),
		getActiveTools: vi.fn(() => [...activeTools]),
		setActiveTools,
		sendMessage,
		sendUserMessage,
		appendEntry,
	} as unknown as ExtensionAPI;

	planModeExtension(api);

	const ctx = {
		hasUI: true,
		ui: {
			notify: vi.fn(),
			select: vi.fn(async () => options.selectChoice),
			editor: vi.fn(async () => options.editorText),
			setStatus: vi.fn(),
			setWidget: vi.fn(),
			theme: {
				fg: (_name: string, text: string) => text,
				strikethrough: (text: string) => text,
			},
		},
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => branch,
		},
		isIdle: () => false,
		hasPendingMessages: () => false,
	} as unknown as ExtensionContext;

	async function trigger(event: string, payload: unknown = {}) {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) {
			result = await handler(payload, ctx);
		}
		return result;
	}

	return {
		ctx,
		activeTools: () => [...activeTools],
		setBranch: (next: unknown[]) => {
			branch = next;
		},
		setEntries: (next: unknown[]) => {
			entries = next;
		},
		sendMessage,
		sendUserMessage,
		setActiveTools,
		appendEntry,
		trigger,
		async runCommand(name: string, args = "") {
			const handler = commands.get(name);
			if (!handler) throw new Error(`Command not registered: ${name}`);
			await handler(args, ctx);
		},
		async triggerAgentEnd(text: string) {
			await trigger("agent_end", { type: "agent_end", messages: [createAssistantMessage(text)] });
		},
		async triggerToolCall(toolName: string, command: string) {
			return (await trigger("tool_call", { type: "tool_call", toolName, input: { command } })) as
				{ block?: boolean; reason?: string } | undefined;
		},
	};
}

describe("plan-mode extension", () => {
	it("preserves custom active tools while toggling plan mode", async () => {
		const { activeTools, runCommand, setActiveTools } = setup({
			activeTools: ["read", "bash", "edit", "write", "echo_tool"],
		});

		await runCommand("plan");

		expect(activeTools()).toEqual(["read", "bash", "echo_tool", "grep", "find", "ls", "ask_user_question"]);
		expect(setActiveTools).toHaveBeenLastCalledWith(["read", "bash", "echo_tool", "grep", "find", "ls", "ask_user_question"]);

		await runCommand("plan");

		expect(activeTools()).toEqual(["read", "bash", "edit", "write", "echo_tool"]);
		expect(setActiveTools).toHaveBeenLastCalledWith(["read", "bash", "edit", "write", "echo_tool"]);
	});

	it("does not prompt when the assistant response contains no plan", async () => {
		const { ctx, runCommand, sendMessage, triggerAgentEnd } = setup();

		await runCommand("plan");
		await triggerAgentEnd("This file defines the command-line argument parser.");

		expect(ctx.ui.select).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("queues plan refinement as a follow-up user message", async () => {
		const { runCommand, sendUserMessage, triggerAgentEnd } = setup({
			selectChoice: "Refine the plan",
			editorText: "Add a regression test.",
		});

		await runCommand("plan");
		await triggerAgentEnd("Plan:\n1. Inspect the current implementation\n2. Add a regression test");

		expect(sendUserMessage).toHaveBeenCalledWith("Add a regression test.", { deliverAs: "followUp" });
	});

	it("queues plan execution as a follow-up custom message", async () => {
		const { activeTools, runCommand, sendMessage, triggerAgentEnd } = setup({
			activeTools: ["read", "bash", "edit", "write", "echo_tool"],
			selectChoice: "Execute the plan (track progress)",
		});

		await runCommand("plan");
		await triggerAgentEnd("Plan:\n1. Inspect the current implementation\n2. Add a regression test");

		expect(activeTools()).toEqual(["read", "bash", "edit", "write", "echo_tool"]);
		expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: "plan-mode-execute" }), {
			triggerTurn: true,
			deliverAs: "followUp",
		});
	});

	it("shows plan steps via /steps command", async () => {
		const { ctx, runCommand, triggerAgentEnd } = setup({
			selectChoice: "Stay in plan mode",
		});

		await runCommand("steps");
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("No plan steps. Create a plan first with /plan", "info");

		await runCommand("plan");
		await triggerAgentEnd("Plan:\n1. Inspect the current implementation\n2. Add a regression test");

		await runCommand("steps");
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("Plan Progress:\n1. ○ Inspect the current implementation\n2. ○ Add a regression test", "info");
	});

	it("blocks destructive powershell commands in plan mode while allowing read-only ones", async () => {
		const { runCommand, triggerToolCall } = setup();

		await runCommand("plan");

		expect(await triggerToolCall("powershell", "Remove-Item foo.txt")).toMatchObject({ block: true });
		expect(await triggerToolCall("powershell", "Get-ChildItem")).toBeUndefined();
	});
	it("restores state from the active branch only, ignoring other branches", async () => {
		const otherBranchEntry = {
			type: "custom",
			customType: "plan-mode",
			data: { enabled: true, todos: [{ step: 1, text: "Other branch", completed: false }], executing: false },
		};
		const { activeTools, trigger, triggerToolCall } = setup({
			entries: [otherBranchEntry],
			branch: [],
		});

		await trigger("session_start", { type: "session_start" });

		expect(activeTools()).toEqual(["read", "bash", "edit", "write"]);
		expect(await triggerToolCall("bash", "rm -rf /tmp/x")).toBeUndefined();
	});

	it("updates plan mode state when switching branches via session_tree", async () => {
		const planEntry = {
			type: "custom",
			customType: "plan-mode",
			data: { enabled: true, todos: [{ step: 1, text: "Step one", completed: false }], executing: false },
		};
		const { activeTools, setBranch, trigger, triggerToolCall } = setup({
			entries: [planEntry],
			branch: [planEntry],
		});

		await trigger("session_start", { type: "session_start" });
		expect(activeTools()).not.toContain("edit");
		expect(activeTools()).not.toContain("write");
		expect(await triggerToolCall("bash", "rm -rf /tmp/x")).toMatchObject({ block: true });

		// Navigate to a branch without plan mode
		setBranch([]);
		await trigger("session_tree", { type: "session_tree" });
		expect(activeTools()).toEqual(["read", "bash", "edit", "write"]);
		expect(await triggerToolCall("bash", "rm -rf /tmp/x")).toBeUndefined();
	});

	it("does not re-prompt the action dialog on follow-up turns without a new Plan: section", async () => {
		const { ctx, runCommand, triggerAgentEnd } = setup({
			selectChoice: "Stay in plan mode",
		});

		await runCommand("plan");
		await triggerAgentEnd("Plan:\n1. First step\n2. Second step");
		expect(ctx.ui.select).toHaveBeenCalledTimes(1);

		// Follow-up discussion in plan mode that does not contain a new Plan: section
		await triggerAgentEnd("Sure, here is more context about step 1.");
		expect(ctx.ui.select).toHaveBeenCalledTimes(1);
	});

	it("filters stale plan-execution-context messages when not executing", async () => {
		const { trigger } = setup();
		const messages = [
			{ role: "user", content: "hi" },
			{ role: "custom", customType: "plan-execution-context", content: "[EXECUTING PLAN - Full tool access enabled]" },
			{ role: "assistant", content: [{ type: "text", text: "done" }] },
		];

		const res = (await trigger("context", { type: "context", messages })) as { messages: unknown[] } | undefined;
		expect(res?.messages).toHaveLength(2);
		expect(res?.messages.some((m) => (m as { customType?: string }).customType === "plan-execution-context")).toBe(false);
	});

	it("preserves tools added by other extensions while in plan mode when restoring", async () => {
		const { activeTools, runCommand, setActiveTools } = setup({
			activeTools: ["read", "bash", "edit", "write"],
		});

		await runCommand("plan");
		expect(activeTools()).not.toContain("edit");

		// Another extension activates a tool while in plan mode
		setActiveTools([...activeTools(), "dynamic_tool"]);

		await runCommand("plan");
		expect(activeTools()).toContain("edit");
		expect(activeTools()).toContain("write");
		expect(activeTools()).toContain("dynamic_tool");
	});

	it("does not append duplicate state entries on turn_end when no step changed", async () => {
		const { appendEntry, runCommand, trigger, triggerAgentEnd } = setup({
			selectChoice: "Execute the plan (track progress)",
		});

		await runCommand("plan");
		await triggerAgentEnd("Plan:\n1. First step\n2. Second step");
		appendEntry.mockClear();

		await trigger("turn_end", { type: "turn_end", message: createAssistantMessage("Still working on step 1...") });
		expect(appendEntry).not.toHaveBeenCalled();

		await trigger("turn_end", { type: "turn_end", message: createAssistantMessage("Finished [DONE:1]") });
		expect(appendEntry).toHaveBeenCalledTimes(1);
	});

	it("caps the plan-todos widget height for long plans", async () => {
		const { ctx, runCommand, triggerAgentEnd } = setup({
			selectChoice: "Execute the plan (track progress)",
		});

		await runCommand("plan");
		const steps = Array.from({ length: 15 }, (_, i) => `${i + 1}. Step number ${i + 1}`).join("\n");
		await triggerAgentEnd(`Plan:\n${steps}`);

		const widgetCalls = (ctx.ui.setWidget as ReturnType<typeof vi.fn>).mock.calls.filter(([id]) => id === "plan-todos");
		const lastLines = widgetCalls.at(-1)?.[1] as string[] | undefined;
		expect(lastLines).toBeDefined();
		expect(lastLines!.length).toBeLessThanOrEqual(8);
		expect(lastLines!.at(-1)).toContain("more");
	});
});
