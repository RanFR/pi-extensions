import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import sessionClearExtension from "../src/index.ts";
import { CLEAR_ENTRY_TYPE } from "../src/marker.ts";
import * as purgeModule from "../src/purge.ts";

const USAGE = "Usage:\n  /clear [--purge]";
const refuses = (argument: string) => ({ message: `Unexpected argument "${argument}".\n${USAGE}`, type: "error" });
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
/** The header of the new session ctx.newSession() creates. */
const NEW_HEADER = { type: "session", version: 3, id: "new-session", timestamp: at(3), cwd: "/project" };
const OLD_FILE = "/sessions/old.jsonl";
const NEW_FILE = "/sessions/new.jsonl";

/** A command as the fake pi records it. */
interface CommandDefinition {
	description?: string;
	getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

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
	/** Entries that are not on the active branch, as an earlier /clear leaves them. Default: none. */
	dormant?: SessionEntry[];
	/** The session's file. Default undefined: none, as for `pi --no-session`. */
	file?: string;
	/** The session's name. */
	named?: string;
	/** A name that lands while an aborted run settles. */
	lateName?: string;
	/** Default true: the host can ask. False is print mode. */
	hasUI?: boolean;
	/** What the user does with the confirmation dialog: agrees (default), says no, or dismisses it. */
	answer?: "yes" | "no" | "dismiss";
	/** What ctx.newSession() does: "ok" (default); "cancelled", as when another extension vetoes it. */
	newSession?: "ok" | "cancelled";
	/** The file pi has picked for the new session. Default "/sessions/new.jsonl"; null for one without a file. */
	newFile?: string | null;
	/** What becomes of the name in the new session: "file" (default); "throws". */
	keepName?: "file" | "throws";
	/** What becomes of the earlier file. Default "trash". */
	discard?: "trash" | "deleted" | "kept";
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
	const commands = new Map<string, CommandDefinition>();
	const renderers = new Map<string, unknown>();
	let idle = options.busy !== true;
	let thinkingLevel: string | undefined = options.thinkingLevel === null ? undefined : (options.thinkingLevel ?? "high");
	let editor = options.editor ?? "";
	let attempts = 0;
	let stale = false;
	const names: string[] = options.named ? [options.named] : [];
	const questions: Array<{ title: string; options: string[]; blockedKind?: string }> = [];
	// The new session as ctx.newSession() hands it to setup() and withSession().
	const newSm = {
		getSessionFile: () => (options.newFile === null ? undefined : (options.newFile ?? NEW_FILE)),
		getHeader: () => NEW_HEADER,
		setSessionFile: vi.fn(),
		appendSessionInfo: vi.fn((name: string) => {
			calls.push(`appendSessionInfo:${name}`);
		}),
	};
	const notices2: Array<{ message: string; type?: string }> = [];
	const notify2 = vi.fn((message: string, type?: string) => {
		calls.push(`notify2:${type}`);
		notices2.push({ message, type });
	});
	const ctx2 = { ui: { notify: notify2 } } as unknown as ExtensionCommandContext;
	// Writing the new session's file and getting rid of the earlier one are not this test's to do: both are stood in for.
	const keepName = vi.spyOn(purgeModule, "keepName").mockImplementation(() => {
		calls.push("keepName");
		if (options.keepName === "throws") throw new Error(`EACCES: permission denied, open '${newSm.getSessionFile()}'`);
		return newSm.getSessionFile() ? "file" : "memory";
	});
	// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
	const discard = vi.spyOn(purgeModule, "discardSessionFile").mockImplementation(async (path: string) => {
		calls.push(`discard:${path}`);
		if (options.discard === "kept") return { outcome: "kept", error: "EBUSY: resource busy or locked" };
		return { outcome: options.discard ?? "trash" };
	});
	const newSession = vi.fn(
		async (sessionOptions: { setup?: (sm: unknown) => Promise<void>; withSession?: (replacement: ExtensionCommandContext) => Promise<void> }) => {
			calls.push("newSession");
			if (options.newSession === "cancelled") return { cancelled: true };
			// As pi does it: setup() runs on the new session's manager, and by the time withSession() runs the old ctx is stale.
			await sessionOptions.setup?.(newSm);
			stale = true;
			await sessionOptions.withSession?.(ctx2);
			return { cancelled: false };
		},
	);

	const appendEntry = vi.fn((customType: string, _data: unknown) => {
		calls.push(`appendEntry:${customType}`);
	});
	const setModel = vi.fn((_model: unknown) => {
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
		registerCommand: (name: string, definition: CommandDefinition) => {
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
	const waitForIdle = vi.fn(() => {
		calls.push("waitForIdle");
		idle = true;
		entries.push(...(options.settlesWith ?? []));
		if (options.lateName) names.push(options.lateName);
	});
	const navigateTree = vi.fn((targetId: string, _options: unknown) => {
		attempts++;
		calls.push(`navigateTree:${targetId}`);
		const rejects = options.navigation === "always" || (typeof options.navigation === "number" && attempts <= options.navigation);
		if (rejects) throw new Error(BUSY);
		if (options.navigation === "cancelled") return { cancelled: true };
		if (options.navigationPutsInEditor !== undefined) editor = options.navigationPutsInEditor;
		return { cancelled: false };
	});
	const notify = vi.fn((message: string, type?: string) => {
		// pi's rule: the ctx of a session that has been replaced is stale, and using it throws.
		if (stale) throw new Error("stale ctx");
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
		hasUI: options.hasUI !== false,
		newSession,
		navigateTree,
		sessionManager: {
			getBranch: () => entries,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntries: () => [...entries, ...(options.dormant ?? [])],
			getSessionFile: () => options.file,
			getSessionName: () => names.at(-1),
		},
		ui: {
			notify,
			getEditorText,
			setEditorText,
			select: (title: string, selectOptions: string[], dialogOptions?: { blockedKind?: string }) => {
				calls.push("select");
				questions.push({ title, options: selectOptions, blockedKind: dialogOptions?.blockedKind });
				// As the user would answer: a habitual Enter lands on whatever the dialog starts on.
				if (options.answer === "dismiss") return undefined;
				return options.answer === "no" ? "No" : "Yes, purge it";
			},
		},
	} as unknown as ExtensionCommandContext;

	return {
		ctx,
		calls,
		notices,
		notices2,
		questions,
		commands,
		renderers,
		entries,
		abort,
		waitForIdle,
		newSession,
		newSm,
		keepName,
		discard,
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
	vi.restoreAllMocks();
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
		expect(host.commands.get("clear")?.description).toBe("[--purge] — Empty the conversation; the session and its name stay");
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
		expect(host.notices).toEqual([refuses("everything")]);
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

describe("/clear --purge", () => {
	const PURGED = "Session purged: 4 messages deleted for good";
	const named = (text: string) => `${text}, name kept: Named`;

	it("is the one argument /clear takes, and the editor completes it", async () => {
		const host = setup({ file: OLD_FILE });
		const definition = host.commands.get("clear")!;
		// A completion is what replaces everything typed so far: the flag, a space behind it.
		expect((await Promise.resolve(definition.getArgumentCompletions!("--p")))?.map((item) => item.value)).toEqual(["--purge "]);
		expect(await Promise.resolve(definition.getArgumentCompletions!("--purge extra"))).toBeNull();

		await host.run("--purge");
		expect(host.newSession).toHaveBeenCalledTimes(1);
		for (const [args, notice] of [
			["--purge extra", refuses("extra")],
			["purge", refuses("purge")],
			["--PURGE", { message: `Unknown option "--PURGE".\n${USAGE}`, type: "error" }],
		] as const) {
			// A fresh host each time: the one above belongs to a session that was replaced.
			const refused = setup({ file: OLD_FILE });
			await refused.run(args);
			expect(refused.notices, JSON.stringify(args)).toEqual([notice]);
			expect(refused.newSession, JSON.stringify(args)).not.toHaveBeenCalled();
		}
	});

	it("looks at the whole file: what an earlier /clear left on a branch is purged too", async () => {
		const empty = [modelChange("a", null), thinkingLevelEntry("b", "a", "high")];
		const dormant = setup({ entries: empty, dormant: [user("u1", "b", "First prompt"), assistant("s1", "u1", "First answer")] });
		await dormant.run("--purge");
		expect(dormant.newSession).toHaveBeenCalledTimes(1);

		const nothing = setup({ entries: empty, file: OLD_FILE });
		await nothing.run("--purge");
		expect(nothing.notices).toEqual([{ message: "Session is already empty", type: "info" }]);
		expect(nothing.newSession).not.toHaveBeenCalled();
	});

	it("asks first, saying what goes, and a refusal costs nothing", async () => {
		const host = setup({ file: OLD_FILE, named: "Named", busy: true, answer: "no" });
		await host.run("--purge");
		expect(host.questions).toEqual([
			{
				title: 'Purge this session?\n4 messages and every branch of this session are deleted for good, and an empty session starts, named "Named". pi cannot undo this.',
				options: ["No", "Yes, purge it"],
				blockedKind: "permission",
			},
		]);
		// Not even the run in progress is interrupted for a purge that does not happen.
		expect(host.calls).toEqual(["select", "notify:info"]);
		expect(host.notices).toEqual([{ message: "Purge cancelled", type: "info" }]);
	});

	it("takes a dismissed dialog for a no", async () => {
		const host = setup({ file: OLD_FILE, named: "Named", busy: true, answer: "dismiss" });
		await host.run("--purge");
		expect(host.calls).toEqual(["select", "notify:info"]);
		expect(host.notices).toEqual([{ message: "Purge cancelled", type: "info" }]);
	});

	it("counts what is there, one message included", async () => {
		const host = setup({
			file: OLD_FILE,
			entries: [modelChange("a", null), user("u1", "a", "Only prompt")],
			answer: "no",
		});
		await host.run("--purge");
		expect(host.questions[0]?.title).toContain(
			"1 message and every branch of this session are deleted for good, and an empty session starts. pi cannot undo this.",
		);
	});

	it("does not purge where nothing can ask", async () => {
		const host = setup({ file: OLD_FILE, hasUI: false });
		await host.run("--purge");
		expect(host.notices).toEqual([{ message: "Purge needs a confirmation, which this mode cannot ask for", type: "error" }]);
		expect(host.newSession).not.toHaveBeenCalled();
	});

	it("starts a new session with the name on disk at once, and only then gets rid of the earlier file", async () => {
		const host = setup({ file: OLD_FILE, named: "Named" });
		await host.run("--purge");

		expect(host.calls).toEqual(["select", "waitForIdle", "newSession", "keepName", `discard:${OLD_FILE}`, "notify2:info"]);
		expect(host.keepName).toHaveBeenCalledWith(host.newSm, "Named");
		expect(host.discard).toHaveBeenCalledWith(OLD_FILE);
		// Reported in the new session: the old ctx is stale by then, and using it would have thrown.
		expect(host.notices).toEqual([]);
		expect(host.notices2).toEqual([{ message: `${named(PURGED)}. The earlier session file is in the trash`, type: "info" }]);
	});

	it("interrupts a run in progress once the purge is agreed to, and counts and names what it left", async () => {
		const host = setup({
			file: OLD_FILE,
			busy: true,
			lateName: "Named",
			settlesWith: [user("u3", "s2", "Third prompt"), assistant("s3", "u3", "Cut short", "aborted")],
		});
		await host.run("--purge");

		expect(host.calls.slice(0, 5)).toEqual(["select", "abort", "waitForIdle", "newSession", "keepName"]);
		expect(host.questions[0]?.title).not.toContain("named");
		expect(host.keepName).toHaveBeenCalledWith(host.newSm, "Named");
		expect(host.notices2).toEqual([
			{ message: "Session purged: 6 messages deleted for good, name kept: Named. The earlier session file is in the trash", type: "info" },
		]);
	});

	it("writes no name for a session without one, and says the earlier file is gone for good", async () => {
		const host = setup({ file: OLD_FILE, discard: "deleted" });
		await host.run("--purge");
		expect(host.keepName).not.toHaveBeenCalled();
		expect(host.notices2).toEqual([{ message: `${PURGED}. The earlier session file was deleted permanently`, type: "info" }]);
	});

	it("keeps the name in memory for a session without a file", async () => {
		const host = setup({ named: "Named", newFile: null });
		await host.run("--purge");
		expect(host.keepName).toHaveBeenCalledWith(host.newSm, "Named");
		expect(host.discard).not.toHaveBeenCalled();
		expect(host.notices2).toEqual([{ message: named(PURGED), type: "info" }]);
	});

	it("keeps the earlier file when the new session could not be written, and keeps the name for this run", async () => {
		const host = setup({ file: OLD_FILE, named: "Named", keepName: "throws" });
		await expect(host.run("--purge")).resolves.toBeUndefined();
		expect(host.newSm.appendSessionInfo).toHaveBeenCalledWith("Named");
		expect(host.discard).not.toHaveBeenCalled();
		expect(host.notices2).toEqual([
			{
				message: `Session purged for this run only: the new session file could not be written (EACCES: permission denied, open '${NEW_FILE}'). The earlier session file was kept: ${OLD_FILE}`,
				type: "warning",
			},
		]);
	});

	it("says where the earlier file is when it could not be deleted", async () => {
		const host = setup({ file: OLD_FILE, named: "Named", discard: "kept" });
		await host.run("--purge");
		expect(host.notices2).toEqual([
			{
				message: `${named(PURGED)}. The earlier session file could not be deleted (EBUSY: resource busy or locked): ${OLD_FILE}`,
				type: "warning",
			},
		]);
	});

	it("writes nothing when another extension refuses the new session", async () => {
		const host = setup({ file: OLD_FILE, named: "Named", newSession: "cancelled" });
		await host.run("--purge");
		expect(host.calls).toEqual(["select", "waitForIdle", "newSession", "notify:warning"]);
		expect(host.keepName).not.toHaveBeenCalled();
		expect(host.discard).not.toHaveBeenCalled();
		// This session is unchanged, so its ctx is still the one to talk to.
		expect(host.notices).toEqual([{ message: "Purge cancelled: an extension refused the new session", type: "warning" }]);
	});
});
