/**
 * session-clear: `/clear` empties the conversation and keeps the session.
 *
 * A session is an append-only tree, and what the model and the transcript see is the path
 * from the leaf to the root. `/clear` moves the leaf back to the root of the active branch:
 * the conversation drops out of the context and off the screen at once, and the session keeps
 * its file, its id and its name (a name is read from the whole file). Nothing is deleted. The
 * cleared conversation stays in the file as a branch beside the new one, and /tree goes back
 * to it.
 *
 * That is the navigation /tree makes when an entry at the start of the session is chosen, with
 * three things added:
 *   - the wait for the session to be idle, since commands run at once, in the middle of a
 *     response too, and the navigation rejects while one is active;
 *   - a marker entry, because a navigation writes nothing and a session reopened without a new
 *     entry lands on the last one in its file, the end of the cleared conversation;
 *   - the model and the thinking level, recorded on the emptied branch: pi reopens a session
 *     with what its branch records, and a branch that records no thinking level starts from
 *     the default.
 *
 * What is counted over the whole file still includes the cleared branch: the statistics of
 * /session, the preview of /resume, the HTML export and /share. /export to .jsonl and /clone
 * take the active path only.
 *
 * Usage:
 *   /clear   clear the conversation; the session and its name stay
 *
 * @module
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CLEAR_ENTRY_TYPE, type ClearMarker, countConversationMessages, renderClearEntry } from "./marker.ts";

type ThinkingLevel = NonNullable<ExtensionCommandContext["thinkingLevel"]>;

const COMMAND = "clear";
const USAGE = "Usage: /clear";
/**
 * pi's DEFAULT_THINKING_LEVEL (core/defaults.ts), which the package does not export: the level a
 * session starts with when neither its branch nor the settings name one. The integration test
 * fails when a pi release changes it.
 */
const PI_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
/**
 * Attempts at the navigation before the command gives up. pi rejects it while a run or a
 * compaction counts as active, which can be the case for a moment after the abort settles.
 */
const NAVIGATION_ATTEMPTS = 5;
const NAVIGATION_RETRY_MS = 100;

/** Resolves after `ms`. The timer does not keep pi alive on its own: it only ever bounds a wait. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		// `unref` is Node's; a runtime without it simply keeps the timer.
		timer.unref?.();
	});
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What `/clear` reports once the leaf is back at the root. `pending`: messages are queued, and they go out with the next prompt. */
function clearedMessage(pending: boolean): string {
	const text = "Session cleared. The earlier conversation stays in this session: /tree goes back to it";
	return pending ? `${text}. Queued messages are still pending and go out with the next prompt` : text;
}

/** `ctx.navigateTree`, tried again while pi still counts a run or a compaction as active. */
async function navigateToRoot(ctx: ExtensionCommandContext, rootId: string): Promise<{ cancelled: boolean; error?: string }> {
	let failure: unknown;
	for (let attempt = 1; attempt <= NAVIGATION_ATTEMPTS; attempt++) {
		try {
			return await ctx.navigateTree(rootId);
		} catch (error) {
			failure = error;
			if (attempt < NAVIGATION_ATTEMPTS) await sleep(NAVIGATION_RETRY_MS);
		}
	}
	return { cancelled: true, error: messageOf(failure) };
}

/** The thinking level pi starts a session on whose branch records none: the settings' default, else pi's own. */
function levelWithoutRecord(pi: ExtensionAPI): ThinkingLevel {
	return pi.getSettings().defaultThinkingLevel ?? PI_DEFAULT_THINKING_LEVEL;
}

export default function sessionClearExtension(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(CLEAR_ENTRY_TYPE, renderClearEntry);

	/**
	 * Records the live model and thinking level on the emptied branch. pi reopens a session
	 * with what its branch records, and the branch now starts at the root, where the session
	 * began. Without credentials for the model's provider nothing is recorded and the root's
	 * entry stands.
	 */
	async function recordSelection(ctx: ExtensionCommandContext): Promise<void> {
		// Read first: setModel() applies a default thinking level when the settings name one, and the getter follows.
		const { model } = ctx;
		const level = ctx.thinkingLevel;
		if (!model) return;
		try {
			await pi.setModel(model);
		} catch {
			// The session runs on with its model either way; there is nobody to report this to.
		}
		if (!level) return;
		// The session's level goes back on top. setThinkingLevel() records a level only when it
		// changes the session's, so this is what records it when setModel() applied another one.
		const moved = ctx.thinkingLevel !== level;
		pi.setThinkingLevel(level);
		if (moved || level === levelWithoutRecord(pi)) return;
		// Nothing records the level, and a session reopened without a record starts from the
		// default. The default goes in first, so that the session's level is a change and is recorded.
		pi.setThinkingLevel(levelWithoutRecord(pi));
		pi.setThinkingLevel(level);
	}

	pi.registerCommand(COMMAND, {
		description: "Clear the conversation and free the context, keeping this session and its name",
		handler: async (args, ctx) => {
			if (args.trim()) {
				ctx.ui.notify(USAGE, "error");
				return;
			}
			if (countConversationMessages(ctx.sessionManager.getBranch()) === 0) {
				ctx.ui.notify("Session is already empty", "info");
				return;
			}

			// Commands run at once, in the middle of a response too, and the navigation rejects while one is active.
			if (!ctx.isIdle()) ctx.abort();
			await ctx.waitForIdle();
			const pending = ctx.hasPendingMessages();
			// Read after the abort: it ends the run on the branch that gets cleared, and it puts the
			// messages queued for that run back into the editor.
			const branch = ctx.sessionManager.getBranch();
			const marker: ClearMarker = { fromLeafId: ctx.sessionManager.getLeafId(), messages: countConversationMessages(branch) };
			const draft = ctx.mode === "tui" ? ctx.ui.getEditorText() : undefined;

			const result = await navigateToRoot(ctx, branch[0].id);
			if (result.cancelled) {
				ctx.ui.notify(result.error ? `Could not clear the session: ${result.error}` : "Clear cancelled", "warning");
				return;
			}
			// A session that starts with a user message has that prompt put back into the editor by the navigation.
			if (draft !== undefined && ctx.ui.getEditorText() !== draft) ctx.ui.setEditorText(draft);

			ctx.ui.notify(clearedMessage(pending), "info");
			// The marker goes in before anything else: a reopened session starts at the last entry of its file, and the marker is what keeps it cleared.
			pi.appendEntry(CLEAR_ENTRY_TYPE, marker);
			await recordSelection(ctx);
		},
	});
}
