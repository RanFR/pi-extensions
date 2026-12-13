/**
 * Handoff extension - transfer context to a new focused session
 *
 * Instead of compacting (which is lossy), handoff extracts what matters
 * for your next task and creates a new session with a generated prompt.
 *
 * Usage:
 *   /handoff now implement this for teams as well
 *   /handoff execute phase one of the plan
 *   /handoff check other places that need this fix
 *
 * The generated prompt appears as a draft in the editor for review/editing.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

/**
 * The transcript may take this share of the model's context window: four characters to a
 * token, a quarter of the window. The rest is left to the goal, the system prompt and the
 * answer. A whole long branch does not fit, and a request that does not fit is refused.
 */
const CONVERSATION_SHARE = 0.25;
const CHARS_PER_TOKEN = 4;
/** Context window assumed for a model that does not declare one. */
const DEFAULT_CONTEXT_WINDOW = 32_000;

/** The most recent part of `text`, cut at a line boundary and introduced by what was cut. */
export function capConversation(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const kept = text.slice(text.length - maxChars);
	const firstLineEnd = kept.indexOf("\n");
	const note = `[… earlier conversation omitted: ${text.length - maxChars} characters cut …]\n`;
	return note + (firstLineEnd === -1 ? kept : kept.slice(firstLineEnd + 1));
}

const SYSTEM_PROMPT = `You are a context transfer assistant. Given a conversation history and the user's goal for a new thread, generate a focused prompt that:

1. Summarizes relevant context from the conversation (decisions made, approaches taken, key findings)
2. Lists any relevant files that were discussed or modified
3. Clearly states the next task based on the user's goal
4. Is self-contained - the new thread should be able to proceed without the old conversation

Format your response as a prompt the user can send to start the new thread. Be concise but include all necessary context. Do not include any preamble like "Here's the prompt" - just output the prompt itself.

Example output format:
## Context
We've been working on X. Key decisions:
- Decision 1
- Decision 2

Files involved:
- path/to/file1.ts
- path/to/file2.ts

## Task
[Clear description of what to do next based on user's goal]`;

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}
	return undefined;
}

// Exported for unit tests.
export function getHandoffMessages(branch: SessionEntry[]): AgentMessage[] {
	let compactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}
	if (compactionIndex < 0) {
		return branch.map(entryToMessage).filter((message) => message !== undefined);
	}

	const compaction = branch[compactionIndex];
	const firstKeptIndex = compaction.type === "compaction" ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId) : -1;
	const compactedBranch = [
		compaction,
		...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
		...branch.slice(compactionIndex + 1),
	];
	return compactedBranch.map(entryToMessage).filter((message) => message !== undefined);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("handoff", {
		description: "Transfer context to a new focused session",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("handoff requires interactive mode", "error");
				return;
			}

			const model = ctx.model;
			if (!model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}

			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /handoff <goal for new thread>", "error");
				return;
			}

			// Gather conversation context from current branch. If the branch was compacted,
			// include the compaction summary plus entries from firstKeptEntryId onward.
			const messages = getHandoffMessages(ctx.sessionManager.getBranch());

			if (messages.length === 0) {
				ctx.ui.notify("No conversation to hand off", "error");
				return;
			}

			// Convert to LLM format and serialize, within what the model's context window holds.
			const llmMessages = convertToLlm(messages);
			const budget = Math.floor((model.contextWindow || DEFAULT_CONTEXT_WINDOW) * CHARS_PER_TOKEN * CONVERSATION_SHARE);
			const conversationText = capConversation(serializeConversation(llmMessages), budget);
			const currentSessionFile = ctx.sessionManager.getSessionFile();

			// Generate the handoff prompt with loader UI
			type Generation = { ok: true; text: string } | { ok: false; cancelled: boolean; error: string };
			const cancelled: Generation = { ok: false, cancelled: true, error: "" };
			const result = await ctx.ui.custom<Generation>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, `Generating handoff prompt...`);
				loader.onAbort = () => done(cancelled);

				// The return type is spelled out: a widened boolean `ok` would not narrow at the call site.
				const doGenerate = async (): Promise<Generation> => {
					const userMessage: Message = {
						role: "user",
						content: [
							{
								type: "text",
								text: `## Conversation History\n\n${conversationText}\n\n## User's Goal for New Thread\n\n${goal}`,
							},
						],
						timestamp: Date.now(),
					};

					const response = await ctx.modelRegistry.complete(
						model,
						{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
						{
							signal: loader.signal,
							cacheRetention: "none",
							sessionId: uuidv7(),
						},
					);

					// pi-ai answers a refused or failed request with stopReason "error" instead of
					// rejecting: the text is empty then, and must not pass for a generated prompt.
					if (response.stopReason === "error") {
						throw new Error(response.errorMessage?.trim() || "the model run ended with an error");
					}
					if (response.stopReason === "aborted") {
						return { ok: false, cancelled: true, error: "" };
					}
					const text = response.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n")
						.trim();
					if (!text) throw new Error("the model returned no text");
					return { ok: true as const, text };
				};

				doGenerate()
					.then(done)
					// Reported to the user below. Raw console output garbles the TUI.
					.catch((err: unknown) => done({ ok: false, cancelled: false, error: err instanceof Error ? err.message : String(err) }));

				return loader;
			});

			// Esc on the loader closes it without done(): that is a cancellation too.
			if (!result || (!result.ok && result.cancelled)) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}
			if (!result.ok) {
				ctx.ui.notify(`Could not generate the handoff prompt: ${result.error}`, "error");
				return;
			}

			// Let user edit the generated prompt
			const editedPrompt = await ctx.ui.editor("Edit handoff prompt", result.text);

			if (editedPrompt === undefined) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}

			// Create new session with parent tracking. Use the replacement-session
			// context for post-switch UI work; the original ctx is stale after a
			// successful session replacement.
			const newSessionResult = await ctx.newSession({
				parentSession: currentSessionFile,
				withSession: async (replacementCtx) => {
					replacementCtx.ui.setEditorText(editedPrompt);
					replacementCtx.ui.notify("Handoff ready. Submit when ready.", "info");
				},
			});

			if (newSessionResult.cancelled) {
				ctx.ui.notify("New session cancelled", "info");
			}
		},
	});
}
