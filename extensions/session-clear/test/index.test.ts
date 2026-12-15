import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import sessionClearExtension from "../src/index.ts";
import { CLEAR_ENTRY_TYPE } from "../src/marker.ts";

const USAGE = "Usage: /clear";
const CLEARED = "Session cleared. The earlier conversation stays in this session: /tree goes back to it";
const QUEUED = `${CLEARED}. Queued messages are still pending and go out with the next prompt`;
/** Of src/index.ts. */
const NAVIGATION_ATTEMPTS = 5;
const NAVIGATION_RETRY_MS = 100;
/** pi's wording when the navigation is attempted while a response is still active. */
const BUSY = "Wait for the current response to finish before navigating the session tree.";

const MODEL = {
	id: "main-1",
	provider: "test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};
/** pi's own default (src/index.ts): the level a session starts from when nothing else names one. */
const PI_DEFAULT_LEVEL = "medium";

const at = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;

function modelChange(id: string, parentId: string | null): SessionEntry {
	return { type: "model_change", id, parentId, timestamp: at(0), provider: MODEL.provider, modelId: MODEL.id } as SessionEntry;
}

function thinkingLevelEntry(id: string, parentId: string | null, level: string): SessionEntry {
	return { type: "thinking_level_change", id, parentId, timestamp: at(0), thinkingLevel: level } as SessionEntry;
}

function user(id: string, parentId: string, text: string): SessionEntry {
	return { type: "message", id, parentId, timestamp: at(1), message: { role: "user", content: text, timestamp: 1 } } as SessionEntry;
}

function assistant(id: string, parentId: string, text: string, stopReason = "stop"): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: at(2),
		message: { role: "assistant", content: [{ type: "text", text }], provider: MODEL.provider, model: MODEL.id, stopReason, timestamp: 2 },
	} as SessionEntry;
}

/** A session as pi writes it: the root model change, the thinking level, then two turns. Its leaf is `s2`. */
function conversation(): SessionEntry[] {
	return [
		modelChange("a", null),
		thinkingLevelEntry("b", "a", "high"),
		user("u1", "b", "First prompt"),
		assistant("s1", "u1", "First answer"),
		user("u2", "s1", "Second prompt"),
		assistant("s2", "u2", "Second answer"),
	];
}

interface HostOptions {
	entries?: SessionEntry[];
	/** Default "tui". */
	mode?: ExtensionCommandContext["mode"];
	/** The session's model: the default one, or null for none selected. */
	model?: Record<string, unknown> | null;
	/** The session's thinking level. Default "high"; null for none. */
	thinkingLevel?: string | null;
	/** Default false: the session is idle. */
	busy?: boolean;
	/** Default false: no message is queued. */
	pending?: boolean;
	/** What the editor holds when /clear runs. Default "". */
	editor?: string;
	/**
	 * What ctx.navigateTree() does. "ok" (default); "cancelled", as when another extension vetoes
	 * it; "always", rejecting every attempt; a number, the attempts that reject before one goes through.
	 */
	navigation?: "ok" | "cancelled" | "always" | number;
	/** What settling the aborted run adds to the branch. */
	settlesWith?: SessionEntry[];
	/** What the host puts into the editor when it navigates, as the TUI does for a session that starts with a user message. */
	navigationPutsInEditor?: string;
	/** What pi.setModel() answers: true (default); false, for a provider without credentials; "throws". */
	setModel?: boolean | "throws";
	/** The `defaultThinkingLevel` of settings.json, which pi's setModel() applies. Default: none. */
	defaultLevel?: string;
}

/**
 * A host that records, in order, everything the extension does, and lets the test say how each
 * call answers.
 */
function setup(options: HostOptions = {}) {
	// The command waits between its attempts at the navigation; the test turns the clock.
	vi.useFakeTimers();
	const entries = options.entries ?? conversation();
	const calls: string[] = [];
	const notices: Array<{ message: string; type?: string }> = [];
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
	const renderers = new Map<string, unknown>();
	let idle = options.busy !== true;
	let thinkingLevel: string | undefined = options.thinkingLevel === null ? undefined : (options.thinkingLevel ?? "high");
	let editor = options.editor ?? "";
	let attempts = 0;

	const appendEntry = vi.fn((customType: string, _data: unknown) => {
		calls.push(`appendEntry:${customType}`);
	});
	const setModel = vi.fn(async (_model: unknown) => {
		calls.push("setModel");
		if (options.setModel === "throws") throw new Error(`No API key for ${MODEL.provider}/${MODEL.id}`);
		// As pi applies it: the default level when the settings name one, else the session keeps its own.
		thinkingLevel = options.defaultLevel ?? thinkingLevel;
		return options.setModel !== false;
	});
	// As pi records it: only a level that changes the session's is written to the branch.
	const setThinkingLevel = vi.fn((level: string) => {
		if (level === thinkingLevel) return;
		calls.push(`setThinkingLevel:${level}`);
		thinkingLevel = level;
	});
	const api = {
		registerCommand: (
			name: string,
			definition: { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) => {
			commands.set(name, definition);
		},
		registerEntryRenderer: (customType: string, renderer: unknown) => {
			renderers.set(customType, renderer);
		},
		appendEntry,
		setModel,
		setThinkingLevel,
		getSettings: () => (options.defaultLevel ? { defaultThinkingLevel: options.defaultLevel } : {}),
	} as unknown as ExtensionAPI;
	sessionClearExtension(api);

	const abort = vi.fn(() => {
		calls.push("abort");
	});
	const waitForIdle = vi.fn(async () => {
		calls.push("waitForIdle");
		idle = true;
		entries.push(...(options.settlesWith ?? []));
	});
	const navigateTree = vi.fn(async (targetId: string, _options: unknown) => {
		attempts++;
		calls.push(`navigateTree:${targetId}`);
		const rejects = options.navigation === "always" || (typeof options.navigation === "number" && attempts <= options.navigation);
		if (rejects) throw new Error(BUSY);
		if (options.navigation === "cancelled") return { cancelled: true };
		if (options.navigationPutsInEditor !== undefined) editor = options.navigationPutsInEditor;
		return { cancelled: false };
	});
	const notify = vi.fn((message: string, type?: string) => {
		calls.push(`notify:${type}`);
		notices.push({ message, type });
	});
	const getEditorText = vi.fn(() => {
		calls.push("getEditorText");
		return editor;
	});
	const setEditorText = vi.fn((text: string) => {
		calls.push("setEditorText");
		editor = text;
	});
	const ctx = {
		mode: options.mode ?? "tui",
		get model() {
			return options.model === null ? undefined : (options.model ?? MODEL);
		},
		get thinkingLevel() {
			return thinkingLevel;
		},
		isIdle: () => idle,
		abort,
		waitForIdle,
		hasPendingMessages: () => options.pending === true,
		navigateTree,
		sessionManager: { getBranch: () => entries, getLeafId: () => entries.at(-1)?.id ?? null },
		ui: { notify, getEditorText, setEditorText },
	} as unknown as ExtensionCommandContext;

	return {
		ctx,
		calls,
		notices,
		commands,
		renderers,
		entries,
		abort,
		waitForIdle,
		navigateTree,
		appendEntry,
		setModel,
		setThinkingLevel,
		notify,
		setEditorText,
		getEditorText,
		get editor() {
			return editor;
		},
		run: (args = "") => commands.get("clear")!.handler(args, ctx),
		/** Lets the command run to its next await. */
		settled: async () => {
			for (let hop = 0; hop < 20; hop++) await Promise.resolve();
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

/** A clear that goes through, as the calls it makes in order: the session's level is "high" and the settings name no default. */
const CLEARED_CALLS = [
	"getEditorText",
	"navigateTree:a",
	"getEditorText",
	"notify:info",
	`appendEntry:${CLEAR_ENTRY_TYPE}`,
	"setModel",
	`setThinkingLevel:${PI_DEFAULT_LEVEL}`,
	"setThinkingLevel:high",
];

describe("registration", () => {
	it("registers /clear with a renderer for its marker, and nothing else", () => {
		const host = setup();
		expect([...host.commands.keys()]).toEqual(["clear"]);
		expect(host.commands.get("clear")?.description).toBe("Clear the conversation and free the context, keeping this session and its name");
		expect([...host.renderers.keys()]).toEqual([CLEAR_ENTRY_TYPE]);
	});
});

describe("/clear", () => {
	it("moves the leaf to the root of the active branch, leaves a marker, and says where the conversation went", async () => {
		const host = setup();
		await host.run();

		// No options: no summary of the branch it leaves, no label.
		expect(host.navigateTree).toHaveBeenCalledTimes(1);
		expect(host.navigateTree.mock.calls[0]).toHaveLength(1);
		expect(host.navigateTree.mock.calls[0]?.[0]).toBe("a");
		expect(host.appendEntry).toHaveBeenCalledWith(CLEAR_ENTRY_TYPE, { fromLeafId: "s2", messages: 4 });
		expect(host.notices).toEqual([{ message: CLEARED, type: "info" }]);
		expect(host.calls).toEqual(["waitForIdle", ...CLEARED_CALLS]);
	});

	it("aborts a response in progress first, and clears what is left when it has settled", async () => {
		const host = setup({
			busy: true,
			settlesWith: [user("u3", "s2", "Third prompt"), assistant("s3", "u3", "Third answer, cut short", "aborted")],
		});
		await host.run();

		expect(host.calls.slice(0, 4)).toEqual(["abort", "waitForIdle", "getEditorText", "navigateTree:a"]);
		// Read after the abort: the branch it leaves ends at the aborted answer and counts it.
		expect(host.appendEntry).toHaveBeenCalledWith(CLEAR_ENTRY_TYPE, { fromLeafId: "s3", messages: 6 });
		expect(host.notices.at(-1)).toEqual({ message: CLEARED, type: "info" });
	});

	it("does not abort an idle session", async () => {
		const host = setup();
		await host.run();
		expect(host.abort).not.toHaveBeenCalled();
		expect(host.calls[0]).toBe("waitForIdle");
	});

	it("keeps what is in the editor", async () => {
		const host = setup({ editor: "a prompt being written" });
		await host.run();
		expect(host.editor).toBe("a prompt being written");
		expect(host.setEditorText).not.toHaveBeenCalled();
	});

	it("restores the editor when the navigation puts the first prompt back into it", async () => {
		const host = setup({ editor: "", navigationPutsInEditor: "First prompt" });
		await host.run();
		expect(host.setEditorText).toHaveBeenCalledTimes(1);
		expect(host.setEditorText).toHaveBeenCalledWith("");
		expect(host.editor).toBe("");
	});

	it("leaves the editor alone outside the TUI", async () => {
		const host = setup({ mode: "rpc", navigationPutsInEditor: "First prompt" });
		await host.run();
		expect(host.getEditorText).not.toHaveBeenCalled();
		expect(host.setEditorText).not.toHaveBeenCalled();
		expect(host.appendEntry).toHaveBeenCalledTimes(1);
	});

	it("says when messages are still queued, now that the run they were queued for is over", async () => {
		const host = setup({ busy: true, pending: true });
		await host.run();
		expect(host.notices.at(-1)).toEqual({ message: QUEUED, type: "info" });
	});

	it("answers an empty session with a notice, and nothing else", async () => {
		for (const entries of [[], [modelChange("a", null), thinkingLevelEntry("b", "a", "high")]]) {
			const host = setup({ entries });
			await host.run();
			expect(host.notices).toEqual([{ message: "Session is already empty", type: "info" }]);
			// The notice is all it does: no abort, no navigation, nothing written.
			expect(host.calls).toEqual(["notify:info"]);
		}
	});

	it("refuses arguments", async () => {
		const host = setup();
		await host.run("everything");
		expect(host.notices).toEqual([{ message: USAGE, type: "error" }]);
		expect(host.calls).toEqual(["notify:error"]);
	});
});

describe("when the navigation does not go through", () => {
	it("stops when another extension cancels it, and writes nothing", async () => {
		const host = setup({ navigation: "cancelled", navigationPutsInEditor: "First prompt" });
		await host.run();
		expect(host.notices).toEqual([{ message: "Clear cancelled", type: "warning" }]);
		expect(host.calls).toEqual(["waitForIdle", "getEditorText", "navigateTree:a", "notify:warning"]);
	});

	it("tries again while pi still reports activity, and clears once an attempt goes through", async () => {
		const host = setup({ navigation: 2 });
		const run = host.run();
		await host.settled();
		expect(host.navigateTree).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(NAVIGATION_RETRY_MS - 1);
		expect(host.navigateTree).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		await host.settled();
		expect(host.navigateTree).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(NAVIGATION_RETRY_MS);
		await run;
		expect(host.navigateTree).toHaveBeenCalledTimes(3);
		expect(host.appendEntry).toHaveBeenCalledTimes(1);
		expect(host.notices.at(-1)).toEqual({ message: CLEARED, type: "info" });
	});

	it("gives up after a bounded number of attempts, says why, and leaves the session as it was", async () => {
		const host = setup({ navigation: "always" });
		const run = host.run();
		await vi.advanceTimersByTimeAsync(NAVIGATION_RETRY_MS * NAVIGATION_ATTEMPTS);
		await run;
		expect(host.navigateTree).toHaveBeenCalledTimes(NAVIGATION_ATTEMPTS);
		expect(host.notices).toEqual([{ message: `Could not clear the session: ${BUSY}`, type: "warning" }]);
		expect(host.appendEntry).not.toHaveBeenCalled();
		expect(host.setModel).not.toHaveBeenCalled();
		expect(host.setEditorText).not.toHaveBeenCalled();
	});
});

describe("what the emptied branch records", () => {
	/** The levels the command wrote to the branch, in order; pi's setThinkingLevel() records only a change. */
	const recorded = (host: ReturnType<typeof setup>) =>
		host.calls.flatMap((call) => (call.startsWith("setThinkingLevel:") ? [call.slice("setThinkingLevel:".length)] : []));

	it("records the session's model, and a thinking level that a reopened session would otherwise lose", async () => {
		// Nothing names a default, so nothing moves the session's "high"; on its own, a reopened session would start at pi's.
		const host = setup({ thinkingLevel: "high" });
		await host.run();
		expect(host.setModel.mock.calls[0]?.[0]).toMatchObject({ provider: "test", id: "main-1" });
		expect(recorded(host)).toEqual([PI_DEFAULT_LEVEL, "high"]);
		expect(host.ctx.thinkingLevel).toBe("high");
	});

	it("records no thinking level that is the one a session starts from anyway", async () => {
		const host = setup({ thinkingLevel: PI_DEFAULT_LEVEL });
		await host.run();
		expect(host.setModel).toHaveBeenCalledTimes(1);
		expect(recorded(host)).toEqual([]);
	});

	it("records the session's level once, when the settings' default moved it", async () => {
		const host = setup({ thinkingLevel: "high", defaultLevel: "low" });
		await host.run();
		expect(recorded(host)).toEqual(["high"]);
		expect(host.ctx.thinkingLevel).toBe("high");
	});

	it("takes the default from the settings when they name one", async () => {
		const host = setup({ thinkingLevel: "low", defaultLevel: "low" });
		await host.run();
		expect(recorded(host)).toEqual([]);
	});

	it("still records the level when the model's provider has no credentials", async () => {
		const host = setup({ setModel: false });
		await host.run();
		expect(recorded(host)).toEqual([PI_DEFAULT_LEVEL, "high"]);
		expect(host.ctx.thinkingLevel).toBe("high");
		expect(host.notices).toEqual([{ message: CLEARED, type: "info" }]);
	});

	it("keeps going when recording the model throws", async () => {
		const host = setup({ setModel: "throws" });
		await expect(host.run()).resolves.toBeUndefined();
		expect(recorded(host)).toEqual([PI_DEFAULT_LEVEL, "high"]);
		expect(host.appendEntry).toHaveBeenCalledTimes(1);
		expect(host.notices).toEqual([{ message: CLEARED, type: "info" }]);
	});

	it("records nothing when no model is selected", async () => {
		const host = setup({ model: null });
		await host.run();
		expect(host.setModel).not.toHaveBeenCalled();
		expect(host.setThinkingLevel).not.toHaveBeenCalled();
		expect(host.appendEntry).toHaveBeenCalledTimes(1);
	});

	it("records no thinking level when the session has none", async () => {
		const host = setup({ thinkingLevel: null });
		await host.run();
		expect(host.setModel).toHaveBeenCalledTimes(1);
		expect(host.setThinkingLevel).not.toHaveBeenCalled();
	});
});
