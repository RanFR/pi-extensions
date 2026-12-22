/**
 * Integration test against the real host.
 *
 * The extension is loaded the way pi loads it, through `DefaultResourceLoader`, jiti and pi's
 * module aliases, and driven inside a real `AgentSession` of the
 * `@earendil-works/pi-coding-agent` installed in node_modules. `ctx.navigateTree` is bound the
 * way interactive mode binds it, so the real tree navigation runs. A local OpenAI-compatible
 * server stands in for the model, and the provider keys of the environment are set aside, so
 * the test is offline and needs no credentials.
 *
 * This is the test that fails first when a new pi release changes something the extension
 * relies on: that navigating to the root takes the conversation out of the context and the
 * transcript, that the leaf of a reopened session is the last entry of its file, that nothing
 * is deleted, and that the name is read from the whole file.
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
	type AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	DefaultResourceLoader,
	type ExtensionCommandContextActions,
	type FileEntry,
	ModelRuntime,
	type SessionEntry,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// fileURLToPath, and not the pathname of a file URL: that is percent-encoded and starts with
// `/C:/` on Windows.
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(REPO_ROOT, "src", "index.ts");
const PROVIDER = "session-clear-test";
/** Of src/marker.ts. */
const MARKER_TYPE = "session-clear";
const CLEARED = "Session cleared. The earlier conversation stays in this session: /tree goes back to it";
type AgentMessage = AgentSession["messages"][number];
type ThinkingLevel = AgentSession["thinkingLevel"];
/** The level every session here starts with. pi's default is another one, so a reopened session only has it when the branch records it. */
const LEVEL: ThinkingLevel = "high";
/**
 * A provider credential in the environment, by the names pi-ai reads: `<PROVIDER>_API_KEY` for the
 * most part, the few that are spelled otherwise, and the AWS and Google variables that stand for a
 * cloud account. A credential kept in a file is not named here; the check below says when one is found.
 */
const CREDENTIAL_ENV =
	/_(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)$|^(?:COPILOT_GITHUB_TOKEN|HF_TOKEN|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GOOGLE_APPLICATION_CREDENTIALS)$/;

/** One request to the fake model. */
type Request = { model?: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };

interface Target {
	/** The runtime that owns the session, as interactive mode's runtimeHost does: /clear --purge replaces the session through it. */
	runtime: AgentSessionRuntime;
	session: AgentSession;
	sessionManager: SessionManager;
	/** What the editor holds, for a session bound the way the TUI binds it. */
	editor: string;
	/** Every text /clear wrote into the editor. */
	editorWrites: string[];
}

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

const textOf = (message: AgentMessage): string => {
	const content = "content" in message ? message.content : "";
	return typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

/** The texts of the user messages the model would see. */
const userTexts = (messages: readonly AgentMessage[]) =>
	messages.filter((message) => message.role === "user").map((message) => textOf(message).replace(/\n+$/, ""));

/** The entries that make up a conversation, in file order. */
const conversation = (entries: readonly SessionEntry[]) =>
	entries.filter((entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"));

const markerOf = (entries: readonly SessionEntry[]) => {
	const marker = entries.find((entry) => entry.type === "custom" && entry.customType === MARKER_TYPE);
	expect(marker, "the marker is in the session").toBeDefined();
	return marker as Extract<SessionEntry, { type: "custom" }>;
};

describe("pi host integration", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let sessionDir: string;
	let server: http.Server;
	let modelRuntime: ModelRuntime;
	let requests: Request[];
	/** The PATH this process started with, put back when the tests are over. */
	let originalPath: string | undefined;
	/** The provider credentials the environment held, put back when the tests are over. */
	const savedCredentials: Record<string, string | undefined> = {};
	/** While set, the model answers nothing until `release()`; /clear then meets a response in progress. */
	let holding: { release: () => void; held: http.ServerResponse[]; aborted: number } | undefined;
	const uiCalls: Array<{ message: string; type?: string }> = [];
	/** The confirmation dialogs the extension asked for. */
	const confirmations: Array<{ title: string; options: string[] }> = [];
	/** Which answer the user picks. 0 is the one the real dialog starts on, so Enter alone gives "No". */
	let pick = 0;
	/** Move down to "Yes, purge it", as a user who means it does. */
	const agreeToPurge = () => {
		pick = 1;
	};
	const extensionErrors: string[] = [];
	const noop = () => {};
	/** Minimal stand-in for pi's theme: identity styling, any method callable. */
	const theme = new Proxy(
		{ fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, colors: {} },
		{ get: (target, key) => (key in target ? target[key as keyof typeof target] : noop) },
	);
	const opened: Target[] = [];

	/**
	 * A session bound to this extension the way interactive mode binds it, on a runtime of its own.
	 * Without `file`, the session starts here with `fake-1` and the given thinking level (LEVEL by
	 * default); with it, the file is continued the way `pi -c` does, without a model or a level of
	 * its own. `with` loads more extensions beside this one.
	 */
	async function open(
		options: {
			file?: string;
			entries?: FileEntry[];
			inMemory?: boolean;
			mode?: "tui" | "rpc" | "print";
			level?: ThinkingLevel;
			settings?: Record<string, unknown>;
			with?: string[];
		} = {},
	): Promise<Target> {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [ENTRY, ...(options.with ?? [])], ...options.settings }));
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true });
		await loader.reload();
		const loaded = loader.getExtensions();
		expect(loaded.errors.map((error) => `${error.path}: ${error.error}`)).toEqual([]);
		expect((loaded.warnings ?? []).map((warning) => `${warning.path}: ${warning.warning}`)).toEqual([]);

		const sessionManager = options.file
			? SessionManager.open(options.file)
			: options.entries || options.inMemory
				? SessionManager.inMemory(cwd, undefined, options.entries)
				: SessionManager.create(cwd, sessionDir);
		const services: AgentSessionServices = { cwd, agentDir, modelRuntime, settingsManager, resourceLoader: loader, diagnostics: [] };
		// The way main.ts builds it: the factory makes a session for whichever session manager the runtime hands it,
		// the first one and every one that /new or /resume replaces it with.
		const factory: CreateAgentSessionRuntimeFactory = async ({ cwd: sessionCwd, agentDir: dir, sessionManager: manager, sessionStartEvent }) => ({
			...(await createAgentSessionFromServices({
				services: { ...services, cwd: sessionCwd, agentDir: dir },
				sessionManager: manager,
				// A continued file brings its own model and level; a session that starts here gets fake-1 and LEVEL.
				...(options.file ? {} : { model: modelRuntime.getModel(PROVIDER, "fake-1"), thinkingLevel: options.level ?? LEVEL }),
				tools: [],
				...(sessionStartEvent ? { sessionStartEvent } : {}),
			})),
			services,
			diagnostics: [],
		});
		const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager });

		const target: Target = { runtime, session: runtime.session, sessionManager, editor: "", editorWrites: [] };
		opened.push(target);
		const mode = options.mode ?? "tui";
		const notPartOfClear = (what: string) => {
			throw new Error(`/clear does not ${what}`);
		};
		// As interactive-mode.ts binds it: the session's extensions, bound again whenever the runtime replaces the session.
		const bind = async () => {
			const session = runtime.session;
			session.extensionRunner.onError((error) => extensionErrors.push(error.error));
			const ui = {
				notify: (message: string, type?: string) => uiCalls.push({ message, type }),
				setStatus: noop,
				setWidget: noop,
				custom: async () => undefined,
				// biome-ignore lint/suspicious/useAwait: pi's runner calls .finally on what select returns, so a promise it must be.
				select: async (title: string, options: string[]) => {
					confirmations.push({ title, options });
					return options[pick];
				},
				theme,
				getEditorText: () => target.editor,
				setEditorText: (text: string) => {
					target.editor = text;
					target.editorWrites.push(text);
				},
			};
			const commandContextActions: ExtensionCommandContextActions = {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (newSessionOptions) => runtime.newSession(newSessionOptions),
				fork: async () => notPartOfClear("fork"),
				// As interactive-mode.ts binds it: the tree moves, and a user message at the root goes back into an empty editor.
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					if (result.editorText && !target.editor.trim()) target.editor = result.editorText;
					return { cancelled: result.cancelled };
				},
				switchSession: async () => notPartOfClear("switch sessions"),
				reload: async () => notPartOfClear("reload"),
			};
			// print mode binds no UI at all, which is what makes ctx.hasUI false there.
			if (mode === "print") {
				await session.bindExtensions({ mode, commandContextActions });
				return;
			}
			await session.bindExtensions({ uiContext: ui as never, mode, commandContextActions });
		};
		// The runtime calls this once the replacement session exists and before withSession() runs.
		runtime.setRebindSession(async () => {
			target.session = runtime.session;
			target.sessionManager = runtime.session.sessionManager;
			await bind();
		});
		await bind();
		return target;
	}

	const close = async (target: Target) => {
		await target.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		target.session.dispose();
	};

	/** `/clear <args>` run the way the TUI runs a command. */
	const command = async (target: Target, args = "") => {
		const definition = target.session.extensionRunner.getCommand("clear");
		expect(definition, "the command is registered").toBeDefined();
		await definition!.handler(args, target.session.extensionRunner.createCommandContext());
	};

	/** Two turns on a fresh session, so that there is a conversation to clear. */
	const talk = async (target: Target) => {
		await target.session.prompt("First prompt", { source: "interactive" });
		await target.session.prompt("Second prompt", { source: "interactive" });
	};

	beforeEach(() => {
		pick = 0;
		confirmations.length = 0;
	});

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "session-clear-it-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		sessionDir = join(root, "sessions");
		for (const dir of [cwd, agentDir, sessionDir]) mkdirSync(dir);
		// Neither this test nor the extension may touch the real ~/.pi/agent.
		process.env.PI_CODING_AGENT_DIR = agentDir;
		// Nor the trash of whoever runs it: with no trash command to find, the extension deletes the earlier
		// session file outright, and the outcome is the same on every machine.
		originalPath = process.env.PATH;
		const emptyBin = join(root, "empty-bin");
		mkdirSync(emptyBin);
		process.env.PATH = emptyBin;
		// Nor the credentials of whoever runs it. A session that names no model, as the one a purge leaves
		// behind, takes the first model pi finds a key for: with a key of another provider in the air that
		// is its model, and the prompt that follows would reach that provider for real.
		for (const name of Object.keys(process.env)) {
			if (!CREDENTIAL_ENV.test(name)) continue;
			savedCredentials[name] = process.env[name];
			delete process.env[name];
		}
		requests = [];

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
				requests.push(JSON.parse(body || "{}") as Request);
				if (!holding) return say(res, "done");
				// A response that stays out for as long as a test needs; closed from this side when /clear aborts the run.
				const hold = holding;
				res.on("close", () => {
					if (!res.writableEnded) hold.aborted++;
				});
				hold.held.push(res);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test-key" } }));
		const model = (id: string) => ({
			id,
			name: id,
			reasoning: true,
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
		// Which providers are signed in is a snapshot, taken by a refresh; pi takes one at startup.
		await modelRuntime.refresh();
		expect(modelRuntime.hasConfiguredAuth(PROVIDER)).toBe(true);
		// Only the fake provider may be signed in, whatever else the machine holds: a credential pi reads
		// from a file names itself here, before any test can reach it.
		const signedIn = modelRuntime.getProviders().filter((provider) => modelRuntime.hasConfiguredAuth(provider.id));
		expect(signedIn.map((provider) => provider.id)).toEqual([PROVIDER]);
	}, 30_000);

	afterAll(() => {
		for (const target of opened.reverse()) {
			try {
				target.session.dispose();
			} catch {
				// Closed by its test already.
			}
		}
		server?.close();
		server?.closeAllConnections?.();
		if (originalPath !== undefined) process.env.PATH = originalPath;
		for (const [name, value] of Object.entries(savedCredentials)) {
			if (value !== undefined) process.env[name] = value;
		}
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("registers /clear with a renderer for its marker, and nothing else", async () => {
		const target = await open();
		const extension = target.session.resourceLoader
			.getExtensions()
			.extensions.find((candidate) => candidate.resolvedPath.endsWith(join("src", "index.ts")));
		expect(extension, "the extension is loaded through pi's real loader").toBeDefined();
		expect([...extension!.commands.keys()]).toEqual(["clear"]);
		expect([...extension!.tools.keys()]).toEqual([]);
		expect(target.session.extensionRunner.getEntryRenderer(MARKER_TYPE), "the transcript knows how to draw the marker").toBeDefined();
	}, 20_000);

	it("takes the conversation out of the context and the transcript, deletes nothing, and keeps the name and the session", async () => {
		const target = await open();
		await talk(target);
		target.session.setSessionName("A named session");
		const { session, sessionManager } = target;
		const before = sessionManager.getEntries();
		const leaf = sessionManager.getLeafId();
		const sessionId = sessionManager.getSessionId();
		const file = sessionManager.getSessionFile()!;
		const usageBefore = session.getContextUsage();
		uiCalls.length = 0;

		await command(target);

		// The model's context and the transcript are empty, and so is the context usage.
		expect(sessionManager.buildSessionProjection().messages).toEqual([]);
		expect(userTexts(session.messages)).toEqual([]);
		expect(session.getContextUsage()?.tokens).toBeLessThan((usageBefore?.tokens ?? 1) / 10);

		// Nothing was deleted or changed: every entry is still there, in its place.
		const after = sessionManager.getEntries();
		expect(after.slice(0, before.length)).toEqual(before);
		expect(conversation(after)).toHaveLength(4);

		// The tree: the root, which the old conversation grows from, now also carries the marker.
		const tree = sessionManager.getTree();
		expect(tree).toHaveLength(1);
		expect(tree[0]!.entry.id).toBe(before[0]!.id);
		expect(tree[0]!.children.map((node) => node.entry.id).sort()).toEqual([before[1]!.id, markerOf(after).id].sort());

		// The marker says where the cleared conversation ends and how long it was.
		expect(markerOf(after)).toMatchObject({ parentId: before[0]!.id, data: { fromLeafId: leaf, messages: 4 } });

		// The session is the same: id, file and name.
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expect(sessionManager.getSessionFile()).toBe(file);
		expect(sessionManager.getSessionName()).toBe("A named session");
		expect(session.sessionName).toBe("A named session");
		// The model and the thinking level are the ones the session ran with, and the branch records them.
		expect(session.model?.id).toBe("fake-1");
		expect(session.thinkingLevel).toBe(LEVEL);
		expect(after.slice(before.length).map((entry) => entry.type)).toContain("model_change");

		expect(uiCalls).toEqual([{ message: CLEARED, type: "info" }]);
		expect(target.editorWrites, "the editor is left alone").toEqual([]);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("keeps a cleared session cleared when it is reopened before anything new is said", async () => {
		const first = await open();
		await talk(first);
		first.session.setSessionName("Kept name");
		await command(first);
		const file = first.sessionManager.getSessionFile()!;
		const old = first.sessionManager.getEntries();
		await close(first);
		opened.pop();

		// The marker and the entries after it are what a reopened session starts from.
		const lines = readFileSync(file, "utf8")
			.split("\n")
			.filter((line) => line.includes('"type":"custom"'));
		expect(lines.some((line) => line.includes(`"customType":"${MARKER_TYPE}"`))).toBe(true);

		const again = await open({ file });
		expect(again.sessionManager.getSessionName()).toBe("Kept name");
		expect(again.sessionManager.buildSessionProjection().messages).toEqual([]);
		expect(again.sessionManager.getEntry(old.at(-1)!.id), "the old conversation is still in the file").toBeDefined();
		expect(again.session.isIdle).toBe(true);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("starts the next conversation on the emptied branch, and /tree reaches the old one from there", async () => {
		const target = await open();
		await talk(target);
		target.session.setSessionName("Branching session");
		await command(target);
		const cleared = target.sessionManager.getEntries();
		const marker = markerOf(cleared);

		await target.session.prompt("After the clear", { source: "interactive" });

		// The model saw one prompt only: the one after the clear.
		const request = requests.at(-1)!;
		expect(userTexts(request.messages as unknown as AgentMessage[])).toEqual(["After the clear"]);
		expect(userTexts(target.session.messages)).toEqual(["After the clear"]);
		// The new conversation grows from the marker, the old one from the root: none of it is on the branch.
		const branch = target.sessionManager.getBranch();
		expect(branch[0]!.id).toBe(cleared[0]!.id);
		expect(branch[1]!.id).toBe(marker.id);
		const clearedIds = new Set(conversation(cleared).map((entry) => entry.id));
		expect(conversation(branch).filter((entry) => clearedIds.has(entry.id))).toEqual([]);

		// What /tree does when the end of the old conversation is chosen.
		const back = await target.session.navigateTree((marker.data as { fromLeafId: string }).fromLeafId);
		expect(back.cancelled).toBe(false);
		expect(userTexts(target.session.sessionManager.buildSessionProjection().messages)).toEqual(["First prompt", "Second prompt"]);
		expect(target.sessionManager.getSessionName()).toBe("Branching session");
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("records the model and the thinking level on the emptied branch, so a reopened session has them back", async () => {
		const target = await open();
		await talk(target);
		// Another model mid-session, and the level back on top of it: both are the session's own, not the defaults.
		await target.session.setModel(modelRuntime.getModel(PROVIDER, "fake-2")!);
		target.session.setThinkingLevel(LEVEL);
		target.session.setSessionName("Model kept");
		const before = target.sessionManager.getEntries().length;
		await command(target);

		// Recorded on the emptied branch, whose root holds the level the session began with.
		const levels = target.sessionManager
			.getEntries()
			.slice(before)
			.flatMap((entry) => (entry.type === "thinking_level_change" ? [entry.thinkingLevel] : []));
		expect(levels.at(-1)).toBe(LEVEL);
		expect(target.session.thinkingLevel).toBe(LEVEL);

		await target.session.prompt("After the clear", { source: "interactive" });
		const file = target.sessionManager.getSessionFile()!;
		await close(target);
		opened.pop();

		const again = await open({ file });
		expect(again.session.model?.id).toBe("fake-2");
		expect(again.session.thinkingLevel).toBe(LEVEL);
		expect(again.sessionManager.getSessionName()).toBe("Model kept");
		expect(userTexts(again.session.sessionManager.buildSessionProjection().messages)).toEqual(["After the clear"]);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("records no thinking level that is the one a session starts from anyway", async () => {
		const target = await open({ level: "medium" });
		await talk(target);
		const before = target.sessionManager.getEntries().length;
		await command(target);
		expect(
			target.sessionManager
				.getEntries()
				.slice(before)
				.map((entry) => entry.type),
		).not.toContain("thinking_level_change");
		expect(target.session.thinkingLevel).toBe("medium");

		await target.session.prompt("After the clear", { source: "interactive" });
		const file = target.sessionManager.getSessionFile()!;
		await close(target);
		opened.pop();

		const again = await open({ file });
		expect(again.session.thinkingLevel).toBe("medium");
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("reads the default thinking level from the settings, where there is one", async () => {
		// The settings' default moves the level when the model is recorded; the session's goes back on top, once.
		const moved = await open({ settings: { defaultThinkingLevel: "low" } });
		await talk(moved);
		const before = moved.sessionManager.getEntries().length;
		await command(moved);
		const levels = moved.sessionManager
			.getEntries()
			.slice(before)
			.flatMap((entry) => (entry.type === "thinking_level_change" ? [entry.thinkingLevel] : []));
		expect(levels).toEqual(["low", LEVEL]);
		expect(moved.session.thinkingLevel).toBe(LEVEL);

		// At the default already: a reopened session would start there, so nothing is written.
		const atDefault = await open({ settings: { defaultThinkingLevel: "low" }, level: "low" });
		await talk(atDefault);
		const unchanged = atDefault.sessionManager.getEntries().length;
		await command(atDefault);
		expect(
			atDefault.sessionManager
				.getEntries()
				.slice(unchanged)
				.map((entry) => entry.type),
		).not.toContain("thinking_level_change");
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("interrupts a response in progress; the interrupted turn stays on the branch that is cleared", async () => {
		const hold = { release: noop, held: [] as http.ServerResponse[], aborted: 0 };
		holding = hold;
		try {
			const target = await open();
			const reached = requests.length;
			const run = target.session.prompt("A prompt whose answer stays out", { source: "interactive" });
			await until(() => requests.length > reached, "the request to reach the model");
			expect(target.session.isStreaming).toBe(true);
			uiCalls.length = 0;

			await command(target);
			await run;

			expect(target.session.isStreaming).toBe(false);
			expect(uiCalls).toEqual([{ message: CLEARED, type: "info" }]);
			const entries = target.sessionManager.getEntries();
			// The leaf at the time of clearing, whatever the aborted run left behind.
			const index = entries.indexOf(markerOf(entries));
			expect(markerOf(entries).data).toMatchObject({ fromLeafId: entries[index - 1]!.id });
			expect(target.sessionManager.buildSessionProjection().messages).toEqual([]);
			expect(userTexts(target.session.messages)).toEqual([]);
			// The connection is closed from this side, which the server notes a moment later.
			await until(() => hold.aborted > 0, "the cancelled request to close its connection");
			expect(extensionErrors).toEqual([]);
		} finally {
			holding = undefined;
		}
	}, 20_000);

	it("does not touch the editor outside the TUI, and says when messages are still queued", async () => {
		holding = { release: noop, held: [], aborted: 0 };
		try {
			const target = await open({ mode: "rpc" });
			const reached = requests.length;
			const run = target.session.prompt("A prompt with a message queued behind it", { source: "interactive" });
			await until(() => requests.length > reached, "the request to reach the model");
			target.session.steer("A message queued for the run");
			uiCalls.length = 0;

			await command(target);
			await run;

			expect(target.editorWrites).toEqual([]);
			// pi's abort leaves the queue to the host: where nothing restores it into an editor, the message is still pending, and the notice says so.
			expect(uiCalls).toEqual([{ message: `${CLEARED}. Queued messages are still pending and go out with the next prompt`, type: "info" }]);
			expect(target.sessionManager.buildSessionProjection().messages).toEqual([]);
			expect(extensionErrors).toEqual([]);
		} finally {
			holding = undefined;
		}
	}, 20_000);

	it("answers a session without a conversation with a notice, and writes nothing", async () => {
		const target = await open();
		await talk(target);
		await command(target);
		const entries = target.sessionManager.getEntries();
		uiCalls.length = 0;

		await command(target);

		expect(uiCalls).toEqual([{ message: "Session is already empty", type: "info" }]);
		expect(target.sessionManager.getEntries()).toEqual(entries);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("clears a session that starts with a user message: the first prompt goes back to the editor, and is taken out again", async () => {
		// Sessions written before model changes were recorded start with the user's first prompt.
		const at = "2026-01-01T00:00:00.000Z";
		const message = (id: string, parentId: string | null, role: string, content: unknown): SessionEntry =>
			({
				type: "message",
				id,
				parentId,
				timestamp: at,
				message: { role, content, timestamp: 1 },
			}) as SessionEntry;
		const target = await open({
			entries: [
				{ type: "session", version: 3, id: "legacy-session", timestamp: at, cwd },
				message("u1", null, "user", "The first prompt, at the root"),
				message("s1", "u1", "assistant", [{ type: "text", text: "First answer" }]),
				message("u2", "s1", "user", "Second prompt"),
				message("s2", "u2", "assistant", [{ type: "text", text: "Second answer" }]),
			],
		});
		const before = target.sessionManager.getEntries();
		await command(target);

		// The host put the first prompt back for a moment; the command took it out again.
		expect(target.editorWrites).toEqual([""]);
		expect(target.editor).toBe("");

		const after = target.sessionManager.getEntries();
		expect(after.slice(0, before.length)).toEqual(before);
		// Navigating to a root that is a user message resets the leaf: the marker becomes a second root.
		const marker = markerOf(after);
		expect(marker.parentId).toBeNull();
		expect(marker.data).toMatchObject({ fromLeafId: before.at(-1)!.id, messages: 4 });
		expect(target.sessionManager.getTree()).toHaveLength(2);
		expect(target.sessionManager.buildSessionProjection().messages).toEqual([]);
		expect(target.sessionManager.getSessionName()).toBeUndefined();
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("refuses arguments and leaves the session alone", async () => {
		const target = await open();
		await talk(target);
		const before = target.sessionManager.getEntries();
		uiCalls.length = 0;
		await command(target, "everything");
		expect(uiCalls).toEqual([{ message: 'Unexpected argument "everything".\nUsage:\n  /clear [--purge]', type: "error" }]);
		expect(target.sessionManager.getEntries()).toEqual(before);
		expect(existsSync(target.sessionManager.getSessionFile()!), "the session file is still there").toBe(true);
	}, 20_000);

	/** The lines of a session file, parsed. */
	const linesOf = (file: string) =>
		readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);

	it("/clear --purge asks first, and a refusal leaves the session and its file as they are", async () => {
		const target = await open();
		await talk(target);
		target.session.setSessionName("Not purged");
		const file = target.sessionManager.getSessionFile()!;
		const before = readFileSync(file, "utf8");
		const session = target.session;
		uiCalls.length = 0;
		// Nobody moves: Enter alone lands on the answer the dialog starts on.
		await command(target, "--purge");

		expect(confirmations).toEqual([
			{
				title: 'Purge this session?\n4 messages and every branch of this session are deleted for good, and an empty session starts, named "Not purged". pi cannot undo this.',
				options: ["No", "Yes, purge it"],
			},
		]);
		// Which is No.
		expect(uiCalls).toEqual([{ message: "Purge cancelled", type: "info" }]);
		expect(target.session).toBe(session);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("/clear --purge purges nothing where nothing can ask", async () => {
		// print mode binds no UI, so there is nobody to ask: nothing may happen, and nothing is reported either.
		const target = await open({ mode: "print" });
		await talk(target);
		const session = target.session;
		const file = target.sessionManager.getSessionFile()!;
		const before = readFileSync(file, "utf8");
		await command(target, "--purge");

		expect(target.session).toBe(session);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(conversation(target.sessionManager.getEntries())).toHaveLength(4);
	}, 20_000);

	it("/clear --purge deletes a named session for good, and starts an empty one with the name on disk at once", async () => {
		const target = await open();
		await talk(target);
		target.session.setSessionName("Kept through the purge");
		const oldFile = target.sessionManager.getSessionFile()!;
		const oldId = target.sessionManager.getSessionId();
		const oldSession = target.session;
		uiCalls.length = 0;

		agreeToPurge();
		await command(target, "--purge");

		// Gone for good: the earlier file, with every branch it held.
		expect(existsSync(oldFile), "the earlier file is deleted").toBe(false);
		// A new session, on a file that is there before any message: the header, and the name.
		expect(target.session).not.toBe(oldSession);
		const { session, sessionManager } = target;
		const file = sessionManager.getSessionFile()!;
		expect(file).not.toBe(oldFile);
		expect(existsSync(file), "the name is on disk before the first message").toBe(true);
		const lines = linesOf(file);
		expect(lines.map((line) => line.type)).toEqual(["session", "session_info"]);
		expect(lines[0]).toMatchObject({ id: sessionManager.getSessionId() });
		expect(sessionManager.getSessionId()).not.toBe(oldId);
		expect(lines[1]).toMatchObject({ parentId: null, name: "Kept through the purge" });
		expect(session.sessionName).toBe("Kept through the purge");
		expect(sessionManager.buildSessionProjection().messages).toEqual([]);
		// pi appends to the file its manager was pointed at, instead of tripping over one it did not know about.
		await session.prompt("After the purge", { source: "interactive" });
		expect(linesOf(file).length).toBeGreaterThan(2);
		expect(userTexts(session.sessionManager.buildSessionProjection().messages)).toEqual(["After the purge"]);
		expect(uiCalls).toContainEqual({
			message:
				"Session purged: 4 messages deleted for good, name kept: Kept through the purge. The earlier session file was deleted permanently",
			type: "info",
		});
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("/clear --purge writes no file for a session without a name until it has a message, as after /new", async () => {
		const target = await open();
		await talk(target);
		const oldFile = target.sessionManager.getSessionFile()!;
		uiCalls.length = 0;
		agreeToPurge();
		await command(target, "--purge");

		expect(existsSync(oldFile)).toBe(false);
		const file = target.sessionManager.getSessionFile()!;
		expect(file, "pi has picked a path for the new session").toBeDefined();
		expect(existsSync(file), "nothing to keep, so nothing is written yet").toBe(false);
		expect(target.session.sessionName).toBeUndefined();
		expect(uiCalls).toEqual([
			{ message: "Session purged: 4 messages deleted for good. The earlier session file was deleted permanently", type: "info" },
		]);
		await target.session.prompt("After the purge", { source: "interactive" });
		expect(existsSync(file), "written with the first message").toBe(true);
	}, 20_000);

	it("/clear --purge deletes what an earlier /clear had left on a branch", async () => {
		const target = await open();
		await talk(target);
		await command(target);
		const oldFile = target.sessionManager.getSessionFile()!;
		expect(conversation(target.sessionManager.getEntries()), "still in the file after /clear").toHaveLength(4);
		target.session.setSessionName("Purged to the root");
		agreeToPurge();
		await command(target, "--purge");

		expect(existsSync(oldFile)).toBe(false);
		expect(conversation(target.sessionManager.getEntries())).toHaveLength(0);
		expect(target.sessionManager.getTree()).toHaveLength(1);
		expect(target.sessionManager.getSessionName()).toBe("Purged to the root");
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("/clear --purge keeps the name through a reopen", async () => {
		const target = await open();
		await talk(target);
		target.session.setSessionName("Survives");
		agreeToPurge();
		await command(target, "--purge");
		await target.session.prompt("After the purge", { source: "interactive" });
		const file = target.sessionManager.getSessionFile()!;
		await close(target);
		opened.pop();

		const again = await open({ file });
		expect(again.sessionManager.getSessionName()).toBe("Survives");
		expect(userTexts(again.session.sessionManager.buildSessionProjection().messages)).toEqual(["After the purge"]);
	}, 20_000);

	it("/clear --purge leaves a file that pi alone reopens, empty and named, when nothing follows the purge", async () => {
		const target = await open();
		await talk(target);
		target.session.setSessionName("Nothing after the purge");
		agreeToPurge();
		await command(target, "--purge");
		const file = target.sessionManager.getSessionFile()!;
		expect(linesOf(file)).toHaveLength(2);
		await close(target);
		opened.pop();

		// The way `pi -c` and /resume open it: from the file, with nothing else known.
		const again = await open({ file });
		expect(again.sessionManager.getSessionName()).toBe("Nothing after the purge");
		expect(again.session.sessionName).toBe("Nothing after the purge");
		expect(again.session.sessionManager.buildSessionProjection().messages).toEqual([]);
		// And it is still where the name and the next message go.
		expect(again.sessionManager.getSessionFile()).toBe(file);
		await again.session.prompt("After all that", { source: "interactive" });
		expect(linesOf(file).length).toBeGreaterThan(2);
	}, 20_000);

	it("/clear --purge leaves the session alone when another extension refuses the new one", async () => {
		const veto = join(root, "veto.ts");
		writeFileSync(veto, 'export default function (pi) {\n\tpi.on("session_before_switch", () => ({ cancel: true }));\n}\n');
		const target = await open({ with: [veto] });
		await talk(target);
		target.session.setSessionName("Stays");
		const file = target.sessionManager.getSessionFile()!;
		const before = readFileSync(file, "utf8");
		const session = target.session;
		uiCalls.length = 0;
		agreeToPurge();
		await command(target, "--purge");

		expect(uiCalls).toEqual([{ message: "Purge cancelled: an extension refused the new session", type: "warning" }]);
		expect(target.session).toBe(session);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(extensionErrors).toEqual([]);
	}, 20_000);

	it("/clear --purge keeps the name in memory for a session without a file", async () => {
		const target = await open({ inMemory: true });
		await talk(target);
		target.session.setSessionName("In memory");
		uiCalls.length = 0;
		agreeToPurge();
		await command(target, "--purge");

		expect(uiCalls).toEqual([{ message: "Session purged: 4 messages deleted for good, name kept: In memory", type: "info" }]);
		expect(target.session.sessionName).toBe("In memory");
		expect(target.sessionManager.getSessionFile()).toBeUndefined();
		expect(target.sessionManager.buildSessionProjection().messages).toEqual([]);
	}, 20_000);
});
