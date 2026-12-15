/**
 * The entry `/clear` leaves at the head of the emptied branch.
 *
 * Navigating the tree writes nothing to the session, so a session reopened without a new
 * entry lands on the last entry of its file: the end of the conversation that was just
 * cleared. The marker is that entry. It also stands in for the cleared conversation in the
 * transcript, with the number of messages kept on the branch beside the new one. Custom
 * entries are never part of the model's context.
 *
 * @module
 */

import type { EntryRenderer, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

/** `customType` of the entry `/clear` appends. */
export const CLEAR_ENTRY_TYPE = "session-clear";

/** What the marker records of the conversation it replaces. */
export interface ClearMarker {
	/** The leaf the session was on before clearing: the cleared conversation ends there, on a branch beside the new one. */
	fromLeafId: string | null;
	/** User and assistant messages on the cleared branch. */
	messages: number;
}

/** User and assistant messages on the branch: the conversation, as opposed to the entries around it. Exported for unit tests. */
export function countConversationMessages(entries: readonly SessionEntry[]): number {
	let count = 0;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role === "user" || entry.message.role === "assistant") count++;
	}
	return count;
}

/** The one line the transcript shows in place of the cleared conversation. */
function markerLine(marker: ClearMarker | undefined, theme: Pick<Theme, "fg">): string {
	const what = marker ? `${marker.messages} ${marker.messages === 1 ? "message" : "messages"}` : "earlier messages";
	return theme.fg("dim", `── cleared: ${what} kept on another branch (/tree to go back) ──`);
}

/** Transcript renderer for the marker. */
export const renderClearEntry: EntryRenderer<ClearMarker> = (entry, _options, theme) => new Text(markerLine(entry.data, theme), 1, 0);
