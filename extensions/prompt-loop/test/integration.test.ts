/**
 * prompt-loop inside a real pi host: pi's loader, pi's session and — for `--new` — pi's
 * own session-replacement wiring (the runtime host print-mode.js and rpc-mode.js use).
 * Only the model is a local fake.
 *
 * The fake leg in engine.test.ts answers every call. These tests are about what the real
 * host does between two calls: it invalidates the command context a `--new` loop is still
 * holding while the replacement is in flight, and it refuses a prompt outright when no
 * model is selected, without ever settling the run the loop believes it started.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentSession,
	type AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PROVIDER = "prompt-loop-it";
const EXTENSION_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LOOP_PROMPT = "LOOP PROMPT";
/** Generous: the loop runs on a one-second interval and every run is a round trip. */
const LOOP_TIMEOUT_MS = 30_000;

const noop = () => {};
/** Minimal stand-in for pi's theme: identity styling, any method callable. */
const theme = new Proxy(
	{ fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text, colors: {} },
	{ get: (target, key) => (key in target ? target[key as keyof typeof target] : noop) },
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `predicate` holds; fails the test with `message` after `timeoutMs`. */
async function until(predicate: () => boolean, message: string, timeoutMs = LOOP_TIMEOUT_MS): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(50);
	}
	throw new Error(`Timed out waiting for: ${message}`);
}

/** One pi runtime host: the extension installed, a fake model behind it, and the notices its UI received. */
interface Host {
	runtime: AgentSessionRuntime;
	notices: string[];
	extensionErrors: string[];
	/** How many session replacements (rebinds) the host has gone through. */
	rebinds(): number;
	dispose(): Promise<void>;
	start(): Promise<void>;
	prompt(text: string): Promise<void>;
	session(): AgentSession;
}

describe("prompt-loop in a real pi host", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let server: http.Server;
	let modelRuntime: ModelRuntime;
	let fakeBaseUrl: string;
	let loopRequests = 0;
	/** Exceptions that escaped into the process from extension timers, and rejections nobody handled. */
	const uncaught: string[] = [];
	const unhandled: string[] = [];
	const onUncaught = (error: unknown) => uncaught.push(error instanceof Error ? error.message : String(error));
	const onUnhandled = (reason: unknown) => unhandled.push(reason instanceof Error ? reason.message : String(reason));

	/**
	 * The wiring pi's own modes use: a runtime host that replaces sessions, rebound after each
	 * replacement. `models` and `agentDir` together replace the registry and the agent
	 * directory, for a host whose provider is not usable yet.
	 */
	function host(options: { withModel: boolean; agentDir?: string; models?: ModelRuntime }): Host {
		const notices: string[] = [];
		const extensionErrors: string[] = [];
		let rebinds = 0;
		const ui = {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			notify: (message: string) => notices.push(String(message).split("\n")[0]),
			setStatus: noop,
			setWidget: noop,
			theme,
		};
		const models = options.models ?? modelRuntime;
		const model = options.withModel ? models.getModel(PROVIDER, "fake-1") : undefined;
		const dir = options.agentDir ?? agentDir;
		const createRuntime = async (options: { cwd: string; agentDir: string; sessionManager: SessionManager }) => {
			const settingsManager = SettingsManager.create(options.cwd, options.agentDir, { projectTrusted: false });
			const services = await createAgentSessionServices({
				cwd: options.cwd,
				agentDir: options.agentDir,
				modelRuntime: models,
				settingsManager,
				resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true },
			});
			const created = await createAgentSessionFromServices({ services, sessionManager: options.sessionManager, model });
			return { ...created, services, diagnostics: [] };
		};
		let runtime: AgentSessionRuntime;
		let current: AgentSession;
		const actions = () => ({
			waitForIdle: () => current.waitForIdle(),
			newSession: (options: Parameters<AgentSessionRuntime["newSession"]>[0]) => runtime.newSession(options),
		});
		const bind = async () => {
			current = runtime.session;
			rebinds += 1;
			await current.bindExtensions({
				mode: "tui",
				uiContext: ui as never,
				commandContextActions: actions() as never,
				onError: (error) => extensionErrors.push(`${error.event}: ${error.error}`),
			});
		};
		return {
			get runtime() {
				return runtime;
			},
			notices,
			extensionErrors,
			rebinds: () => rebinds,
			async start() {
				runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir: dir, sessionManager: SessionManager.inMemory(cwd) });
				runtime.setRebindSession(bind);
				await bind();
			},
			prompt: (text) => current.prompt(text, { source: "interactive" }),
			session: () => current,
			dispose: () => runtime.dispose(),
		};
	}

	const loopNotices = (h: Host) => h.notices.filter((message) => message.startsWith("Prompt loop"));

	/**
	 * What pi would need to pick a real provider on its own: a model or provider named in the
	 * environment, and a key to go with it. A developer running the tests from inside pi has
	 * all of that; the session that must start without a model then came up with the real one.
	 */
	const scrubbed = new Map<string, string | undefined>();
	for (const key of Object.keys(process.env)) {
		if (key === "PI_MODEL" || key === "PI_PROVIDER" || key.endsWith("_API_KEY")) {
			scrubbed.set(key, process.env[key]);
			delete process.env[key];
		}
	}

	beforeAll(async () => {
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);
		root = mkdtempSync(join(tmpdir(), "prompt-loop-it-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		// Neither this test nor the extension may touch the real ~/.pi/agent.
		process.env.PI_CODING_AGENT_DIR = agentDir;

		server = http.createServer((request, response) => {
			let body = "";
			request.on("data", (part) => (body += part));
			request.on("end", () => {
				const last = JSON.parse(body || "{}").messages?.at(-1);
				if (last?.role === "user" && JSON.stringify(last.content ?? "").includes(LOOP_PROMPT)) loopRequests += 1;
				const chunk = (delta: unknown, finish: string | null) => ({
					id: "chatcmpl-test",
					object: "chat.completion.chunk",
					created: 1,
					model: "fake-1",
					choices: [{ index: 0, delta, finish_reason: finish }],
				});
				setTimeout(() => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					for (const c of [chunk({ role: "assistant", content: "" }, null), chunk({ content: "done" }, null), chunk({}, "stop")]) {
						response.write(`data: ${JSON.stringify(c)}\n\n`);
					}
					response.write("data: [DONE]\n\n");
					response.end();
				}, 100);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		fakeBaseUrl = `http://127.0.0.1:${port}/v1`;

		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test-key" } }));
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: fakeBaseUrl,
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
		// Installed the way `pi install <folder>` does.
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [EXTENSION_ROOT] }));
		modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
	});

	afterAll(async () => {
		process.off("uncaughtException", onUncaught);
		process.off("unhandledRejection", onUnhandled);
		for (const [key, value] of scrubbed) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		server.closeAllConnections?.();
		server.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("runs in the current session and finishes on max-count", async () => {
		const h = host({ withModel: true });
		await h.start();
		await h.prompt("hello");
		await h.session().waitForIdle();
		loopRequests = 0;

		await h.prompt(`/loop 1s --count 2 -- ${LOOP_PROMPT}`);
		await until(() => loopNotices(h).some((m) => m.includes("finished (max-count): 2 completed")), "the loop to finish");

		expect(loopRequests).toBe(2);
		expect(h.rebinds()).toBe(1);
		expect(uncaught).toEqual([]);
		expect(unhandled).toEqual([]);
		expect(h.extensionErrors).toEqual([]);
		await h.runtime.dispose();
	});

	it("--new: replaces the session for every run without the loop touching the context pi invalidated", async () => {
		// Regression: between pi tearing the old session down and handing over the new one, the
		// loop's one-second UI refresh still used the old command context. pi throws on that
		// ("This extension ctx is stale after session replacement"), from a timer, which takes
		// the whole TUI down with it.
		const h = host({ withModel: true });
		await h.start();
		await h.prompt("hello");
		await h.session().waitForIdle();
		loopRequests = 0;
		uncaught.length = 0;
		unhandled.length = 0;

		await h.prompt(`/loop 1s --count 3 --new -- ${LOOP_PROMPT}`);
		await until(() => loopNotices(h).some((m) => m.includes("finished (max-count): 3 completed")), "the --new loop to finish");
		// Give a refresh that was already queued behind the last replacement time to fire.
		await sleep(1200);

		expect(loopRequests).toBe(3);
		expect(h.rebinds()).toBe(4);
		expect(uncaught).toEqual([]);
		expect(unhandled).toEqual([]);
		expect(h.extensionErrors).toEqual([]);
		await h.runtime.dispose();
	});

	it("a prompt pi refuses without telling the loop (no API key) is reported and retried, instead of leaving the loop running forever", async () => {
		// Regression: pi.sendUserMessage only reports a refused prompt elsewhere and resolves.
		// Nothing ever settled the run, so the loop sat in `running` for good — also after the
		// key arrived. A session always has a model in practice (pi takes the registry's only
		// one), so the refusal reproduced here is the missing API key.
		const fresh = join(root, "agent-without-key");
		mkdirSync(fresh);
		writeFileSync(join(fresh, "settings.json"), JSON.stringify({ packages: [EXTENSION_ROOT] }));
		writeFileSync(
			join(fresh, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: fakeBaseUrl,
						api: "openai-completions",
						models: [{ id: "fake-1", name: "Fake", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
					},
				},
			}),
		);
		// No apiKey in models.json, no auth.json: pi refuses every prompt for this provider.
		const noKey = await ModelRuntime.create({
			authPath: join(fresh, "auth.json"),
			modelsPath: join(fresh, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const h = host({ withModel: true, agentDir: fresh, models: noKey });
		await h.start();
		loopRequests = 0;
		uncaught.length = 0;
		unhandled.length = 0;

		// Two runs: the first is refused, the second comes after the key arrived.
		await h.prompt(`/loop 1s --count 2 -- ${LOOP_PROMPT}`);
		const refusal = () => loopNotices(h).find((m) => m.includes("was not started"));
		await until(() => refusal() !== undefined, "the refused run to be reported");
		expect(refusal()).toContain("/model");
		expect(loopRequests).toBe(0);
		// pi did report it, only not to the loop.
		expect(h.extensionErrors).toHaveLength(1);
		expect(h.extensionErrors[0]).toContain("No API key found for");

		// The loop is still alive and the next interval gets through.
		await noKey.setRuntimeApiKey(PROVIDER, "test-key");
		await until(
			() => loopNotices(h).some((m) => m.includes("finished (max-count): 2 completed, errors: 1")),
			"the loop to finish after the key arrived",
		);
		expect(loopRequests).toBe(1);
		expect(uncaught).toEqual([]);
		expect(unhandled).toEqual([]);
		await h.runtime.dispose();
	});
});
