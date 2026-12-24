import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, initTheme, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import sessionNameExtension, { hasUserPrompt, readSettings, resetProcessState, userPromptTexts } from "../src/index.ts";

// BorderedLoader renders key hints through pi's global theme.
initTheme();

const LONG_PROMPT = "I keep getting an error when I open the settings page, Firefox only. Find the cause, fix it, add a test.";
const USAGE = "Usage:\n  /session-name\n  /session-name off\n  /session-name on";
/** Of src/index.ts: the answer goes out first, the request for the name this much later. */
const HEAD_START_MS = 1_000;
/** The model call gives up after this long (src/naming.ts). */
const CALL_TIMEOUT_MS = 20_000;

type Event = Record<string, unknown>;
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void>;
/** A request for a name as the model registry received it, waiting for the test to answer it. */
interface PendingRequest {
	model: string;
	context: { systemPrompt?: string; messages: unknown[] };
	options: Record<string, unknown>;
	settle: (response: AssistantMessage) => void;
	fail: (error: unknown) => void;
}

const MODEL = {
	id: "main-1",
	provider: "test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};
const TITLER = { ...MODEL, id: "titler-1" };

const SPEND: Usage = {
	input: 120,
	output: 6,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 126,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** What pi-ai answers: `text` as a finished answer, or what `overrides` says (a stop reason, an error). */
function answer(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "main-1",
		usage: SPEND,
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function userEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	} as SessionEntry;
}

function assistantEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:01.000Z",
		message: { role: "assistant", content: [{ type: "text", text }], timestamp: 2 },
	} as SessionEntry;
}

interface HostOptions {
	entries?: SessionEntry[];
	settings?: Record<string, unknown>;
	named?: string;
	/** Default true: a session with a file. False is `pi --no-session`. */
	persisted?: boolean;
	/** The session's model: the default one, what a test gives, or null for none selected. */
	model?: Record<string, unknown> | null;
	/** Default true: the model of `sessionName.model` has credentials. */
	signedIn?: boolean;
	/** "loader" (default): ui.custom() runs the component the way the TUI does. "no-loader": it returns nothing, as RPC does. */
	ui?: "loader" | "no-loader";
}

/**
 * A host that records what the extension does and lets the test answer each request for a
 * name, the way the model would.
 */
function setup(options: HostOptions = {}) {
	// The extension waits with timers (the head start, the grace at shutdown); the test turns the clock.
	vi.useFakeTimers();
	const handlers = new Map<string, (event: Event, ctx: ExtensionContext) => unknown>();
	type Completion = { value: string; label?: string; description?: string };
	type Completions = (prefix: string) => Completion[] | Promise<Completion[]> | null;
	const commands = new Map<string, { handler: CommandHandler; getArgumentCompletions?: Completions }>();
	const names: string[] = options.named ? [options.named] : [];
	const usage: unknown[] = [];
	const notify = vi.fn();
	const requests: PendingRequest[] = [];
	const entries: SessionEntry[] = options.entries ?? [];

	const api = {
		on: (type: string, handler: (event: Event, ctx: ExtensionContext) => unknown) => {
			handlers.set(type, handler);
		},
		registerCommand: (name: string, definition: { handler: CommandHandler; getArgumentCompletions?: Completions }) => {
			commands.set(name, definition);
		},
		getSettings: () => ({ ...options.settings }),
		getSessionName: () => names.at(-1),
		setSessionName: (name: string) => {
			names.push(name);
		},
		appendUsage: (record: unknown) => {
			usage.push(record);
		},
	} as unknown as ExtensionAPI;
	sessionNameExtension(api);

	/** The component the loader factory last returned: its handleInput is the keyboard's way in. */
	let loader: { handleInput(data: string): void } | undefined;
	const custom = vi.fn(
		async (factory: (...args: unknown[]) => { handleInput(data: string): void }) =>
			new Promise((resolve) => {
				// The loader animates through requestRender and reads the terminal size.
				const tui = new Proxy(
					{ terminal: { rows: 24, columns: 80 } },
					{ get: (target, key) => (key in target ? target[key as keyof typeof target] : () => {}) },
				);
				const component = factory(tui, { fg: (_color: string, text: string) => text }, null, (value: unknown) => {
					component.dispose?.();
					resolve(value);
				}) as { handleInput(data: string): void; dispose?: () => void };
				loader = component;
			}),
	);
	const find = vi.fn((provider: string, id: string) => (provider === "test" && id === TITLER.id ? TITLER : undefined));
	const ctx = {
		mode: "tui",
		// What pi sets for the terminal UI; without it a command reports on stderr instead.
		hasUI: true,
		model: options.model === null ? undefined : (options.model ?? MODEL),
		modelRegistry: {
			streamSimple: (
				model: { id: string },
				context: PendingRequest["context"],
				streamOptions: Record<string, unknown> & { signal?: AbortSignal },
			) => {
				let settle!: PendingRequest["settle"];
				let fail!: PendingRequest["fail"];
				const result = new Promise<AssistantMessage>((resolve, reject) => {
					settle = resolve;
					fail = reject;
				});
				// Like a provider, the request ends when its signal aborts.
				streamOptions.signal?.addEventListener("abort", () => fail(streamOptions.signal?.reason), { once: true });
				requests.push({ model: model.id, context, options: streamOptions, settle, fail });
				return { result: () => result };
			},
			find,
			hasConfiguredAuth: (model: { id: string }) => options.signedIn !== false || model.id !== TITLER.id,
		},
		sessionManager: {
			getSessionFile: () => (options.persisted === false ? undefined : "/sessions/current.jsonl"),
			getBranch: () => entries,
		},
		ui: { notify, custom: options.ui === "no-loader" ? vi.fn(async () => undefined) : custom },
	} as unknown as ExtensionContext;

	const host = {
		ctx,
		requests,
		/** The signal the extension handed the registry for `request`. */
		signal: (request: PendingRequest) => request.options.signal as AbortSignal,
		/** The registry's find, as this host stubbed it. */
		find: find as unknown as () => unknown,
		names,
		usage,
		notify,
		custom,
		commands,
		/** The component of the last request under a loader. */
		get loader() {
			return loader;
		},
		/** A prompt reaching the extension the way pi delivers it: before the message is in the session. Returns at once. */
		startPrompt: (text: string) => {
			void handlers.get("before_agent_start")!({ type: "before_agent_start", messageType: "user", prompt: text, images: undefined }, ctx);
		},
		/** `startPrompt`, then the clock turned past the head start: the request for the name has gone out. */
		prompt: async (text: string) => {
			host.startPrompt(text);
			await vi.advanceTimersByTimeAsync(HEAD_START_MS);
			await host.settled();
		},
		/** A run that an extension started with a custom message. */
		customRun: () =>
			handlers.get("before_agent_start")!(
				{ type: "before_agent_start", messageType: "custom", message: { role: "custom", customType: "x" } },
				ctx,
			),
		/** pi saving the prompt, as it does right after before_agent_start. */
		recordPrompt: (text: string) => {
			entries.push(userEntry(`u${entries.length}`, null, text));
		},
		shutdown: () => handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, ctx),
		run: (args = "", commandCtx = ctx) => commands.get("session-name")!.handler(args, commandCtx),
		/** Lets every promise chain the extension started run to its next await. */
		settled: async () => {
			for (let hop = 0; hop < 40; hop++) await Promise.resolve();
		},
	};
	return host;
}

afterEach(() => {
	vi.useRealTimers();
	// The off switch and the noticed timeout are module level, and would outlive their test.
	resetProcessState();
});

/** AbortSignal.timeout, built on the timers the test clock turns. */
function fakeDeadline() {
	return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
		return controller.signal;
	});
}

describe("automatic naming", () => {
	it("asks the model for a name beside the first prompt, and sets it when the answer comes", async () => {
		const host = setup();
		await host.prompt(LONG_PROMPT);
		await host.settled();

		// The answer is not held up: nothing is set until the model has answered.
		expect(host.names).toEqual([]);
		expect(host.requests).toHaveLength(1);
		const [request] = host.requests;
		expect(request!.model).toBe("main-1");
		expect(request!.context.systemPrompt).toContain("from the first prompt");
		expect(JSON.stringify(request!.context.messages)).toContain(LONG_PROMPT);
		// Apart from the conversation: no thinking where the model can do without, a fresh
		// session id, no cache retention, a bounded answer.
		expect(request!.options).toMatchObject({ cacheRetention: "none", maxTokens: 1024, sessionId: expect.any(String) });
		expect(request!.options.reasoning).toBeUndefined();
		expect(host.signal(request!)).toBeInstanceOf(AbortSignal);

		request!.settle(answer("Fix settings page crash"));
		await host.settled();
		expect(host.names).toEqual(["Fix settings page crash"]);
		expect(host.notify).toHaveBeenCalledWith("Session named: Fix settings page crash", "info");
		expect(host.notify).toHaveBeenCalledTimes(1);
		expect(host.usage).toEqual([{ kind: "session-name", provider: "test", model: "main-1", usage: SPEND }]);
	});

	it("asks for thinking only of a model that cannot switch it off: its lowest level", async () => {
		const plain = setup();
		await plain.prompt(LONG_PROMPT);
		await plain.settled();
		expect(plain.requests[0]!.options.reasoning).toBeUndefined();

		const alwaysThinking = setup({ model: { ...MODEL, id: "reasoner", reasoning: true, thinkingLevelMap: { off: null, low: "low" } } });
		await alwaysThinking.prompt(LONG_PROMPT);
		await alwaysThinking.settled();
		expect(alwaysThinking.requests[0]!.options.reasoning).toBe("minimal");
	});

	it("lets the answer go out first: the request for the name follows only after a head start", async () => {
		const host = setup();
		host.startPrompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests).toEqual([]);
		await vi.advanceTimersByTimeAsync(HEAD_START_MS - 1);
		expect(host.requests).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await host.settled();
		expect(host.requests).toHaveLength(1);
	});

	it("sends the request for the name at once when the session shuts down: the answer is over by then", async () => {
		const host = setup();
		host.startPrompt(LONG_PROMPT);
		const shutdown = host.shutdown();
		await host.settled();
		expect(host.requests).toHaveLength(1);
		host.requests[0]!.settle(answer("A late title"));
		await shutdown;
		expect(host.names).toEqual(["A late title"]);
	});

	it("uses a prompt short enough to be a name as the name, without a request", async () => {
		const host = setup();
		await host.prompt("  fix the login bug  ");
		await host.settled();
		expect(host.names).toEqual(["fix the login bug"]);
		expect(host.requests).toEqual([]);
		expect(host.notify).not.toHaveBeenCalled();
	});

	it("leaves a session alone that has a name already", async () => {
		const host = setup({ named: "Chosen by hand" });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests).toEqual([]);
		expect(host.names).toEqual(["Chosen by hand"]);
	});

	it("leaves a session alone that holds a user prompt already: resumed, forked, continued", async () => {
		const host = setup({ entries: [userEntry("u0", null, "the first prompt, sent before this extension was here")] });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests).toEqual([]);
		expect(host.names).toEqual([]);
	});

	it("leaves an in-memory session alone: it is never listed", async () => {
		const host = setup({ persisted: false });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests).toEqual([]);
	});

	it("leaves alone a run that an extension started, and a prompt without text", async () => {
		const host = setup();
		void host.customRun();
		await host.prompt("   ");
		await host.settled();
		expect(host.requests).toEqual([]);
		expect(host.names).toEqual([]);
	});

	it("leaves every session alone while settings.json turns it off", async () => {
		const host = setup({ settings: { sessionName: { enabled: false } } });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests).toEqual([]);
	});

	it("does not overwrite a name given while the request was in flight", async () => {
		const host = setup();
		await host.prompt(LONG_PROMPT);
		await host.settled();
		// The user ran /name meanwhile.
		host.names.push("Chosen by hand");
		host.requests[0]!.settle(answer("A title"));
		await host.settled();
		expect(host.names).toEqual(["Chosen by hand"]);
		// The call was made all the same, so what it spent is on record.
		expect(host.usage).toHaveLength(1);
		expect(host.notify).not.toHaveBeenCalled();
	});

	it("reports a refused request as a warning and leaves the session unnamed", async () => {
		const host = setup();
		await host.prompt(LONG_PROMPT);
		await host.settled();
		// pi-ai answers a refusal with stopReason "error" instead of rejecting.
		host.requests[0]!.settle(answer("", { stopReason: "error", errorMessage: "prompt is too long: 291234 tokens" }));
		await host.settled();
		expect(host.names).toEqual([]);
		expect(host.notify).toHaveBeenCalledWith("Could not name the session: prompt is too long: 291234 tokens", "warning");
	});

	it("reports a request that threw, one cut short, and an answer without a name", async () => {
		const thrown = setup();
		await thrown.prompt(LONG_PROMPT);
		await thrown.settled();
		thrown.requests[0]!.fail(new Error("socket hang up"));
		await thrown.settled();
		expect(thrown.notify).toHaveBeenCalledWith("Could not name the session: socket hang up", "warning");

		const cutShort = setup();
		await cutShort.prompt(LONG_PROMPT);
		await cutShort.settled();
		cutShort.requests[0]!.settle(answer("Fix the set", { stopReason: "length" }));
		await cutShort.settled();
		expect(cutShort.notify).toHaveBeenCalledWith("Could not name the session: the model stopped: length", "warning");

		const nameless = setup();
		await nameless.prompt(LONG_PROMPT);
		await nameless.settled();
		nameless.requests[0]!.settle(answer("..."));
		await nameless.settled();
		expect(nameless.notify).toHaveBeenCalledWith("Could not name the session: the model returned no name", "warning");
		expect(nameless.names).toEqual([]);
	});

	it("cancels the request in flight when another one starts, and says nothing about the first", async () => {
		const host = setup({ ui: "no-loader" });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		host.recordPrompt(LONG_PROMPT);
		// /session-name while the automatic request is still on its way.
		await host.run("");
		await host.settled();
		expect(host.signal(host.requests[0]!).aborted).toBe(true);
		expect(host.names).toEqual([]);
		expect(host.notify.mock.calls).toEqual([["Cancelled", "info"]]);
	});

	it("notices the first timeout once, and stays silent until naming lands again", async () => {
		// AbortSignal.timeout is the one timer the test clock does not turn, so it stands in for one it does.
		const timeout = fakeDeadline();
		try {
			const notice = `Could not name the session: no answer within ${CALL_TIMEOUT_MS / 1000} seconds. /session-name names it manually; further timeouts stay silent`;
			// The first timeout says so: the request is given up on, the session stays as unnamed as it was.
			const host = setup();
			await host.prompt(LONG_PROMPT);
			await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
			await host.settled();
			expect(host.signal(host.requests[0]!).aborted).toBe(true);
			expect(host.names).toEqual([]);
			expect(host.notify).toHaveBeenCalledTimes(1);
			expect(host.notify).toHaveBeenCalledWith(notice, "warning");

			// The next session's timeout stays silent: one notice per process.
			const later = setup();
			await later.prompt(LONG_PROMPT);
			await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
			await later.settled();
			expect(later.names).toEqual([]);
			expect(later.notify).not.toHaveBeenCalled();

			// Naming lands again: the next timeout may say so once more.
			const recovered = setup();
			await recovered.prompt(LONG_PROMPT);
			await recovered.settled();
			recovered.requests[0]!.settle(answer("Fix settings page crash"));
			await recovered.settled();
			expect(recovered.names).toEqual(["Fix settings page crash"]);

			const again = setup();
			await again.prompt(LONG_PROMPT);
			await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
			await again.settled();
			expect(again.notify).toHaveBeenCalledTimes(1);
			expect(again.notify).toHaveBeenCalledWith(notice, "warning");
		} finally {
			timeout.mockRestore();
		}
	});

	it("waits for a name in flight when the session shuts down, so that it is still set", async () => {
		const host = setup();
		await host.prompt(LONG_PROMPT);
		await host.settled();
		let shutdownDone = false;
		const shutdown = Promise.resolve(host.shutdown()).then(() => (shutdownDone = true));
		await host.settled();
		expect(shutdownDone, "shutdown is waiting").toBe(false);

		host.requests[0]!.settle(answer("A late title"));
		await shutdown;
		expect(host.names).toEqual(["A late title"]);
	});

	it("gives up on a name that stays out when the session shuts down: the request is cancelled, the answer dropped", async () => {
		const host = setup();
		await host.prompt(LONG_PROMPT);
		const shutdown = host.shutdown();
		await vi.advanceTimersByTimeAsync(5_500);
		await shutdown;
		expect(host.signal(host.requests[0]!).aborted).toBe(true);

		// The model answers after all: there is no session left to name, and no one to tell.
		host.requests[0]!.settle(answer("Too late"));
		await host.settled();
		expect(host.names).toEqual([]);
		expect(host.notify).not.toHaveBeenCalled();
		expect(host.usage).toEqual([]);
	});

	it("stops asking for a first prompt while the session shuts down", async () => {
		const host = setup();
		await host.shutdown();
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests).toEqual([]);
	});

	it("names with the model of sessionName.model", async () => {
		const host = setup({ settings: { sessionName: { model: "test/titler-1" } } });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.requests[0]!.model).toBe("titler-1");
		expect(host.notify).not.toHaveBeenCalled();
		host.requests[0]!.settle(answer("A title", { model: "titler-1" }));
		await host.settled();
		expect(host.usage[0]).toMatchObject({ model: "titler-1" });
	});

	it("reads the provider of sessionName.model up to its first slash: model ids have slashes of their own", async () => {
		const host = setup({ settings: { sessionName: { model: "test/vendor/model-id" } } });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.find).toHaveBeenCalledWith("test", "vendor/model-id");
		// Not this host's model, so the session model is used and the warning says so.
		expect(host.notify).toHaveBeenCalledWith(
			'sessionName.model "test/vendor/model-id" is not a known model; naming with the session model',
			"warning",
		);
	});

	it("takes a sessionName.model without a slash for no model at all", async () => {
		const host = setup({ settings: { sessionName: { model: "titler-1" } } });
		await host.prompt(LONG_PROMPT);
		await host.settled();
		expect(host.find).not.toHaveBeenCalled();
		expect(host.notify).toHaveBeenCalledWith('sessionName.model "titler-1" is not a known model; naming with the session model', "warning");
		expect(host.requests[0]!.model).toBe("main-1");
	});

	it("falls back to the session model, and says why, when the model of sessionName.model is unknown or not signed in", async () => {
		const unknown = setup({ settings: { sessionName: { model: "test/nope" } } });
		await unknown.prompt(LONG_PROMPT);
		await unknown.settled();
		expect(unknown.notify).toHaveBeenCalledWith('sessionName.model "test/nope" is not a known model; naming with the session model', "warning");
		expect(unknown.requests[0]!.model).toBe("main-1");

		const signedOut = setup({ signedIn: false, settings: { sessionName: { model: "test/titler-1" } } });
		await signedOut.prompt(LONG_PROMPT);
		await signedOut.settled();
		expect(signedOut.notify).toHaveBeenCalledWith('sessionName.model "test/titler-1" is not signed in; naming with the session model', "warning");
		expect(signedOut.requests[0]!.model).toBe("main-1");
	});
});

describe("/session-name", () => {
	it("completes its subcommands, and refuses an argument it does not know", async () => {
		const host = setup();
		const completions = async (typed: string) => await host.commands.get("session-name")!.getArgumentCompletions!(typed);
		// A completion is what replaces everything typed so far: the word, a space behind it.
		expect((await completions(""))?.map((item) => item.value)).toEqual(["off ", "on ", "help "]);
		expect(await completions("o")).toEqual([
			{ value: "off ", label: "off", description: "No automatic naming until pi exits or reloads" },
			{ value: "on ", label: "on", description: "Name new sessions again" },
		]);
		expect(await completions("x")).toBeNull();

		await host.run("everything");
		expect(host.notify).toHaveBeenCalledWith(`Unexpected argument "everything".\n${USAGE}`, "error");
		expect(host.requests).toEqual([]);
	});

	it("is off until it is on again, across the sessions of one pi process", async () => {
		const first = setup();
		await first.run("off");
		expect(first.notify).toHaveBeenCalledWith("Automatic naming is off until pi exits or reloads", "info");
		await first.prompt(LONG_PROMPT);
		await first.settled();
		expect(first.requests).toEqual([]);

		// Another session: pi ran the factory again, and the switch is still set.
		const second = setup();
		await second.prompt(LONG_PROMPT);
		await second.settled();
		expect(second.requests).toEqual([]);
		try {
			expect(second.names).toEqual([]);
		} finally {
			await second.run("on");
		}
		expect(second.notify).toHaveBeenCalledWith("Automatic naming is on", "info");

		const third = setup();
		await third.prompt(LONG_PROMPT);
		await third.settled();
		expect(third.requests).toHaveLength(1);
	});

	it("needs a prompt to name from", async () => {
		const host = setup();
		await host.run("");
		expect(host.notify).toHaveBeenCalledWith("Nothing to name yet: send a prompt first", "warning");
		expect(host.requests).toEqual([]);
	});

	it("names the session from its prompts, replacing its name", async () => {
		const host = setup({
			named: "Old name",
			entries: [
				userEntry("u0", null, "Fix the login crash"),
				assistantEntry("a0", "u0", "Sure, the login page is fixed."),
				userEntry("u1", "a0", "and add a regression test"),
			],
		});
		const running = host.run("");
		await host.settled();

		// What the assistant said is not what the session is about.
		expect(host.requests).toHaveLength(1);
		expect(host.requests[0]!.context.systemPrompt).toContain("oldest first");
		const sent = JSON.stringify(host.requests[0]!.context.messages);
		expect(sent).toContain("1. Fix the login crash");
		expect(sent).toContain("2. and add a regression test");
		expect(sent).not.toContain("Sure, the login page");

		host.requests[0]!.settle(answer("Fix login crash"));
		await running;
		expect(host.names).toEqual(["Old name", "Fix login crash"]);
		expect(host.notify).toHaveBeenCalledWith("Session named: Fix login crash", "info");
		expect(host.custom).toHaveBeenCalledTimes(1);
	});

	it("is cancelled where the host shows no loader, and the name stays", async () => {
		const host = setup({ ui: "no-loader", named: "Old name", entries: [userEntry("u0", null, "Fix the login crash")] });
		await host.run("");
		expect(host.notify).toHaveBeenCalledWith("Cancelled", "info");
		expect(host.requests).toEqual([]);
		expect(host.names).toEqual(["Old name"]);
	});

	it("runs without a loader where there is no terminal, as in RPC and print mode", async () => {
		const host = setup({ ui: "no-loader", entries: [userEntry("u0", null, "Fix the login crash")] });
		const rpc = { ...host.ctx, mode: "rpc" } as ExtensionContext;
		const running = host.run("", rpc);
		await host.settled();
		expect(host.requests).toHaveLength(1);
		host.requests[0]!.settle(answer("Fix login crash"));
		await running;
		expect(host.names).toEqual(["Fix login crash"]);
	});

	it("stops at the interrupt key, and the name stays", async () => {
		const host = setup({ named: "Old name", entries: [userEntry("u0", null, "Fix the login crash")] });
		const running = host.run("");
		await host.settled();
		expect(host.loader, "the loader took the editor").toBeDefined();
		host.loader!.handleInput("\x1b");
		await running;
		expect(host.signal(host.requests[0]!).aborted).toBe(true);
		expect(host.notify).toHaveBeenCalledWith("Cancelled", "info");
		expect(host.names).toEqual(["Old name"]);
	});

	it("reports a failed request as an error", async () => {
		const host = setup({ entries: [userEntry("u0", null, "Fix the login crash")] });
		const running = host.run("");
		await host.settled();
		host.requests[0]!.settle(answer("", { stopReason: "error", errorMessage: "rate limited" }));
		await running;
		expect(host.notify).toHaveBeenCalledWith("Could not name the session: rate limited", "error");
		expect(host.names).toEqual([]);
	});

	it("reports a model that does not answer in time", async () => {
		const timeout = fakeDeadline();
		try {
			const host = setup({ entries: [userEntry("u0", null, "Fix the login crash")] });
			const running = host.run("");
			await host.settled();
			await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
			await running;
			expect(host.notify).toHaveBeenCalledWith(`Could not name the session: no answer within ${CALL_TIMEOUT_MS / 1000} seconds`, "error");
		} finally {
			timeout.mockRestore();
		}
	});

	it("reports why when no model can name", async () => {
		const host = setup({
			entries: [userEntry("u0", null, "Fix the login crash")],
			model: null,
			settings: { sessionName: { model: "test/nope" } },
		});
		await host.run("");
		expect(host.notify).toHaveBeenCalledWith('sessionName.model "test/nope" is not a known model', "error");
		expect(host.requests).toEqual([]);
	});
});

describe("settings and session entries", () => {
	type Settings = Parameters<typeof readSettings>[0];

	it("reads the sessionName block, with defaults for what is missing or malformed", () => {
		expect(readSettings({} as Settings)).toEqual({ enabled: true });
		expect(readSettings({ sessionName: { enabled: false, model: " test/titler-1 " } } as Settings)).toEqual({
			enabled: false,
			model: "test/titler-1",
		});
		expect(readSettings({ sessionName: "off" } as Settings)).toEqual({ enabled: true });
		// Not guessed at: "false" is not false.
		expect(readSettings({ sessionName: { enabled: "false", model: 7 } } as Settings)).toEqual({ enabled: true });
		expect(readSettings({ sessionName: { enabled: true, model: "   " } } as Settings)).toEqual({ enabled: true });
	});

	it("tells a session that holds a user prompt from one that does not, images-only prompts included", () => {
		expect(hasUserPrompt([])).toBe(false);
		expect(hasUserPrompt([assistantEntry("a0", null, "hello")])).toBe(false);
		expect(
			hasUserPrompt([
				{
					type: "message",
					id: "u0",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message: { role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }], timestamp: 1 },
				} as SessionEntry,
			]),
		).toBe(true);
	});

	it("collects the text of the user prompts, oldest first, and nothing else", () => {
		const entries = [
			userEntry("u0", null, "  Fix the login crash  "),
			assistantEntry("a0", "u0", "Sure."),
			userEntry("u1", "a0", "and add a test"),
			{
				type: "custom_message",
				id: "c0",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:02.000Z",
				customType: "x",
				content: "a message from an extension",
				display: true,
			} as SessionEntry,
		];
		expect(userPromptTexts(entries)).toEqual(["Fix the login crash", "and add a test"]);
	});
});
