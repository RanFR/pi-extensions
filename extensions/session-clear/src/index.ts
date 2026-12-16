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
 * `/clear --purge` keeps nothing. After asking, it ends a run in progress and starts a new
 * session in place of this one, as /new does, which inherits the name. The name is on disk at
 * once (see purge.ts), because pi writes no file for a session without messages. The earlier
 * file goes to the trash where the `trash` command exists, and is deleted otherwise.
 *
 * Usage:
 *   /clear            clear the conversation; the session and its name stay
 *   /clear --purge    delete every message and branch for good; a new session starts with the name
 *
 * @module
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { CLEAR_ENTRY_TYPE, type ClearMarker, countConversationMessages, renderClearEntry } from "./marker.ts";
import { type DiscardResult, discardSessionFile, keepName, PURGE_FLAG } from "./purge.ts";

type ThinkingLevel = NonNullable<ExtensionCommandContext["thinkingLevel"]>;

const COMMAND = "clear";
const USAGE = "Usage: /clear [--purge]";
const PURGE_ITEM: AutocompleteItem = {
	value: PURGE_FLAG,
	label: PURGE_FLAG,
	description: "Delete every message and branch of this session for good, keeping only its name",
};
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
const count = (messages: number) => `${messages} ${messages === 1 ? "message" : "messages"}`;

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

/**
 * Records the live model and thinking level on the emptied branch. pi reopens a session with
 * what its branch records, and the branch now starts at the root, where the session began.
 * Without credentials for the model's provider nothing is recorded and the root's entry stands.
 */
async function recordSelection(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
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

/** `/clear`: the conversation leaves the active branch, and stays in the session on a branch of its own. */
async function clear(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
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
	await recordSelection(pi, ctx);
}

const PURGE_TITLE = "Purge this session?";
/**
 * The answers, the safe one first: the dialog starts on its first answer, and the Enter that follows the command out
 * of habit must not delete a session that cannot be brought back. ui.confirm() starts on Yes, so it is not used.
 */
const PURGE_NO = "No";
const PURGE_YES = "Yes, purge it";

/** The question `/clear --purge` asks before anything happens. */
function purgeQuestion(messages: number, name: string | undefined): string {
	const named = name ? `, named "${name}"` : "";
	const opening = count(messages);
	return `${opening[0]?.toUpperCase()}${opening.slice(1)} and every branch of this session are deleted for good, and an empty session starts${named}. pi cannot undo this.`;
}

/** What `/clear --purge` reports once the new session is up. `discarded`: what became of the earlier file; undefined when there was none. */
function purgedMessage(
	messages: number,
	name: string | undefined,
	discarded: DiscardResult | undefined,
	file: string | undefined,
): { text: string; type: "info" | "warning" } {
	const text = `Session purged: ${count(messages)} deleted for good${name ? `, name kept: ${name}` : ""}`;
	if (!discarded) return { text, type: "info" };
	if (discarded.outcome === "trash") return { text: `${text}. The earlier session file is in the trash`, type: "info" };
	if (discarded.outcome === "deleted") return { text: `${text}. The earlier session file was deleted permanently`, type: "info" };
	return {
		text: `${text}. The earlier session file could not be deleted (${discarded.error}): ${file}`,
		type: "warning",
	};
}

/** What `/clear --purge` reports when the new session could not be written: the name lasts for this run, and the earlier file stays. */
function unwrittenMessage(error: string, file: string | undefined): string {
	const kept = file ? ` The earlier session file was kept: ${file}` : "";
	return `Session purged for this run only: the new session file could not be written (${error}).${kept}`;
}

/**
 * `/clear --purge`: nothing is kept. A new session starts in place of this one, with the name,
 * and the earlier session file is gotten rid of once that one is up.
 */
async function purge(ctx: ExtensionCommandContext): Promise<void> {
	// Dormant branches go too, so it is the whole file that says whether there is anything to purge.
	if (countConversationMessages(ctx.sessionManager.getEntries()) === 0) {
		ctx.ui.notify("Session is already empty", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify("Purge needs a confirmation, which this mode cannot ask for", "error");
		return;
	}
	// Asked first, so that a refusal costs nothing: no run is interrupted for it.
	let name = ctx.sessionManager.getSessionName();
	const asked = countConversationMessages(ctx.sessionManager.getEntries());
	const answer = await ctx.ui.select(`${PURGE_TITLE}\n${purgeQuestion(asked, name)}`, [PURGE_NO, PURGE_YES], {
		blockedKind: "permission",
	});
	// Anything but an explicit yes: No, or the dialog dismissed.
	if (answer !== PURGE_YES) {
		ctx.ui.notify("Purge cancelled", "info");
		return;
	}

	if (!ctx.isIdle()) ctx.abort();
	await ctx.waitForIdle();
	// Read after the abort: it ends the run among the entries that get deleted, and a name may have landed meanwhile.
	const messages = countConversationMessages(ctx.sessionManager.getEntries());
	name = ctx.sessionManager.getSessionName() ?? name;
	const file = ctx.sessionManager.getSessionFile();
	let failure: string | undefined;

	const result = await ctx.newSession({
		setup: async (sm) => {
			if (!name) return;
			try {
				await keepName(sm, name);
			} catch (error) {
				// Thrown from here, this would be a fatal error to pi. The name stays in memory for
				// this run, and the earlier file is kept: it is the only place the name is on disk.
				failure = messageOf(error);
				sm.appendSessionInfo(name);
			}
		},
		withSession: async (ctx2) => {
			// The earlier file goes once the new session is up: with the name on disk, or with nothing to keep.
			const discarded = file && !failure ? await discardSessionFile(file) : undefined;
			const notice = failure
				? { text: unwrittenMessage(failure, file), type: "warning" as const }
				: purgedMessage(messages, name, discarded, file);
			ctx2.ui.notify(notice.text, notice.type);
		},
	});
	// Cancelled before anything ran: nothing was written, and this session is unchanged.
	if (result.cancelled) ctx.ui.notify("Purge cancelled: an extension refused the new session", "warning");
}

export default function sessionClearExtension(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(CLEAR_ENTRY_TYPE, renderClearEntry);

	pi.registerCommand(COMMAND, {
		description: "Clear the conversation, keeping this session and its name; --purge deletes it for good",
		getArgumentCompletions: (prefix: string) => (PURGE_FLAG.startsWith(prefix) ? [PURGE_ITEM] : null),
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === PURGE_FLAG) return purge(ctx);
			if (arg) {
				ctx.ui.notify(USAGE, "error");
				return;
			}
			await clear(pi, ctx);
		},
	});
}
