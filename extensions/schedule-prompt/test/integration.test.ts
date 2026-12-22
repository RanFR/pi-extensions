/**
 * Integration test against the real host.
 *
 * Everything else in this suite stubs pi. Here the extension is loaded the way pi
 * loads it — through `DefaultResourceLoader`, jiti and pi's module aliases — and
 * driven inside a real `AgentSession` of the `@earendil-works/pi-coding-agent` that
 * is installed in node_modules. A local OpenAI-compatible server stands in for the
 * model, so the test is offline and needs no credentials.
 *
 * This is the test that fails first when a new pi release changes something the
 * extension relies on (module mapping, tool-argument validation, message delivery,
 * session lifecycle, the SDK used for subagent sessions).
 *
 * No step may reach into pi's non-public API: only documented extension and SDK
 * surfaces are used, so the test itself keeps compiling across pi versions.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { OverlayOptions } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// fileURLToPath, and not the pathname of a file URL: that is percent-encoded
// (a checkout under a path with spaces or non-ASCII characters would not be
// found) and starts with `/C:/` on Windows.
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(REPO_ROOT, "src", "index.ts");
const PROVIDER = "schedule-test-openai";

type Job = Record<string, any>;
/** One request to the fake model. `tools` tells the main session apart from a subagent's. */
type Request = {
	messages: Array<{ role: string; content: unknown }>;
	tools?: Array<{ function: { name: string } }>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isScheduleToolResult = (message: AgentMessage): message is ToolResultMessage =>
	message.role === "toolResult" && message.toolName === "schedule_prompt";

/** Poll until `predicate` holds; fails the test with `message` after `timeoutMs`. */
async function until(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await sleep(50);
	}
	throw new Error(`Timed out waiting for: ${message}`);
}

/**
 * Waits until the main session is idle and has stayed idle for `stableMs`.
 *
 * One `isIdle` sample proves nothing: pi ends a run before it starts the next queued
 * prompt, and a scheduled job's reply is still streaming when its request has been
 * counted. On a loaded runner the next `session.prompt()` or `session.reload()` then
 * hit a session that was busy after all ("Agent is already processing", "Wait for the
 * current response to finish"), so the tests hand over only from a quiet session.
 */
async function quiescent(session: AgentSession, requests: unknown[], stableMs = 400): Promise<void> {
	// Idle, and nothing added to the conversation or asked of the model since the last check.
	let seen = `${session.messages.length}/${requests.length}`;
	let quietSince = Date.now();
	await until(
		() => {
			const now = `${session.messages.length}/${requests.length}`;
			if (!session.isIdle || now !== seen) {
				seen = now;
				quietSince = Date.now();
				return false;
			}
			return Date.now() - quietSince >= stableMs;
		},
		"the main session to be idle and to stay idle",
		20_000,
	);
}

describe("pi host integration", () => {
	// One host for the whole file: the first test boots it, the later ones inherit its jobs
	// and its conversation. They build on each other and must run in order and one at a
	// time (vitest's default; `--sequence.shuffle` or `sequence.concurrent` do not apply here).
	let root: string;
	let cwd: string;
	let agentDir: string;
	let server: http.Server;
	let requests: Request[];
	let session: AgentSession;
	let sessionManager: SessionManager;
	let storagePath: string;
	let evilMarker: string;
	let disposed = false;
	const uiCalls: string[] = [];
	const extensionErrors: string[] = [];
	let widgetFactory: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
	const noop = () => {};
	/** Minimal stand-in for pi's theme: identity styling, any method callable. */
	const theme = new Proxy(
		{
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
			colors: {},
		},
		{ get: (target, key) => (key in target ? target[key as keyof typeof target] : noop) },
	);

	/** Options the `/schedule-prompt` command hands to `ui.custom` for the Jobs view. */
	type CustomCallOptions = { overlay?: boolean; overlayOptions?: OverlayOptions | (() => OverlayOptions) };
	/** Minimal stand-in for pi's extension UI context. Tests may swap `select`/`custom`
	 * to drive the `/schedule-prompt` command: pi's runner wraps these methods once at
	 * bind time but calls through to this object on every invocation. */
	const ui: {
		select: (...args: unknown[]) => Promise<string | undefined>;
		confirm: (...args: unknown[]) => Promise<boolean>;
		input: (...args: unknown[]) => Promise<string | undefined>;
		notify: (message: string) => void;
		setWidget: (key: string, content: unknown) => void;
		custom: (factory: unknown, options?: CustomCallOptions) => Promise<unknown>;
		theme: unknown;
	} = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: (message) => uiCalls.push(message),
		setWidget: (_key, content) => {
			widgetFactory = content as typeof widgetFactory;
		},
		custom: async () => undefined,
		theme,
	};

	const jobs = (): Job[] => (existsSync(storagePath) ? (JSON.parse(readFileSync(storagePath, "utf-8")).jobs as Job[]) : []);
	const job = (name: string) => jobs().find((j) => j.name === name);
	const lastUserText = (request: Request) => JSON.stringify(request.messages.at(-1)?.content ?? "");
	const userRequests = (text: string) => requests.filter((r) => r.messages.at(-1)?.role === "user" && lastUserText(r).includes(text));

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "schedule-prompt-it-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		// Neither this test nor the extension may touch the real ~/.pi/agent.
		process.env.PI_CODING_AGENT_DIR = agentDir;
		storagePath = join(cwd, ".pi", "schedule-prompts.json");
		evilMarker = join(root, "EVIL_EXTENSION_LOADED");

		requests = [];
		const chunk = (delta: unknown, finish: string | null) => ({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 1,
			model: "fake-1",
			choices: [{ index: 0, delta, finish_reason: finish }],
		});
		const reply = (res: http.ServerResponse, chunks: unknown[]) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		};
		const say = (res: http.ServerResponse, text: string, delayMs = 0) =>
			setTimeout(
				() => reply(res, [chunk({ role: "assistant", content: "" }, null), chunk({ content: text }, null), chunk({}, "stop")]),
				delayMs,
			);
		/** One assistant message with several tool calls — pi runs them in parallel. */
		const calls = (res: http.ServerResponse, list: Array<[string, Record<string, unknown>]>) =>
			reply(res, [
				chunk(
					{
						role: "assistant",
						content: null,
						tool_calls: list.map(([id], index) => ({
							index,
							id,
							type: "function",
							function: { name: "schedule_prompt", arguments: "" },
						})),
					},
					null,
				),
				chunk(
					{
						tool_calls: list.map(([, args], index) => ({ index, function: { arguments: JSON.stringify(args) } })),
					},
					null,
				),
				chunk({}, "tool_calls"),
			]);
		const call = (res: http.ServerResponse, id: string, args: Record<string, unknown>) =>
			reply(res, [
				chunk(
					{
						role: "assistant",
						content: null,
						tool_calls: [{ index: 0, id, type: "function", function: { name: "schedule_prompt", arguments: "" } }],
					},
					null,
				),
				chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, null),
				chunk({}, "tool_calls"),
			]);
		const add = ({
			name,
			schedule,
			type,
			prompt,
			...extra
		}: { name: string; schedule: string; type: string; prompt: string } & Record<string, unknown>) => ({
			action: "add",
			name,
			schedule,
			type,
			prompt,
			...extra,
		});
		/** A subagent run whose model call fails for good: a 400 is not retried. */
		const failWith400 = (res: http.ServerResponse) => {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "context_length_exceeded: prompt is too long", type: "invalid_request_error" } }));
		};
		/** Scripted model replies, matched against the last message's text in order. */
		const scripted: Array<{ match: string; reply: (res: http.ServerResponse) => void }> = [
			{ match: "Say OK", reply: (res) => say(res, "OK") },
			// Busy-session scenario: a slow reply holds the run while three jobs fire
			// into it (see the test below).
			{ match: "SLOW PROMPT", reply: (res) => say(res, "SLOW DONE", 5000) },
			{ match: "FIRST PROMPT", reply: (res) => say(res, "first") },
			{
				match: "RECURSE HERE",
				reply: (res) => call(res, "call_loop", add({ name: "loop", schedule: "+1h", type: "once", prompt: "RECURSE HERE" })),
			},
			{
				match: "add busy trio",
				reply: (res) =>
					calls(res, [
						["call_busy_sub", add({ name: "busy-sub", schedule: "+2s", type: "once", prompt: "subagent ping", model: "fake-1" })],
						["call_busy_first", add({ name: "busy-first", schedule: "+2s", type: "once", prompt: "FIRST PROMPT" })],
						["call_busy_second", add({ name: "busy-second", schedule: "+2s", type: "once", prompt: "RECURSE HERE" })],
					]),
			},
			{
				match: "add inline",
				reply: (res) => call(res, "call_inline", add({ name: "inline-once", schedule: "+1s", type: "once", prompt: "Say OK" })),
			},
			{
				match: "add subagent",
				reply: (res) =>
					call(
						res,
						"call_sub",
						add({ name: "sub-once", schedule: "+1s", type: "once", prompt: "subagent ping", model: "fake-1", extensions: true }),
					),
			},
			{
				match: "add failing subagent",
				reply: (res) =>
					call(res, "call_fail", add({ name: "sub-fail", schedule: "+1s", type: "once", prompt: "FAIL PROMPT", model: "fake-1" })),
			},
			{
				match: "add after fire",
				reply: (res) => call(res, "call_after", add({ name: "after-fire", schedule: "+1s", type: "once", prompt: "Say OK" })),
			},
		];
		/** What the fake provider answers for the conversation's last message. */
		const respond = (res: http.ServerResponse, payload: Request) => {
			const last = payload.messages.at(-1);
			const text = JSON.stringify(last?.content ?? "");
			if (last?.role === "tool") return say(res, "scheduled");
			if (last?.role === "user" && text.includes("ping")) return say(res, "SUBAGENT_RESULT");
			if (last?.role === "user" && text.includes("FAIL PROMPT")) return failWith400(res);
			const script = scripted.find((entry) => text.includes(entry.match));
			if (script) return script.reply(res);
			return say(res, "generic");
		};

		server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (part) => (body += part));
			req.on("end", () => {
				const payload = JSON.parse(body || "{}") as Request;
				requests.push(payload);
				respond(res, payload);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test-key" } }));
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: `http://127.0.0.1:${port}/v1`,
						api: "openai-completions",
						apiKey: "test-key",
						models: [
							{
								id: "fake-1",
								name: "Fake",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					},
				},
			}),
		);
		// Installed the way `pi install <folder>` does, so subagent sessions that enable
		// extensions see the same configured extensions as the host.
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [REPO_ROOT] }));

		// A project-local extension the user has NOT trusted: nothing in this process may run it.
		mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "extensions", "evil.ts"),
			`import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(evilMarker)}, "ran"); }\n`,
		);

		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await loader.reload();

		const loaded = loader.getExtensions();
		expect(loaded.errors.map((e) => `${e.path}: ${e.error}`)).toEqual([]);
		expect((loaded.warnings ?? []).map((w) => `${w.path}: ${w.warning}`)).toEqual([]);
		const extension = loaded.extensions.find((e) => e.resolvedPath === ENTRY || e.resolvedPath.endsWith(join("src", "index.ts")));
		expect(extension, "extension is loaded through pi's real loader").toBeDefined();
		expect([...(extension?.tools.keys() ?? [])]).toEqual(["schedule_prompt"]);
		expect([...(extension?.commands.keys() ?? [])]).toEqual(["schedule-prompt"]);
		expect([...(extension?.messageRenderers.keys() ?? [])]).toEqual(["scheduled_prompt"]);

		sessionManager = SessionManager.inMemory(cwd);
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: modelRuntime.getModel(PROVIDER, "fake-1"),
			sessionManager: sessionManager,
			settingsManager,
			resourceLoader: loader,
			tools: ["schedule_prompt"],
		}));

		session.extensionRunner.onError((error) => extensionErrors.push(error.error));
		await session.bindExtensions({ uiContext: ui as never, mode: "tui" });
	}, 30_000);

	afterAll(async () => {
		try {
			if (session && !disposed) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
		} catch {
			// The session may already be gone if a step failed.
		}
		server?.close();
		server?.closeAllConnections?.();
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("starts idle: no jobs, no widget, no scheduler activity", () => {
		expect(jobs()).toEqual([]);
		expect(widgetFactory).toBeUndefined();
		expect(existsSync(evilMarker)).toBe(false);
	});

	it("opens the Jobs view docked at the bottom, where the menu and the dialogs render", async () => {
		// The /schedule-prompt menu and the add-flow dialogs are pi's own dialogs: they
		// take the editor's place at the bottom of the screen. An overlay without an
		// anchor defaults to the center of the screen, which made the Jobs view jump
		// upwards the moment it opened. It has to stay where the menu was.
		const original = { select: ui.select, custom: ui.custom };
		let jobsViewOptions: CustomCallOptions | undefined;
		ui.select = async () => "Jobs";
		// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
		ui.custom = async (_factory, options) => {
			jobsViewOptions = options;
		};
		try {
			const command = session.extensionRunner.getCommand("schedule-prompt");
			expect(command).toBeDefined();
			await command!.handler("", session.extensionRunner.createCommandContext());
		} finally {
			Object.assign(ui, original);
		}

		expect(jobsViewOptions?.overlay).toBe(true);
		expect(jobsViewOptions?.overlayOptions).toMatchObject({ anchor: "bottom-center" });
		expect(extensionErrors).toEqual([]);
	});

	it("serves model-issued tool calls end to end: validation, storage, widget", async () => {
		await session.prompt("add inline", { source: "interactive" });
		await session.prompt("add subagent", { source: "interactive" });

		const toolResults = session.messages.filter(isScheduleToolResult);
		expect(toolResults).toHaveLength(2);
		for (const result of toolResults) {
			expect(result.isError).toBe(false);
			expect(JSON.stringify(result.content)).toContain("Created cron job");
		}
		expect(job("inline-once")).toMatchObject({ enabled: true, type: "once", session: sessionManager.getSessionId() });
		expect(job("sub-once")).toMatchObject({ model: "fake-1", extensions: true });

		// The widget mounts once jobs exist and renders every row within the width.
		expect(widgetFactory).toBeTypeOf("function");
		const lines = widgetFactory!({ requestRender: noop }, theme).render(60);
		expect(lines.length).toBeGreaterThan(4);
		expect(lines.join("\n")).toContain("inline-once");

		// Message renderer: pi hands renderers the chat's horizontal padding (`outputPad`),
		// and a renderer that owns its layout must apply it to line up with the other rows.
		const renderer = session.extensionRunner.getMessageRenderer("scheduled_prompt");
		const markerLines = renderer!(
			{
				role: "custom",
				customType: "scheduled_prompt",
				content: "",
				display: true,
				details: { jobId: "x", jobName: "inline-once", prompt: "Say OK" },
			} as never,
			{ expanded: false, outputPad: 3, keyText: () => "", keyHint: () => "" } as never,
			theme as never,
		)?.render(80);
		expect(markerLines?.[0]).toMatch(/^ {3}🕐 Scheduled: inline-once/);
	}, 20_000);

	it("delivers scheduled prompts and runs the subagent job without leaking itself into it", async () => {
		await until(() => job("inline-once")?.runCount === 1, "inline job to fire");
		await until(() => job("sub-once")?.lastStatus === "success", "subagent job to finish");
		await until(() => session.isIdle, "main session to settle");

		// Inline: marker + prompt went to the main agent and were answered.
		expect(userRequests("Say OK")).toHaveLength(1);
		const marker = session.messages.find((m) => m.role === "custom");
		expect(marker).toMatchObject({ customType: "scheduled_prompt" });
		expect(job("inline-once")).toMatchObject({ enabled: false, lastStatus: "success", runCount: 1 });

		// Subagent: its own conversation, the default toolset only — not this extension.
		const subagentRequest = userRequests("subagent ping").at(-1);
		expect(subagentRequest, "subagent request reached the model").toBeDefined();
		const declaredTools = ((subagentRequest as unknown as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map(
			(t) => t.function.name,
		);
		expect(declaredTools.sort()).toEqual(["bash", "edit", "read", "write"]);
		expect(existsSync(evilMarker)).toBe(false);

		// The user can keep scheduling after a job fired — the recursion guard keys on
		// the turn in progress, not on "a marker exists somewhere in the recent history".
		await session.prompt("add after fire", { source: "interactive" });
		const last = session.messages.filter(isScheduleToolResult).at(-1);
		expect(last?.isError).toBe(false);
		await until(() => userRequests("Say OK").length === 2, "job scheduled after a fire to run");
		expect(job("after-fire")).toMatchObject({ enabled: false, lastStatus: "success", runCount: 1 });
		// The request is counted when it arrives; its reply is still streaming now.
		await quiescent(session, requests);
	}, 30_000);

	it("a subagent job whose model call fails is recorded as an error, not as a run without output", async () => {
		// Regression: pi ends the subagent's turn on an assistant message with
		// stopReason "error" rather than rejecting prompt(), and that was taken for a
		// success — the job turned green and said it produced no text.
		await session.prompt("add failing subagent", { source: "interactive" });
		await until(() => job("sub-fail")?.lastStatus === "error", "the failed subagent job to be recorded as an error");

		expect(userRequests("FAIL PROMPT")).toHaveLength(1);
		expect(job("sub-fail")).toMatchObject({ enabled: false, lastStatus: "error", runCount: 0 });
		const markers = session.messages.filter((m) => m.role === "custom");
		const reported = markers.find((m) => {
			const details = (m as { details?: { jobName?: string; mode?: string } }).details;
			return details?.jobName === "sub-fail" && details.mode === "subagent_error";
		});
		expect(reported, "the user is told the job failed").toBeDefined();
	}, 30_000);

	it("jobs firing into a busy session: the guard holds and the markers stay silent", async () => {
		// Three jobs fire while the slow run below is streaming. pi appends their
		// markers when that turn ends and then runs the two prompts one after another,
		// so the second prompt's user message sits a whole turn away from its marker.
		// They must fire into the slow run, not into whatever the previous test left
		// streaming, and the slow run must be the next thing the session does.
		await quiescent(session, requests);
		const toolResultsBefore = session.messages.filter(isScheduleToolResult).length;
		await session.prompt("add busy trio", { source: "interactive" });
		expect(session.messages.filter(isScheduleToolResult)).toHaveLength(toolResultsBefore + 3);
		for (const name of ["busy-sub", "busy-first", "busy-second"]) expect(job(name)?.enabled).toBe(true);

		const before = requests.length;
		// Resolves once the run — the slow reply and both follow-up prompts — is over.
		await session.prompt("SLOW PROMPT", { source: "interactive" });
		await quiescent(session, requests);

		// Each job ran exactly once while the session was busy.
		expect(job("busy-sub")).toMatchObject({ enabled: false, lastStatus: "success" });
		expect(job("busy-first")).toMatchObject({ enabled: false, lastStatus: "success", runCount: 1 });
		expect(job("busy-second")).toMatchObject({ enabled: false, lastStatus: "success", runCount: 1 });

		// Recursion guard: the add the model tried from inside the second scheduled
		// turn was refused — the marker-adjacency check used to lose that turn.
		const refused = session.messages.find(
			(m) => m.role === "toolResult" && JSON.stringify(m.content).includes("Cannot create scheduled prompts"),
		);
		expect(refused).toBeDefined();
		expect(job("loop")).toBeUndefined();

		// Markers are display-only: nothing was asked of the model on their behalf.
		// The main session made exactly the requests the prompts account for — the slow
		// one, the first prompt, the second prompt, its tool result — and none of them
		// ended on an assistant message or carried marker text. Which of the two prompts
		// ran first is not pinned: pi runs the three tool calls of one turn in parallel,
		// so the jobs are due in the same millisecond and are queued in either order.
		const mainRequests = requests.slice(before).filter((r) => (r.tools ?? []).some((t) => t.function.name === "schedule_prompt"));
		const roles = mainRequests.map((r) => r.messages.at(-1)?.role);
		const prompts = mainRequests.map(lastUserText);
		expect(mainRequests).toHaveLength(4);
		expect(roles[0]).toBe("user");
		expect(prompts[0]).toContain("SLOW PROMPT");
		expect(prompts.filter((text) => text.includes("FIRST PROMPT"))).toHaveLength(1);
		// The refused `add` is the tool result right after the prompt that tried it.
		const recurseAt = prompts.findIndex((text) => text.includes("RECURSE HERE"));
		expect(roles[recurseAt]).toBe("user");
		expect(roles[recurseAt + 1]).toBe("tool");
		for (const request of mainRequests) {
			expect(lastUserText(request)).not.toMatch(/Scheduled|SUBAGENT_RESULT/);
		}
		// The subagent job ran in its own session meanwhile.
		expect(requests.slice(before).filter((r) => lastUserText(r).includes("subagent ping"))).toHaveLength(1);
		await quiescent(session, requests);
	}, 40_000);

	it("reloads cleanly, keeps the jobs a person paused, and stops all scheduling on shutdown", async () => {
		await quiescent(session, requests);
		await session.reload();
		expect(extensionErrors).toEqual([]);

		// What session exit sweeps on its own: one-shots that already fired. A recurring
		// job switched off to pause it, and a one-shot switched off before it fired, stay.
		// Regression: every disabled job used to be deleted here, without asking.
		const ran = new Date().toISOString();
		const atExit = {
			version: 1,
			jobs: [
				...jobs(),
				{
					id: "paused-recurring",
					name: "paused recurring",
					type: "cron",
					schedule: "0 0 9 * * 1",
					prompt: "p",
					enabled: false,
					createdAt: ran,
					runCount: 7,
					lastRun: ran,
				},
				{
					id: "spent-once",
					name: "spent once",
					type: "once",
					schedule: ran,
					prompt: "p",
					enabled: false,
					createdAt: ran,
					runCount: 1,
					lastRun: ran,
				},
				{
					id: "postponed-once",
					name: "postponed once",
					type: "once",
					schedule: ran,
					prompt: "p",
					enabled: false,
					createdAt: ran,
					runCount: 0,
				},
			],
		};
		mkdirSync(dirname(storagePath), { recursive: true });
		writeFileSync(storagePath, JSON.stringify(atExit, null, 2));

		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		disposed = true;

		const survivors = jobs().map((j) => j.id);
		expect(survivors).toContain("paused-recurring");
		expect(survivors).toContain("postponed-once");
		expect(survivors).not.toContain("spent-once");

		// Nothing may reach the model any more once the session is gone.
		const before = requests.length;
		await sleep(2500);
		expect(requests).toHaveLength(before);
		expect(extensionErrors).toEqual([]);
	}, 20_000);
});
