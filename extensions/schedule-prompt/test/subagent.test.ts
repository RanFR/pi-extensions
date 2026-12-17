import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSession, CreateAgentSessionResult } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { describeAvailableModels, getLastAssistantText, isOwnExtension, isSubagentSession, resolveModel, runSubagentOnce } from "../src/subagent.ts";

// Mock the pi-coding-agent module for runSubagentOnce tests
// Must be at file scope — vitest hoists vi.mock to the top automatically.
vi.mock("@earendil-works/pi-coding-agent", () => ({
	createAgentSession: vi.fn(),
	// Instantiated via `new DefaultResourceLoader(...)`, so the mock must be a
	// constructable function expression — an arrow function can't be `new`-ed.
	// biome-ignore lint/complexity/useArrowFunction: used as a constructor mock
	DefaultResourceLoader: vi.fn(function () {
		return { reload: vi.fn().mockResolvedValue(undefined) };
	}),
	getAgentDir: vi.fn(() => "/tmp/agent-dir"),
	SessionManager: { inMemory: vi.fn(() => ({ getSessionId: () => "test" })) },
	SettingsManager: { create: vi.fn() },
	// v1.1.0: runSubagentOnce builds its own runtime/registry from agentDir
	// instead of taking `modelRegistry` from the extension context.
	ModelRuntime: { create: vi.fn().mockResolvedValue({}) },
	// biome-ignore lint/complexity/useArrowFunction: used as a constructor mock
	ModelRegistry: vi.fn(function (runtime: unknown) {
		return { runtime, find: () => MODELS[0], getAvailable: () => MODELS };
	}),
}));

import { createAgentSession, DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const mockCreateAgentSession = vi.mocked(createAgentSession);
const mockDefaultResourceLoader = vi.mocked(DefaultResourceLoader);
const mockSettingsManagerCreate = vi.mocked(SettingsManager.create);

// Mirror of the minimal Model shape resolveModel actually touches: provider, id, name.
const MODELS = [
	{ id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
	{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
	{ id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
	{ id: "gpt-4o", name: "GPT-4o", provider: "openai" },
	{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
];

function makeRegistry(available = MODELS) {
	return {
		find: (provider: string, id: string) => MODELS.find((m) => m.provider === provider && m.id === id),
		getAvailable: () => available,
	} as any;
}

/** `createAgentSession` resolves to `{ session }`; the fakes implement only what
 *  `runSubagentOnce` touches, which is all pi is asked to hand back here. */
const sessionResult = (session: unknown) => ({ session }) as unknown as CreateAgentSessionResult;
/** Options of the loader / session constructors, as passed on their first call. */
const firstLoaderOptions = () => mockDefaultResourceLoader.mock.calls[0]![0]!;
const firstSessionOptions = () => mockCreateAgentSession.mock.calls[0]![0]!;

describe("resolveModel", () => {
	it("matches exact provider/id", () => {
		expect(resolveModel(makeRegistry(), "anthropic/claude-opus-4-6")).toEqual(MODELS[0]);
	});

	it("returns undefined on ambiguous fuzzy match instead of silently picking the first", () => {
		expect(resolveModel(makeRegistry(), "claude")).toBeUndefined();
	});

	it("restricts slash-form fuzzy fallback to the specified provider", () => {
		expect(resolveModel(makeRegistry(), "openai/haiku")).toBeUndefined();
	});

	it("falls through to fuzzy when provider/id is not exact", () => {
		// 'anthropic/haiku' is not a real id; the slash branch fails registry.find,
		// then fuzzy match scans the full string against id/name and still picks haiku.
		expect(resolveModel(makeRegistry(), "anthropic/haiku")).toEqual(MODELS[2]);
	});

	it("matches exact id without provider prefix", () => {
		expect(resolveModel(makeRegistry(), "gpt-4o")).toEqual(MODELS[3]);
	});

	it("is case-insensitive on exact id", () => {
		expect(resolveModel(makeRegistry(), "GPT-4o")).toEqual(MODELS[3]);
	});

	it("matches via id substring", () => {
		expect(resolveModel(makeRegistry(), "haiku")).toEqual(MODELS[2]);
		expect(resolveModel(makeRegistry(), "sonnet")).toEqual(MODELS[1]);
	});

	it("matches via name substring when id substring misses", () => {
		// 'Gemini' appears in the model name but not in the id.
		expect(resolveModel(makeRegistry(), "Gemini")).toEqual(MODELS[4]);
	});

	it("returns undefined for unknown model", () => {
		expect(resolveModel(makeRegistry(), "definitely-not-a-real-model")).toBeUndefined();
	});

	it("returns undefined when registry is empty", () => {
		expect(resolveModel(makeRegistry([]), "haiku")).toBeUndefined();
	});

	it("only resolves against models with configured auth (getAvailable)", () => {
		// Auth only configured for opus — even though sonnet is in MODELS, it isn't
		// returned by getAvailable() so fuzzy can't reach it.
		const registry = makeRegistry([MODELS[0]!]);
		expect(resolveModel(registry, "sonnet")).toBeUndefined();
	});
});

describe("describeAvailableModels", () => {
	it("returns explanatory text when registry is empty", () => {
		expect(describeAvailableModels(makeRegistry([]))).toBe("No models with configured auth.");
	});

	it("lists up to 5 models as provider/id pairs", () => {
		const text = describeAvailableModels(makeRegistry());
		expect(text).toMatch(/^Available: /);
		expect(text).toContain("anthropic/claude-opus-4-6");
		expect(text).toContain("openai/gpt-4o");
	});

	it("appends a '… (N more)' suffix when more than 5 models exist", () => {
		const many = Array.from({ length: 8 }, (_, i) => ({
			id: `m${i}`,
			name: `Model ${i}`,
			provider: "p",
		}));
		const text = describeAvailableModels(makeRegistry(many));
		// First 5 listed, 3 more elided
		expect(text).toContain("p/m0");
		expect(text).toContain("p/m4");
		expect(text).not.toContain("p/m5");
		expect(text).toContain("(3 more)");
	});

	it("does not append the 'more' suffix when count is exactly 5", () => {
		const exactly5 = MODELS.slice(0, 5);
		const text = describeAvailableModels(makeRegistry(exactly5));
		expect(text).not.toContain("more");
	});
});

describe("getLastAssistantText", () => {
	// session.messages is the only field we use — the rest of AgentSession is irrelevant.
	// Assistant content is always an array of typed parts (pi-ai `AssistantMessage`).
	function fakeSession(messages: unknown[]): AgentSession {
		return { messages } as AgentSession;
	}

	it("returns empty string when there are no messages", () => {
		expect(getLastAssistantText(fakeSession([]))).toBe("");
	});

	it("returns empty string when no assistant message exists", () => {
		expect(
			getLastAssistantText(
				fakeSession([
					{ role: "user", content: "hi" },
					{ role: "toolResult", content: [{ type: "text", text: "ok" }] },
				]),
			),
		).toBe("");
	});

	it("concatenates text parts from an array-content assistant message", () => {
		expect(
			getLastAssistantText(
				fakeSession([
					{
						role: "assistant",
						content: [
							{ type: "text", text: "part one " },
							{ type: "toolCall", name: "bash" },
							{ type: "text", text: "part two" },
						],
					},
				]),
			),
		).toBe("part one part two");
	});

	it("walks backward and returns the most recent assistant message", () => {
		expect(
			getLastAssistantText(
				fakeSession([
					{ role: "assistant", content: [{ type: "text", text: "first" }] },
					{ role: "user", content: "follow up" },
					{ role: "assistant", content: [{ type: "text", text: "second" }] },
				]),
			),
		).toBe("second");
	});

	it("skips assistant messages that contain only tool calls (no text)", () => {
		expect(
			getLastAssistantText(
				fakeSession([
					{ role: "assistant", content: [{ type: "text", text: "real text" }] },
					{
						role: "assistant",
						content: [{ type: "toolCall", name: "bash" }],
					},
				]),
			),
		).toBe("real text");
	});
});

describe("runSubagentOnce", () => {
	beforeEach(() => {
		mockCreateAgentSession.mockReset();
		mockDefaultResourceLoader.mockReset();
		mockSettingsManagerCreate.mockReset();
		mockSettingsManagerCreate.mockReturnValue(SETTINGS_STUB as any);
	});

	function makeFakeSession() {
		return {
			abort: vi.fn(),
			subscribe: vi.fn(() => vi.fn()),
			prompt: vi.fn().mockResolvedValue(undefined),
			messages: [],
			// The session branch: where a failed turn would be recorded (see runSubagentOnce).
			sessionManager: { getBranch: () => [] },
			bindExtensions: vi.fn(),
			dispose: vi.fn(),
			extensionRunner: { emit: vi.fn().mockResolvedValue(undefined) },
		};
	}

	function makeCtx(projectTrusted = false) {
		return {
			cwd: "/tmp",
			modelRegistry: {
				find: () => MODELS[0],
				getAvailable: () => MODELS,
			},
			sessionManager: {
				getSessionId: () => "test",
			},
			isProjectTrusted: vi.fn(() => projectTrusted),
		} as any;
	}

	it("default: creates subagent with noExtensions=true, noSkills=true, tools=DEFAULT_TOOL_NAMES, no bindExtensions", async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id);

		expect(result.ok).toBe(true);

		// Check DefaultResourceLoader was created with noExtensions: true, noSkills: true
		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noExtensions).toBe(true);
		expect(loaderOptions.noSkills).toBe(true);

		// Check createAgentSession was called with tools: DEFAULT_TOOL_NAMES
		const sessionOptions = firstSessionOptions();
		expect(sessionOptions.tools).toEqual(["bash", "read", "edit", "write", "grep", "find", "ls"]);

		// bindExtensions should NOT have been called
		expect(fakeSession.bindExtensions).not.toHaveBeenCalled();
	});

	it("extensions:true: sets noExtensions=false, noSkills=true, tools=undefined, calls bindExtensions", async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			extensions: true,
		});

		expect(result.ok).toBe(true);

		// Check DefaultResourceLoader was created with noExtensions: false, noSkills: true
		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noExtensions).toBe(false);
		expect(loaderOptions.noSkills).toBe(true);

		// Check createAgentSession was called with tools: undefined
		const sessionOptions = firstSessionOptions();
		expect(sessionOptions.tools).toBeUndefined();

		// bindExtensions should have been called
		expect(fakeSession.bindExtensions).toHaveBeenCalledTimes(1);
	});

	it("skills:true: sets noExtensions=true, noSkills=false, tools=DEFAULT_TOOL_NAMES, no bindExtensions", async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			skills: true,
		});

		expect(result.ok).toBe(true);

		// Check DefaultResourceLoader was created with noExtensions: true, noSkills: false
		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noExtensions).toBe(true);
		expect(loaderOptions.noSkills).toBe(false);

		// Check createAgentSession was called with tools: DEFAULT_TOOL_NAMES
		const sessionOptions = firstSessionOptions();
		expect(sessionOptions.tools).toEqual(["bash", "read", "edit", "write", "grep", "find", "ls"]);

		// bindExtensions should NOT have been called
		expect(fakeSession.bindExtensions).not.toHaveBeenCalled();
	});

	it("extensions:true + skills:true: sets noExtensions=false, noSkills=false, tools=undefined, calls bindExtensions", async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			extensions: true,
			skills: true,
		});

		expect(result.ok).toBe(true);

		// Check DefaultResourceLoader was created with noExtensions: false, noSkills: false
		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noExtensions).toBe(false);
		expect(loaderOptions.noSkills).toBe(false);

		// Check createAgentSession was called with tools: undefined
		const sessionOptions = firstSessionOptions();
		expect(sessionOptions.tools).toBeUndefined();

		// bindExtensions should have been called
		expect(fakeSession.bindExtensions).toHaveBeenCalledTimes(1);
	});

	it('extensions:["pkg"]: filters extensions, sets noExtensions=false, tools=undefined, calls bindExtensions', async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			extensions: ["telegram"],
		});

		expect(result.ok).toBe(true);

		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noExtensions).toBe(false);
		expect(typeof loaderOptions.extensionsOverride).toBe("function");

		// The override keeps only extensions whose path matches a requested name
		// (substring match against the extension path).
		const filtered = loaderOptions.extensionsOverride!({
			extensions: [{ path: "npm:pi-telegram" }, { path: "npm:pi-mcp-adapter" }],
		} as any);
		expect(filtered.extensions.map((e: { path: string }) => e.path)).toEqual(["npm:pi-telegram"]);

		const sessionOptions = firstSessionOptions();
		expect(sessionOptions.tools).toBeUndefined();

		expect(fakeSession.bindExtensions).toHaveBeenCalledTimes(1);
	});

	it('skills:["git"]: filters skills, sets noSkills=false', async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			skills: ["git"],
		});

		expect(result.ok).toBe(true);

		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noSkills).toBe(false);
		expect(typeof loaderOptions.skillsOverride).toBe("function");

		// The override keeps only exactly-named skills — "git" must not match "github".
		const filtered = loaderOptions.skillsOverride!({
			skills: [{ name: "git" }, { name: "github" }, { name: "docs" }],
		} as any);
		expect(filtered.skills.map((s: { name: string }) => s.name)).toEqual(["git"]);

		expect(fakeSession.bindExtensions).not.toHaveBeenCalled();
	});

	it("skills:[]: empty array means none — same as unset", async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			skills: [],
		});

		expect(result.ok).toBe(true);

		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noSkills).toBe(true);
		expect(loaderOptions.skillsOverride).toBeUndefined();

		expect(fakeSession.bindExtensions).not.toHaveBeenCalled();
	});

	it("extensions:[]: empty array means none — same as unset", async () => {
		const fakeSession = makeFakeSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(fakeSession));

		const result = await runSubagentOnce(makeCtx(), "test prompt", MODELS[0]!.id, undefined, {
			extensions: [],
		});

		expect(result.ok).toBe(true);

		// An empty array must not widen the toolset or load extensions.
		const loaderOptions = firstLoaderOptions();
		expect(loaderOptions.noExtensions).toBe(true);
		expect(loaderOptions.extensionsOverride).toBeUndefined();

		const sessionOptions = firstSessionOptions();
		expect(sessionOptions.tools).toEqual(["bash", "read", "edit", "write", "grep", "find", "ls"]);

		expect(fakeSession.bindExtensions).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Shared helpers for the suites below (kept separate from the first suite's so the
// original assertions stay untouched).
// ---------------------------------------------------------------------------

const SETTINGS_STUB = { settingsManager: "stub" };
/** Directory of `src/` — where `subagent.ts` and the entry point live. */
const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));

function hygieneSession() {
	const session = {
		abort: vi.fn(),
		subscribe: vi.fn(() => vi.fn()),
		prompt: vi.fn().mockResolvedValue(undefined),
		messages: [] as unknown[],
		// The session branch is where pi records a failed turn (runSubagentOnce reads it).
		sessionManager: undefined as unknown,
		bindExtensions: vi.fn(),
		dispose: vi.fn(),
		extensionRunner: { emit: vi.fn().mockResolvedValue(undefined) },
	};
	session.sessionManager = { getBranch: () => session.messages.map((message) => ({ type: "message", message })) };
	return session;
}

function hygieneCtx(projectTrusted = false) {
	return {
		cwd: "/tmp",
		modelRegistry: { find: () => MODELS[0], getAvailable: () => MODELS },
		sessionManager: { getSessionId: () => "test" },
		isProjectTrusted: vi.fn(() => projectTrusted),
	} as any;
}

function resetSessionMocks() {
	mockCreateAgentSession.mockReset();
	mockDefaultResourceLoader.mockReset();
	mockSettingsManagerCreate.mockReset();
	mockSettingsManagerCreate.mockReturnValue(SETTINGS_STUB as any);
}

describe("runSubagentOnce — session hygiene", () => {
	beforeEach(resetSessionMocks);

	it("mirrors the parent session's project-trust decision into the subagent settings", async () => {
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));
		await runSubagentOnce(hygieneCtx(false), "p", MODELS[0]!.id);
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));
		await runSubagentOnce(hygieneCtx(true), "p", MODELS[0]!.id);

		expect(mockSettingsManagerCreate.mock.calls[0]).toEqual(["/tmp", "/tmp/agent-dir", { projectTrusted: false }]);
		expect(mockSettingsManagerCreate.mock.calls[1]).toEqual(["/tmp", "/tmp/agent-dir", { projectTrusted: true }]);
		// One settings manager drives both the resource loader and the session, so the
		// trust state cannot diverge between what is loaded and what the session reads.
		expect(mockDefaultResourceLoader.mock.calls[1]![0]!.settingsManager).toBe(SETTINGS_STUB);
		expect(mockCreateAgentSession.mock.calls[1]![0]!.settingsManager).toBe(SETTINGS_STUB);
	});

	it("treats a context that cannot answer the trust question as untrusted", async () => {
		const ctx = hygieneCtx();
		ctx.isProjectTrusted.mockImplementation(() => {
			throw new Error("stale ctx");
		});
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));

		await runSubagentOnce(ctx, "p", MODELS[0]!.id);

		expect(mockSettingsManagerCreate).toHaveBeenCalledWith("/tmp", "/tmp/agent-dir", {
			projectTrusted: false,
		});
	});

	it("flags the subagent's session_start so this extension recognizes its own guest sessions", async () => {
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));

		await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id);

		const event = firstSessionOptions().sessionStartEvent!;
		expect(event).toMatchObject({ type: "session_start", reason: "startup" });
		expect(isSubagentSession(event)).toBe(true);
		expect(isSubagentSession({ type: "session_start", reason: "startup" })).toBe(false);
		expect(isSubagentSession({ type: "session_start", reason: "reload" })).toBe(false);
	});

	it("emits session_shutdown and disposes the subagent session once the prompt is done", async () => {
		const session = hygieneSession();
		mockCreateAgentSession.mockResolvedValue(sessionResult(session));

		const result = await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id);

		expect(result.ok).toBe(true);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({
			type: "session_shutdown",
			reason: "quit",
		});
		expect(session.dispose).toHaveBeenCalledOnce();
		// Teardown happens after the run, never before.
		expect(session.prompt.mock.invocationCallOrder[0]).toBeLessThan(session.dispose.mock.invocationCallOrder[0]!);
	});

	it("still releases the session when the prompt fails", async () => {
		const session = hygieneSession();
		session.prompt.mockRejectedValue(new Error("provider down"));
		mockCreateAgentSession.mockResolvedValue(sessionResult(session));

		const result = await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id);

		expect(result).toEqual({ ok: false, error: "provider down" });
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({
			type: "session_shutdown",
			reason: "quit",
		});
		expect(session.dispose).toHaveBeenCalledOnce();
	});

	it("reports a run that pi ended with an error or an abort as a failure, not as an empty success", async () => {
		// Regression: pi does not reject prompt() when the model call fails. The turn
		// ends on an assistant message whose stopReason says so, which came back as
		// `{ ok: true, text: "" }`: the job was recorded as having run, with no output.
		const cases: Array<[string, string | undefined, string]> = [
			["error", "context_length_exceeded: prompt is too long", "context_length_exceeded: prompt is too long"],
			["error", undefined, "the model run ended with an error"],
			["aborted", undefined, "the run was aborted"],
		];
		for (const [stopReason, errorMessage, error] of cases) {
			resetSessionMocks();
			const session = hygieneSession();
			(session.messages as unknown[]).push({
				role: "assistant",
				content: [{ type: "text", text: "partial output" }],
				stopReason,
				errorMessage,
			});
			mockCreateAgentSession.mockResolvedValue(sessionResult(session));

			expect(await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id)).toEqual({ ok: false, error });
			// A failed run is released like any other.
			expect(session.dispose).toHaveBeenCalledOnce();
		}
	});

	it("a run that ended normally is a success, whatever text it produced", async () => {
		const session = hygieneSession();
		(session.messages as unknown[]).push({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
		mockCreateAgentSession.mockResolvedValue(sessionResult(session));

		expect(await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id)).toEqual({ ok: true, text: "done" });
	});

	it("skips the run entirely when aborted before the session exists", async () => {
		const controller = new AbortController();
		controller.abort();

		const result = await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id, controller.signal);

		expect(result.ok).toBe(false);
		expect(mockCreateAgentSession).not.toHaveBeenCalled();
	});
});

describe("isOwnExtension", () => {
	it("matches the entry point that lives next to this module and nothing else", () => {
		expect(isOwnExtension({ resolvedPath: join(SRC_DIR, "index.ts") })).toBe(true);
		expect(isOwnExtension({ resolvedPath: join(SRC_DIR, "index.js") })).toBe(true);
		expect(isOwnExtension({ resolvedPath: join(SRC_DIR, "src", "index.ts") })).toBe(false);
		expect(isOwnExtension({ resolvedPath: "/elsewhere/pi-mcp/index.ts" })).toBe(false);
		expect(isOwnExtension({ resolvedPath: undefined as unknown as string })).toBe(false);
	});

	it("resolves through symlinks", (ctx) => {
		const dir = mkdtempSync(join(tmpdir(), "own-ext-"));
		try {
			const link = join(dir, "link");
			try {
				symlinkSync(SRC_DIR, link, "dir");
			} catch (error) {
				// Windows makes directory symlinks a privilege (Developer Mode or administrator).
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EPERM" && code !== "EACCES") throw error;
				ctx.skip();
				return;
			}
			expect(isOwnExtension({ resolvedPath: join(link, "index.ts") })).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("runSubagentOnce — extension list hygiene", () => {
	beforeEach(resetSessionMocks);

	it("extensions:true — never loads this extension into its own subagent, keeps the rest", async () => {
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));

		await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id, undefined, { extensions: true });

		const { extensionsOverride } = firstLoaderOptions();
		expect(typeof extensionsOverride).toBe("function");
		const base = {
			extensions: [
				{ path: "npm:pi-mcp-adapter", resolvedPath: "/x/pi-mcp-adapter/index.ts" },
				{ path: "npm:schedule-prompt", resolvedPath: join(SRC_DIR, "index.ts") },
				{ path: "/home/me/.pi/agent/extensions/notes.ts", resolvedPath: "/home/me/.pi/agent/extensions/notes.ts" },
			],
		};
		expect(extensionsOverride!(base as any).extensions.map((e: { path: string }) => e.path)).toEqual([
			"npm:pi-mcp-adapter",
			"/home/me/.pi/agent/extensions/notes.ts",
		]);
	});

	it("extensions:[names] — keeps only the named ones, minus this extension", async () => {
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));

		await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id, undefined, {
			extensions: ["schedule-prompt"],
		});

		const { extensionsOverride } = firstLoaderOptions();
		const base = {
			extensions: [
				{ path: "npm:pi-telegram", resolvedPath: "/x/pi-telegram/index.ts" },
				{ path: "npm:schedule-prompt", resolvedPath: join(SRC_DIR, "index.ts") },
			],
		};
		// Asked for by name and still excluded: a guest copy must never run.
		expect(extensionsOverride!(base as any).extensions).toEqual([]);
	});

	it("extensions disabled — no override is installed at all", async () => {
		mockCreateAgentSession.mockResolvedValue(sessionResult(hygieneSession()));

		await runSubagentOnce(hygieneCtx(), "p", MODELS[0]!.id);

		expect(mockDefaultResourceLoader.mock.calls[0]![0].extensionsOverride).toBeUndefined();
	});
});
