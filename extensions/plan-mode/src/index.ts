/**
 * Plan Mode Extension
 *
 * Read-only exploration mode for safe code analysis.
 * When enabled, built-in write tools are disabled.
 *
 * Features:
 * - /plan command or Ctrl+Alt+P to toggle
 * - /steps command to show current plan progress
 * - Bash restricted to allowlisted read-only commands
 * - Extracts numbered plan steps from "Plan:" sections
 * - [DONE:n] markers to complete steps during execution
 * - Progress tracking widget during execution
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { command } from "@pi-extensions/command-kit";
import { isSafeCommand } from "./safe-command.ts";
import { allStepsComplete, extractTodoItems, markCompletedSteps, type TodoItem } from "./utils.ts";

// Tools
const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "ask_user_question"];
const NORMAL_MODE_TOOLS = ["read", "bash", "edit", "write"];
const PLAN_MODE_DISABLED_TOOLS = new Set<string>(["edit", "write"]);
const PLAN_MANAGED_TOOLS = new Set<string>([...PLAN_MODE_TOOLS, ...NORMAL_MODE_TOOLS]);

interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
}

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

// Extract text content from an assistant message.
// Includes thinking blocks: with reasoning-max models the [DONE:n] tags and
// plan drafts usually land in thinking, not the visible text.
function getTextContent(message: AssistantMessage): string {
	return message.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return (block as { thinking?: string }).thinking ?? "";
			return "";
		})
		.join("\n");
}

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	let removedTools: Array<{ name: string; index: number }> | undefined;
	let addedTools: string[] | undefined;

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	function updateStatus(ctx: ExtensionContext): void {
		// Footer status
		if (executionMode && todoItems.length > 0) {
			const completed = todoItems.filter((t) => t.completed).length;
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("accent", `📋 ${completed}/${todoItems.length}`));
		} else if (planModeEnabled) {
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", "⏸ plan"));
		} else {
			ctx.ui.setStatus("plan-mode", undefined);
		}

		// Widget showing todo list (capped so long plans don't fill the terminal)
		if (executionMode && todoItems.length > 0) {
			const MAX_WIDGET_LINES = 8;
			const visible = todoItems.length > MAX_WIDGET_LINES ? todoItems.slice(0, MAX_WIDGET_LINES - 1) : todoItems;
			const lines = visible.map((item) => {
				const text = item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text;
				if (item.completed) {
					return ctx.ui.theme.fg("success", "☑ ") + ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(text));
				}
				return `${ctx.ui.theme.fg("muted", "☐ ")}${text}`;
			});
			const hidden = todoItems.length - visible.length;
			if (hidden > 0) {
				lines.push(ctx.ui.theme.fg("muted", `… +${hidden} more steps (use /steps)`));
			}
			ctx.ui.setWidget("plan-todos", lines);
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	function uniqueToolNames(toolNames: string[]): string[] {
		return [...new Set(toolNames)];
	}

	function getPlanModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([...activeToolNames.filter((name) => !PLAN_MODE_DISABLED_TOOLS.has(name)), ...PLAN_MODE_TOOLS]);
	}

	function getNormalModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([...NORMAL_MODE_TOOLS, ...activeToolNames.filter((name) => !PLAN_MANAGED_TOOLS.has(name))]);
	}

	function enablePlanModeTools(): void {
		const active = pi.getActiveTools();
		if (removedTools === undefined) {
			removedTools = active.flatMap((name, index) => (PLAN_MODE_DISABLED_TOOLS.has(name) ? [{ name, index }] : []));
			addedTools = PLAN_MODE_TOOLS.filter((name) => !active.includes(name));
		}
		pi.setActiveTools(getPlanModeTools(active));
	}

	function restoreNormalModeTools(): void {
		const active = pi.getActiveTools();
		if (removedTools !== undefined) {
			const addedSet = new Set(addedTools ?? []);
			const restored = active.filter((name) => !addedSet.has(name));
			for (const { name, index } of removedTools) {
				if (!restored.includes(name)) {
					restored.splice(Math.min(index, restored.length), 0, name);
				}
			}
			pi.setActiveTools(uniqueToolNames(restored));
		} else {
			pi.setActiveTools(getNormalModeTools(active));
		}
		removedTools = undefined;
		addedTools = undefined;
	}

	function persistState(): void {
		pi.appendEntry("plan-mode", {
			enabled: planModeEnabled,
			todos: todoItems,
			executing: executionMode,
		});
	}

	function togglePlanMode(ctx: ExtensionContext): void {
		planModeEnabled = !planModeEnabled;
		executionMode = false;
		todoItems = [];

		if (planModeEnabled) {
			enablePlanModeTools();
			ctx.ui.notify("Plan mode enabled. Built-in write tools disabled.");
		} else {
			restoreNormalModeTools();
			ctx.ui.notify("Plan mode disabled. Full access restored.");
		}
		updateStatus(ctx);
		persistState();
	}

	command(pi, "plan", {
		summary: "Toggle plan mode (read-only exploration)",
		run: (_args, ctx) => togglePlanMode(ctx),
	});

	command(pi, "steps", {
		summary: "Show current plan steps and progress",
		run: (_args, ctx) => {
			if (todoItems.length === 0) {
				ctx.ui.notify("No plan steps. Create a plan first with /plan", "info");
				return;
			}
			const list = todoItems.map((item, i) => `${i + 1}. ${item.completed ? "✓" : "○"} ${item.text}`).join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}`, "info");
		},
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Block destructive shell commands in plan mode
	pi.on("tool_call", async (event) => {
		if (!planModeEnabled || (event.toolName !== "bash" && event.toolName !== "powershell")) return;

		const command = event.input.command as string;
		const shell = event.toolName === "powershell" ? "powershell" : "bash";
		if (!isSafeCommand(command, shell)) {
			return {
				block: true,
				reason: `Plan mode: command blocked (not allowlisted). Use /plan to disable plan mode first.\nCommand: ${command}`,
			};
		}
	});

	// Filter out stale plan/execution context messages
	pi.on("context", async (event) => {
		let lastExecIdx = -1;
		if (executionMode) {
			for (let i = event.messages.length - 1; i >= 0; i--) {
				if ((event.messages[i] as AgentMessage & { customType?: string }).customType === "plan-execution-context") {
					lastExecIdx = i;
					break;
				}
			}
		}

		return {
			messages: event.messages.filter((m, idx) => {
				const msg = m as AgentMessage & { customType?: string };
				if (!executionMode && msg.customType === "plan-execution-context") return false;
				if (executionMode && msg.customType === "plan-execution-context" && idx !== lastExecIdx) return false;
				if (planModeEnabled) return true;

				if (msg.customType === "plan-mode-context") return false;
				if (msg.role !== "user") return true;

				const content = msg.content;
				if (typeof content === "string") {
					return !content.includes("[PLAN MODE ACTIVE]");
				}
				if (Array.isArray(content)) {
					return !content.some((c) => c.type === "text" && (c as TextContent).text?.includes("[PLAN MODE ACTIVE]"));
				}
				return true;
			}),
		};
	});

	// Inject plan/execution context before a user prompt. Runs started by custom messages, such as
	// background task notifications, skip it: the context from the last prompt is still in the
	// conversation, and adding it again on every notification would only repeat it.
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;

		if (planModeEnabled) {
			return {
				message: {
					customType: "plan-mode-context",
					content: `[PLAN MODE ACTIVE]
You are in plan mode - a read-only exploration mode for safe code analysis.

Restrictions:
- Built-in edit and write tools are disabled
- Other currently active tools remain available
- Shell tools (bash / powershell) are restricted to an allowlist of read-only commands

Ask clarifying questions using the ask_user_question tool when available.

Create a detailed numbered plan under a "Plan:" header:

Plan:
1. First step description
2. Second step description
...

Do NOT attempt to make changes - just describe what you would do.`,
					display: false,
				},
			};
		}

		if (executionMode && todoItems.length > 0) {
			const remaining = todoItems.filter((t) => !t.completed);
			const todoList = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
			return {
				message: {
					customType: "plan-execution-context",
					content: `[EXECUTING PLAN - Full tool access enabled]

Remaining steps:
${todoList}

Execute each step in order.
After completing a step, include a [DONE:n] tag in your response.`,
					display: false,
				},
			};
		}
	});

	// Track progress after each turn
	pi.on("turn_end", async (event, ctx) => {
		if (!executionMode || todoItems.length === 0) return;
		if (!isAssistantMessage(event.message)) return;

		const marked = markCompletedSteps(getTextContent(event.message), todoItems);
		// Always refresh: cheap, keeps the widget consistent even when nothing matched.
		updateStatus(ctx);
		if (marked > 0) {
			persistState();
		}
	});

	// Handle plan completion and plan mode UI
	pi.on("agent_end", async (event, ctx) => {
		// Check if execution is complete
		if (executionMode && todoItems.length > 0) {
			// Fallback: the model wrapped up without [DONE:n] tags ("All steps complete").
			const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
			if (lastAssistant && allStepsComplete(getTextContent(lastAssistant))) {
				for (const t of todoItems) t.completed = true;
			}
			if (todoItems.every((t) => t.completed)) {
				const completedList = todoItems.map((t) => `~~${t.text}~~`).join("\n");
				pi.sendMessage(
					{ customType: "plan-complete", content: `**Plan Complete!** ✓\n\n${completedList}`, display: true },
					// nextTurn: delivered with the next user prompt instead of triggering an
					// extra (expensive, reasoning-max) LLM turn to acknowledge the card.
					{ deliverAs: "nextTurn" },
				);
				executionMode = false;
				todoItems = [];
				updateStatus(ctx);
				persistState(); // Save cleared state so resume doesn't restore old execution mode
			}
			return;
		}

		if (!planModeEnabled || !ctx.hasUI) return;

		// Extract todos from last assistant message; only prompt when this turn produced a plan
		const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
		const extracted = lastAssistant ? extractTodoItems(getTextContent(lastAssistant)) : [];
		if (extracted.length === 0) return;

		todoItems = extracted;
		persistState();

		// Show plan steps and prompt for next action
		const todoListText = todoItems.map((t, i) => `${i + 1}. ☐ ${t.text}`).join("\n");
		const planTodoListMessage = {
			customType: "plan-todo-list",
			content: `**Plan Steps (${todoItems.length}):**\n\n${todoListText}`,
			display: true,
		};

		const choice = await ctx.ui.select("Plan mode - what next?", ["Execute the plan (track progress)", "Stay in plan mode", "Refine the plan"]);

		if (choice?.startsWith("Execute")) {
			const firstTodoItem = todoItems[0];
			if (!firstTodoItem) return;

			planModeEnabled = false;
			executionMode = true;
			restoreNormalModeTools();
			updateStatus(ctx);
			persistState();

			const remainingList = todoItems.map((t) => `${t.step}. ${t.text}`).join("\n");
			const execMessage = `Execute the plan.

Remaining steps:
${remainingList}

Start with: ${firstTodoItem.text}
After completing a step, include a [DONE:n] tag in your response.`;
			pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
			pi.sendMessage({ customType: "plan-mode-execute", content: execMessage, display: true }, { triggerTurn: true, deliverAs: "followUp" });
		} else if (choice === "Refine the plan") {
			const refinement = await ctx.ui.editor("Refine the plan:", "");
			if (refinement?.trim()) {
				pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
				pi.sendUserMessage(refinement.trim(), { deliverAs: "followUp" });
			}
		}
	});

	function restoreState(ctx: ExtensionContext, applyPlanFlag: boolean): void {
		const wasPlanMode = planModeEnabled;
		planModeEnabled = applyPlanFlag && pi.getFlag("plan") === true;
		executionMode = false;
		todoItems = [];

		const branch = ctx.sessionManager.getBranch();
		const planModeEntry = branch
			.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "plan-mode")
			.pop() as { data?: PlanModeState } | undefined;

		if (planModeEntry?.data) {
			planModeEnabled = planModeEntry.data.enabled ?? planModeEnabled;
			todoItems = (planModeEntry.data.todos ?? []).map((t) => ({ ...t }));
			executionMode = planModeEntry.data.executing ?? executionMode;
		} else if (!wasPlanMode) {
			removedTools = undefined;
			addedTools = undefined;
		}

		// On resume: re-scan messages on the active branch AFTER the last "plan-mode-execute"
		// to rebuild completion state without picking up [DONE:n] from previous plans.
		const isResume = planModeEntry !== undefined;
		if (isResume && executionMode && todoItems.length > 0) {
			let executeIndex = -1;
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i] as { type: string; customType?: string };
				if (entry.customType === "plan-mode-execute") {
					executeIndex = i;
					break;
				}
			}

			const messages: AssistantMessage[] = [];
			for (let i = executeIndex + 1; i < branch.length; i++) {
				const entry = branch[i];
				if (entry.type === "message" && "message" in entry && isAssistantMessage(entry.message as AgentMessage)) {
					messages.push(entry.message as AssistantMessage);
				}
			}
			const allText = messages.map(getTextContent).join("\n");
			markCompletedSteps(allText, todoItems);
		}

		if (planModeEnabled) {
			enablePlanModeTools();
		} else if (wasPlanMode) {
			restoreNormalModeTools();
		}
		updateStatus(ctx);
	}

	// Restore state on session start/resume and branch navigation
	pi.on("session_start", async (_event, ctx) => {
		restoreState(ctx, true);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreState(ctx, false);
	});
}
