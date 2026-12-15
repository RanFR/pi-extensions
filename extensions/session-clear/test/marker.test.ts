import type { CustomEntry, EntryRenderOptions, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { CLEAR_ENTRY_TYPE, type ClearMarker, countConversationMessages, renderClearEntry } from "../src/marker.ts";

const OPTIONS = { expanded: false, keyText: () => "", keyHint: () => "" } as unknown as EntryRenderOptions;
/** A theme stub that wraps text in the color it was asked for. */
const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` } as unknown as Theme;

const marker = (data?: ClearMarker): CustomEntry<ClearMarker> => ({
	type: "custom",
	customType: CLEAR_ENTRY_TYPE,
	data,
	id: "m1",
	parentId: "a",
	timestamp: "2026-01-01T00:00:00.000Z",
});

/** The marker as the transcript draws it, one rendered line. */
function line(entry: CustomEntry<ClearMarker>): string {
	const component = renderClearEntry(entry, OPTIONS, theme);
	expect(component, "the marker has a line of its own").toBeInstanceOf(Text);
	return component!.render(200).join("\n");
}

describe("the marker entry", () => {
	it("is a custom entry of its own type", () => {
		expect(CLEAR_ENTRY_TYPE).toBe("session-clear");
	});

	it("counts the conversation: user and assistant messages, not the entries around them", () => {
		const entries = [
			{ type: "model_change" },
			{ type: "thinking_level_change" },
			{ type: "message", message: { role: "system" } },
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant" } },
			{ type: "message", message: { role: "toolResult" } },
			{ type: "message", message: { role: "bashExecution" } },
			{ type: "custom_message" },
			{ type: "custom", customType: CLEAR_ENTRY_TYPE },
		] as unknown as SessionEntry[];
		expect(countConversationMessages(entries)).toBe(2);
		expect(countConversationMessages([])).toBe(0);
	});

	it("says how many messages were kept on the other branch, and how to get there", () => {
		const rendered = line(marker({ fromLeafId: "s2", messages: 4 }));
		expect(rendered).toContain("cleared: 4 messages kept on another branch (/tree to go back)");
		expect(rendered).toContain(`<dim>`);
	});

	it("uses the singular for a single message, and a general wording for a marker without data", () => {
		expect(line(marker({ fromLeafId: "s1", messages: 1 }))).toContain("cleared: 1 message kept on another branch");
		expect(line(marker())).toContain("cleared: earlier messages kept on another branch");
	});
});
