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
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { command } from "@pi-extensions/command-kit";
import { isSafeCommand } from "./safe-command.ts";
import { allStepsComplete, extractTodoItems, markCompletedSteps, type TodoItem } from "./utils.ts";

// Tools
const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "ask_user_question"];
const PLAN_MODE_DISABLED_TOOLS = new Set<string>(["edit", "write"]);

/** `customType` of the plan-mode messages, as pi.sendMessage carries them. */
const MODE_CONTEXT = "plan-mode-context";
const EXECUTION_CONTEXT = "plan-execution-context";
const EXECUTE_MESSAGE = "plan-mode-execute";
/** What the context injected in plan mode begins with; a user prompt that repeats it is left out. */
const MODE_MARKER = "[PLAN MODE ACTIVE]";

interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
}

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

/** The customType of a custom message; undefined for every other message. */
function customTypeOf(message: AgentMessage): string | undefined {
	return message.role === "custom" ? message.customType : undefined;
}

// Extract text content from an assistant message.
// Includes thinking blocks: with reasoning-max models the [DONE:n] tags and
// plan drafts usually land in thinking, not the visible text.
function getTextContent(message: AssistantMessage): string {
	return message.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return block.thinking;
			return "";
		})
		.join("\n");
}

/** The last custom entry of a kind on a branch. */
function lastCustomEntry(branch: readonly SessionEntry[], customType: string): CustomEntry | undefined {
	return branch.findLast((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === customType);
}

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	/** What enablePlanModeTools() took out of the active tools, to put back where it was. */
	let removedTools: Array<{ name: string; index: number }> | undefined;
	/** What it added, to take out again. */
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

	function enablePlanModeTools(): void {
		const active = pi.getActiveTools();
		if (removedTools === undefined) {
			removedTools = active.flatMap((name, index) => (PLAN_MODE_DISABLED_TOOLS.has(name) ? [{ name, index }] : []));
			addedTools = PLAN_MODE_TOOLS.filter((name) => !active.includes(name));
		}
		pi.setActiveTools(getPlanModeTools(active));
	}

	function restoreNormalModeTools(): void {
		// enablePlanModeTools() ran when plan mode was entered, in this closure or from the
		// saved state, so what it removed and what it added is known: the active tools as they
		// were, whatever the user or another extension changed about them in the meantime.
		const active = pi.getActiveTools();
		const added = new Set(addedTools ?? []);
		const restored = active.filter((name) => !added.has(name));
		for (const { name, index } of removedTools ?? []) {
			if (!restored.includes(name)) {
				restored.splice(Math.min(index, restored.length), 0, name);
			}
		}
		pi.setActiveTools(uniqueToolNames(restored));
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
		handler: (ctx) => togglePlanMode(ctx),
	});

	// Block destructive shell commands in plan mode
	pi.on("tool_call", (event) => {
		if (!planModeEnabled || (event.toolName !== "bash" && event.toolName !== "powershell")) return;

		const line = event.input.command as string;
		const shell = event.toolName === "powershell" ? "powershell" : "bash";
		if (!isSafeCommand(line, shell)) {
			return {
				block: true,
				reason: `Plan mode: command blocked (not allowlisted). Use /plan to disable plan mode first.\nCommand: ${line}`,
			};
		}
	});

	// Filter out stale plan/execution context messages
	pi.on("context", (event) => {
		// In execution mode every execution context but the latest one is stale.
		const lastExecIdx = executionMode ? event.messages.findLastIndex((message) => customTypeOf(message) === EXECUTION_CONTEXT) : -1;

		return {
			messages: event.messages.filter((message, idx) => {
				const customType = customTypeOf(message);
				if (!executionMode && customType === EXECUTION_CONTEXT) return false;
				if (executionMode && customType === EXECUTION_CONTEXT && idx !== lastExecIdx) return false;
				if (planModeEnabled) return true;

				if (customType === MODE_CONTEXT) return false;
				if (message.role !== "user") return true;

				const content = message.content;
				if (typeof content === "string") {
					return !content.includes(MODE_MARKER);
				}
				return !content.some((part) => part.type === "text" && part.text.includes(MODE_MARKER));
			}),
		};
	});

	// Inject plan/execution context before a user prompt. Runs started by custom messages, such as
	// background task notifications, skip it: the context from the last prompt is still in the
	// conversation, and adding it again on every notification would only repeat it.
	pi.on("before_agent_start", (event) => {
		if (event.messageType !== "user") return;

		if (planModeEnabled) {
			return {
				message: {
					customType: MODE_CONTEXT,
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
					customType: EXECUTION_CONTEXT,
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
	pi.on("turn_end", (event, ctx) => {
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
			const lastAssistant = event.messages.findLast(isAssistantMessage);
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
		const lastAssistant = event.messages.findLast(isAssistantMessage);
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
			pi.sendMessage({ customType: EXECUTE_MESSAGE, content: execMessage, display: true }, { triggerTurn: true, deliverAs: "followUp" });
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
		const saved = lastCustomEntry(branch, "plan-mode")?.data as PlanModeState | undefined;

		if (saved) {
			planModeEnabled = saved.enabled ?? planModeEnabled;
			todoItems = (saved.todos ?? []).map((t) => ({ ...t }));
			executionMode = saved.executing ?? executionMode;
		} else if (!wasPlanMode) {
			removedTools = undefined;
			addedTools = undefined;
		}

		// On resume: re-scan messages on the active branch AFTER the last "plan-mode-execute"
		// to rebuild completion state without picking up [DONE:n] from previous plans.
		const isResume = saved !== undefined;
		if (isResume && executionMode && todoItems.length > 0) {
			const executeIndex = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === EXECUTE_MESSAGE);
			const allText = branch
				.slice(executeIndex + 1)
				.flatMap((entry) => (entry.type === "message" && isAssistantMessage(entry.message) ? [getTextContent(entry.message)] : []))
				.join("\n");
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
	pi.on("session_start", (_event, ctx) => {
		restoreState(ctx, true);
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreState(ctx, false);
	});
}
