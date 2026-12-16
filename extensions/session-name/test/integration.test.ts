/**
 * Integration test against the real host.
 *
 * The extension is loaded the way pi loads it, through `DefaultResourceLoader`, jiti and pi's
 * module aliases, and driven inside a real `AgentSession` of the
 * `@earendil-works/pi-coding-agent` installed in node_modules. A local OpenAI-compatible
 * server stands in for the model, so the test is offline and needs no credentials.
 *
 * This is the test that fails first when a new pi release changes something the extension
 * relies on: that the first prompt is not in the session yet when `before_agent_start` fires,
 * that a name can be set from the side while a run is going on, and that `session_shutdown` is
 * awaited before the runtime is dropped.
 *
 * No step may reach into pi's non-public API: only documented extension and SDK surfaces are
 * used, so the test itself keeps compiling across pi versions.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// fileURLToPath, and not the pathname of a file URL: that is percent-encoded and starts with
// `/C:/` on Windows.
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(REPO_ROOT, "src", "index.ts");
const PROVIDER = "session-name-test";
/** First words of both system prompts the extension sends. */
const NAMING_MARKER = "You name a coding-agent session";

/** One request to the fake model. */
type Request = { model?: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `predicate` holds; fails the test with `message` after `timeoutMs`. */
async function until(predicate: () => boolean, message: string, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(25);
	}
	throw new Error(`Timed out waiting for: ${message}`);
}

/** The system prompt of a request, as one string; empty where there is none. */
function systemText(request: Request): string {
	const system = request.messages.find((message) => message.role === "system");
	const content = system?.content;
	return typeof content === "string" ? content : Array.isArray(content) ? content.map(String).join("\n") : "";
}

const isNaming = (request: Request) => systemText(request).includes(NAMING_MARKER);
/** The text of the last message, which is the extension's request for a name. */
const lastText = (request: Request) => JSON.stringify(request.messages.at(-1)?.content ?? "");

describe("pi host integration", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let sessionDir: string;
	let server: http.Server;
	let modelRuntime: ModelRuntime;
	let requests: Request[];
	let namingAborted: number;
	/** How the fake model answers the next request for a name. */
	let title: { text: string; delayMs: number };
	const uiCalls: Array<{ message: string; type?: string }> = [];
	const extensionErrors: string[] = [];
	const noop = () => {};
	/** Minimal stand-in for pi's theme: identity styling, any method callable. */
	const theme = new Proxy(
		{ fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, colors: {} },
		{ get: (target, key) => (key in target ? target[key as keyof typeof target] : noop) },
	);
	/** Minimal stand-in for pi's extension UI context. Tests may swap `custom` to drive `/session-name`. */
	const ui: {
		notify: (message: string, type?: string) => void;
		setStatus: (...args: unknown[]) => void;
		setWidget: (...args: unknown[]) => void;
		custom: (...args: unknown[]) => Promise<unknown>;
		theme: unknown;
	} = {
		notify: (message, type) => uiCalls.push({ message, type }),
		setStatus: noop,
		setWidget: noop,
		custom: async () => undefined,
		theme,
	};

	const namingRequests = () => requests.filter(isNaming);
	const opened: Array<{ session: AgentSession; sessionManager: SessionManager }> = [];

	/** A session bound to this extension the way interactive mode binds it, with `settings` written to the agent's settings.json. */
	async function open(options: { inMemory?: boolean; settings?: Record<string, unknown> } = {}) {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [ENTRY], ...options.settings }));
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true });
		await loader.reload();
		const loaded = loader.getExtensions();
		expect(loaded.errors.map((error) => `${error.path}: ${error.error}`)).toEqual([]);
		expect((loaded.warnings ?? []).map((warning) => `${warning.path}: ${warning.warning}`)).toEqual([]);

		const sessionManager = options.inMemory ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, sessionDir);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: modelRuntime.getModel(PROVIDER, "fake-1"),
			sessionManager,
			settingsManager,
			resourceLoader: loader,
			tools: [],
		});
		session.extensionRunner.onError((error) => extensionErrors.push(error.error));
		await session.bindExtensions({ uiContext: ui as never, mode: "tui" });
		const extension = loaded.extensions.find((candidate) => candidate.resolvedPath.endsWith(join("src", "index.ts")));
		expect(extension, "the extension is loaded through pi's real loader").toBeDefined();
		const target = { session, sessionManager, extension: extension! };
		opened.push(target);
		return target;
	}

	const close = async (target: { session: AgentSession }) => {
		await target.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		target.session.dispose();
	};

	/** `/session-name <args>` run the way the TUI runs a command. */
	const command = (target: { session: AgentSession }, args: string) => {
		const definition = target.session.extensionRunner.getCommand("session-name");
		expect(definition, "the command is registered").toBeDefined();
		return definition!.handler(args, target.session.extensionRunner.createCommandContext());
	};

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "session-name-it-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		sessionDir = join(root, "sessions");
		for (const dir of [cwd, agentDir, sessionDir]) mkdirSync(dir);
		// Neither this test nor the extension may touch the real ~/.pi/agent.
		process.env.PI_CODING_AGENT_DIR = agentDir;
		requests = [];
		namingAborted = 0;
		title = { text: "A title", delayMs: 0 };

		const chunk = (delta: unknown, finish: string | null) => ({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 1,
			model: "fake-1",
			choices: [{ index: 0, delta, finish_reason: finish }],
		});
		const say = (res: http.ServerResponse, text: string) => {
			if (res.destroyed) return;
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const part of [chunk({ role: "assistant", content: "" }, null), chunk({ content: text }, null), chunk({}, "stop")]) {
				res.write(`data: ${JSON.stringify(part)}\n\n`);
			}
			res.write("data: [DONE]\n\n");
			res.end();
		};
		server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (part) => (body += part));
			req.on("end", () => {
				const payload = JSON.parse(body || "{}") as Request;
				requests.push(payload);
				if (!isNaming(payload)) return say(res, "done");
				// A name that arrives late leaves the request in flight for as long as a test needs.
				res.on("close", () => {
					if (!res.writableEnded) namingAborted++;
				});
				if (title.delayMs > 0) setTimeout(() => say(res, title.text), title.delayMs);
				else say(res, title.text);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test-key" } }));
		const model = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		});
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: `http://127.0.0.1:${port}/v1`,
						api: "openai-completions",
						apiKey: "test-key",
						models: [model("fake-1"), model("fake-2")],
					},
				},
			}),
		);
		modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		// Which providers are signed in is a snapshot, taken by a refresh. pi takes one at
		// startup, and the extension asks it about the model of `sessionName.model`.
		await modelRuntime.refresh();
		expect(modelRuntime.hasConfiguredAuth(PROVIDER)).toBe(true);
	}, 30_000);

	afterAll(async () => {
		for (const target of opened.reverse()) {
			try {
				target.session.dispose();
			} catch {
				// Closed by its test already.
			}
		}
		server?.close();
		server?.closeAllConnections?.();
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("registers /session-name, nothing else", async () => {
		const { extension } = await open();
		expect([...extension.commands.keys()]).toEqual(["session-name"]);
		expect([...extension.tools.keys()]).toEqual([]);
	}, 20_000);

	it("names a new session from its first prompt, beside the run, and records what the call spent", async () => {
		title = { text: 'Title: "Fix settings page crash on Firefox".\n\n(short noun phrase, no period)', delayMs: 0 };
		const before = namingRequests().length;
		const { session, sessionManager } = await open();
		uiCalls.length = 0;
		await session.prompt("I keep getting an error when I open the settings page, Firefox only. Find the cause, fix it, add a test.", {
			source: "interactive",
		});
		await until(() => sessionManager.getSessionName() !== undefined, "the session to be named");

		// What the model wrapped its name in is not part of it.
		expect(sessionManager.getSessionName()).toBe("Fix settings page crash on Firefox");
		expect(uiCalls).toContainEqual({ message: "Session named: Fix settings page crash on Firefox", type: "info" });

		const request = namingRequests()[before];
		expect(request, "one request for the name").toBeDefined();
		expect(namingRequests()).toHaveLength(before + 1);
		expect(lastText(request)).toContain("I keep getting an error when I open the settings page");
		expect(request.tools ?? [], "a name needs no tools").toEqual([]);

		const usage = sessionManager.getEntries().find((entry) => entry.type === "usage" && entry.kind === "session-name");
		expect(usage).toMatchObject({ provider: PROVIDER, model: "fake-1" });

		const file = sessionManager.getSessionFile();
		expect(file && existsSync(file), "the session file is written").toBe(true);
		expect(
			readFileSync(file!, "utf8")
				.split("\n")
				.filter((line) => line.includes('"type":"session_info"')),
		).toHaveLength(1);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("names the session once: a later prompt leaves the name alone", async () => {
		title = { text: "A title", delayMs: 0 };
		const { session, sessionManager } = await open();
		await session.prompt("Write a parser for the cron-like schedule syntax with tests.", { source: "interactive" });
		await until(() => sessionManager.getSessionName() !== undefined, "the session to be named");
		const before = namingRequests().length;
		await session.prompt("Now add a widget that shows the next run.", { source: "interactive" });
		await sleep(300);
		expect(namingRequests()).toHaveLength(before);
		expect(sessionManager.getSessionName()).toBe("A title");
	}, 20_000);

	it("uses a short prompt as the name as it is, without asking the model", async () => {
		const before = namingRequests().length;
		const { session, sessionManager } = await open();
		await session.prompt("fix the login bug", { source: "interactive" });
		expect(sessionManager.getSessionName()).toBe("fix the login bug");
		expect(namingRequests()).toHaveLength(before);
	}, 20_000);

	it("leaves an in-memory session alone: it is never listed", async () => {
		const before = namingRequests().length;
		const { session, sessionManager } = await open({ inMemory: true });
		await session.prompt("Refactor the retry logic so that the backoff is computed in one place.", { source: "interactive" });
		await sleep(300);
		expect(namingRequests()).toHaveLength(before);
		expect(sessionManager.getSessionName()).toBeUndefined();
	}, 20_000);

	it("waits for a name that is nearly done when the session shuts down, so it is still written", async () => {
		// print mode exits as soon as the run ends. Without the wait, every session whose
		// answer came before its name stayed unnamed.
		title = { text: "Fix settings page crash", delayMs: 1500 };
		const { session, sessionManager } = await open();
		await session.prompt("I keep getting an error when I open the settings page, Firefox only. Find the cause and fix it.", {
			source: "interactive",
		});
		expect(sessionManager.getSessionName(), "the name is still on its way").toBeUndefined();

		const started = Date.now();
		await close({ session });
		const waited = Date.now() - started;
		opened.pop();

		expect(waited, "shutdown waited for the name").toBeGreaterThanOrEqual(1000);
		expect(sessionManager.getSessionName()).toBe("Fix settings page crash");
		const lines = readFileSync(sessionManager.getSessionFile()!, "utf8").split("\n");
		expect(lines.filter((line) => line.includes('"type":"session_info"'))).toHaveLength(1);
		expect(namingAborted, "the request was not cancelled").toBe(0);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("cancels a name that stays out when the session shuts down, and never touches the runtime that is gone", async () => {
		title = { text: "Too late", delayMs: 10_000 };
		const abortedBefore = namingAborted;
		const { session, sessionManager } = await open();
		await session.prompt("I keep getting an error when I open the settings page, Firefox only. Find the cause and fix it.", {
			source: "interactive",
		});

		const started = Date.now();
		await close({ session });
		const waited = Date.now() - started;
		opened.pop();
		title = { text: "A title", delayMs: 0 };

		// The grace period, and the moment cancelling takes; not the ten seconds of the reply.
		expect(waited).toBeGreaterThanOrEqual(4500);
		expect(waited).toBeLessThan(8000);
		// The model would still be thinking for a while: nothing of it may arrive in the session.
		expect(sessionManager.getSessionName()).toBeUndefined();
		expect(uiCalls.filter((call) => call.type === "warning" || call.type === "error")).toEqual([]);
		expect(extensionErrors).toEqual([]);
		// The connection is closed from this side, which the server notes a moment later.
		await until(() => namingAborted > abortedBefore, "the cancelled request to close its connection");
	}, 20_000);

	it("/session-name off stops automatic naming, across sessions; /session-name on resumes it", async () => {
		const first = await open();
		await command(first, "off");
		expect(uiCalls.at(-1)?.message).toBe("Automatic naming is off until pi exits or reloads");
		try {
			// Another session, as after /new: the factory has run again, and the switch is still set.
			const before = namingRequests().length;
			const second = await open();
			await second.session.prompt("Migrate the HTTP dispatcher to the new retry settings.", { source: "interactive" });
			await sleep(300);
			expect(namingRequests()).toHaveLength(before);
			expect(second.sessionManager.getSessionName()).toBeUndefined();
		} finally {
			await command(await open(), "on");
		}
		const third = await open();
		await third.session.prompt("Migrate the HTTP dispatcher to the new retry settings.", { source: "interactive" });
		await until(() => third.sessionManager.getSessionName() !== undefined, "the session to be named again");
	}, 30_000);

	it("/session-name completes its arguments and refuses an unknown one", async () => {
		const { session } = await open();
		const definition = session.extensionRunner.getCommand("session-name")!;
		// A completion is the whole line so far with the word added and a space behind it.
		expect((await Promise.resolve(definition.getArgumentCompletions!("o")))?.map((item) => item.value)).toEqual(["off ", "on "]);
		expect(await Promise.resolve(definition.getArgumentCompletions!("x"))).toBeNull();
		uiCalls.length = 0;
		await command({ session }, "rename everything");
		expect(uiCalls.at(-1)?.type).toBe("error");
		expect(uiCalls.at(-1)?.message).toContain('Unexpected argument "rename".\nUsage:\n  /session-name');
	}, 20_000);

	it("/session-name is cancelled where the host shows no loader, and the name stays", async () => {
		const { session, sessionManager } = await open();
		await session.prompt("Compare the retry logic in packages/ai with what the SDK does.", { source: "interactive" });
		await until(() => sessionManager.getSessionName() !== undefined, "the session to be named");
		const before = namingRequests().length;
		uiCalls.length = 0;
		// rpc-mode ui.custom(): no component, no result.
		ui.custom = async () => undefined;
		await command({ session }, "");
		expect(uiCalls).toContainEqual({ message: "Cancelled", type: "info" });
		expect(namingRequests()).toHaveLength(before);
		expect(sessionManager.getSessionName()).toBe("A title");
	}, 20_000);

	it("does not name while settings.json turns it off", async () => {
		const before = namingRequests().length;
		const { session, sessionManager } = await open({ settings: { sessionName: { enabled: false } } });
		await session.prompt("Refactor the retry logic so that the backoff is computed in one place.", { source: "interactive" });
		await sleep(300);
		expect(namingRequests()).toHaveLength(before);
		expect(sessionManager.getSessionName()).toBeUndefined();
	}, 20_000);

	it("names with the model of sessionName.model, and records its spend under that model", async () => {
		const before = namingRequests().length;
		const { session, sessionManager } = await open({ settings: { sessionName: { model: `${PROVIDER}/fake-2` } } });
		await session.prompt("Refactor the retry logic so that the backoff is computed in one place.", { source: "interactive" });
		await until(() => sessionManager.getSessionName() !== undefined, "the session to be named");
		expect(namingRequests()[before]?.model).toBe("fake-2");
		const usage = sessionManager.getEntries().find((entry) => entry.type === "usage" && entry.kind === "session-name");
		expect(usage).toMatchObject({ provider: PROVIDER, model: "fake-2" });
	}, 20_000);

	it("names with the session model, and says so, when sessionName.model names nothing", async () => {
		const before = namingRequests().length;
		const { session, sessionManager } = await open({ settings: { sessionName: { model: `${PROVIDER}/nope` } } });
		uiCalls.length = 0;
		await session.prompt("Refactor the retry logic so that the backoff is computed in one place.", { source: "interactive" });
		await until(() => sessionManager.getSessionName() !== undefined, "the session to be named");
		expect(uiCalls).toContainEqual({
			message: `sessionName.model "${PROVIDER}/nope" is not a known model; naming with the session model`,
			type: "warning",
		});
		expect(namingRequests()[before]?.model).toBe("fake-1");
	}, 20_000);
});
