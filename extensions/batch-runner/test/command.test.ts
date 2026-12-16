/**
 * Command-layer tests: drive the real index.ts extension factory with a fake
 * ExtensionAPI / ExtensionCommandContext.
 *
 * - Each test dynamically imports index.ts after vi.resetModules(), isolating
 *   the module-level activeBatch/settledListener between tests;
 * - The fake pi.sendUserMessage models the root session (returns void); the
 *   fresh contexts built by fake newSession/switchSession model
 *   ReplacedSessionContext (sendUserMessage returns a Promise resolving on
 *   settle);
 * - In holdSettle mode nothing settles automatically; tests advance explicitly
 *   via world.settleCurrent(outcome) (orchestration-style tests).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The command layer's diagnostics go through src/debug.ts; capture them here
// instead of letting them reach the real temp directory.
vi.mock("../src/debug.ts", () => ({ debug: vi.fn(), debugLogPath: () => "/unused" }));
import { debug } from "../src/debug.ts";

// ============================================================================
// Fake infrastructure
// ============================================================================

type UiType = "info" | "warning" | "error" | undefined;
type Outcome = "ok" | "error" | "aborted";

interface FakeMessage {
	role: string;
	stopReason?: string;
	errorMessage?: string;
}

interface FakeEntry {
	type: string;
	message?: FakeMessage;
}

interface SessionState {
	sessionFile: string;
	branch: FakeEntry[];
	pending: number;
	idle: boolean;
	resolvers: Array<() => void>;
	returnsPromise: boolean;
	sends: string[];
}

type Completion = { value: string; label: string; description?: string };

interface CommandLike {
	description?: string;
	getArgumentCompletions?: (prefix: string) => Completion[] | Promise<Completion[]> | null;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

interface SetupOpts {
	mode?: string;
	hasUI?: boolean;
	isIdle?: boolean;
	holdSettle?: boolean;
	newSessionCancelled?: boolean;
	selectResponses?: string[];
	/** The `retry` section of the fake pi.getSettings() (unset = the settings carry no retry section). */
	retry?: unknown;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const openWorlds: Array<{ tmp: string }> = [];

const TWO_CONTINUE = "---\n[continue] 任务一\n正文一\n---\n[continue] 任务二\n正文二\n";
const THREE_CONTINUE = `${TWO_CONTINUE}---\n[continue] 任务三\n正文三\n`;

function writeManifest(world: { tmp: string }, name: string, content: string): string {
	const p = path.join(world.tmp, name);
	fs.writeFileSync(p, content, "utf-8");
	return p;
}

const progressPath = (world: { tmp: string }): string => path.join(world.tmp, "list.md.progress.json");
const donePath = (world: { tmp: string }): string => `${progressPath(world)}.done`;
const reportPath = (world: { tmp: string }): string => path.join(world.tmp, "list.md.report.md");

function readDone(world: { tmp: string }): any {
	return JSON.parse(fs.readFileSync(donePath(world), "utf-8"));
}

function savedTask(index: number, mode: "new" | "continue", status: string, extra?: Record<string, unknown>) {
	return { index, mode, title: `任务${index}`, prompt: `正文${index}`, status, attempts: 0, ...extra };
}

function writeProgress(world: { tmp: string }, tasks: unknown[], extra?: Record<string, unknown>): void {
	const state = {
		schemaVersion: 1,
		listFile: path.join(world.tmp, "list.md"),
		batchTitle: "list",
		startedAt: 1_000,
		updatedAt: 1_000,
		retries: 3,
		onExhaust: "pause",
		tasks,
		...(extra ?? {}),
	};
	fs.writeFileSync(progressPath(world), JSON.stringify(state, null, "\t"), "utf-8");
}

const lastNotify = (world: { notifies: Array<{ message: string; type?: UiType }> }) => world.notifies.at(-1)!;

async function setup(worldOpts?: SetupOpts) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "batch-runner-cmd-test-"));
	openWorlds.push({ tmp });

	const world = {
		tmp,
		root: {
			sessionFile: path.join(tmp, "root-session.jsonl"),
			branch: [] as FakeEntry[],
			pending: 0,
			idle: worldOpts?.isIdle ?? true,
			resolvers: [] as Array<() => void>,
			returnsPromise: false,
			sends: [] as string[],
		} as SessionState,
		childSessions: [] as SessionState[],
		sent: [] as Array<{ content: string; options?: { expandPromptTemplates?: boolean }; from: SessionState }>,
		notifies: [] as Array<{ message: string; type?: UiType }>,
		selects: [] as Array<{ title: string; options: string[] }>,
		selectResponses: [...(worldOpts?.selectResponses ?? [])],
		statuses: [] as Array<string | undefined>,
		widgets: [] as Array<string[] | undefined>,
		abortCalls: 0,
		newSessionCalls: [] as Array<{ name: string | undefined; hasSetup: boolean }>,
		appendSessionNames: [] as string[],
		switchCalls: [] as string[],
		settledHandlers: [] as Array<(e: { aborted: boolean }) => void>,
		holdSettle: worldOpts?.holdSettle ?? false,
		newSessionCancelled: worldOpts?.newSessionCancelled ?? false,
		lastSentSession: undefined as SessionState | undefined,
		command: undefined as CommandLike | undefined,
		rootCtx: undefined as any,
		settleCurrent: (outcome: Outcome = "ok"): void => {
			settleSession(world.lastSentSession ?? world.root, outcome);
		},
	};

	function publish(e: { aborted: boolean }): void {
		for (const h of world.settledHandlers) h(e);
	}

	function settleSession(st: SessionState, outcome: Outcome): void {
		st.branch.push({
			type: "message",
			message: {
				role: "assistant",
				stopReason: outcome === "ok" ? "stop" : outcome,
				errorMessage: outcome === "error" ? "模拟错误 boom" : undefined,
			},
		});
		st.idle = true;
		for (const r of st.resolvers.splice(0)) r();
		publish({ aborted: outcome === "aborted" });
	}

	function makeSendFor(st: SessionState): (content: string, options?: { expandPromptTemplates?: boolean }) => void | Promise<void> {
		return (content, options) => {
			world.sent.push({ content, options, from: st });
			st.sends.push(content);
			world.lastSentSession = st;
			st.idle = false;
			const p = new Promise<void>((resolve) => {
				st.resolvers.push(() => resolve());
			});
			if (world.holdSettle) return st.returnsPromise ? p : undefined;
			setTimeout(() => settleSession(st, "ok"), 0);
			return st.returnsPromise ? p : undefined;
		};
	}

	function freshChild(sessionFile?: string): any {
		const st: SessionState = {
			sessionFile: sessionFile ?? path.join(tmp, `session-${world.childSessions.length + 1}.jsonl`),
			branch: [],
			pending: 0,
			idle: true,
			resolvers: [],
			returnsPromise: true,
			sends: [],
		};
		world.childSessions.push(st);
		return makeSessionCtx(st);
	}

	/** The root command context and fresh (ReplacedSessionContext-shaped) contexts share the same structure. */
	function makeSessionCtx(st: SessionState): any {
		return {
			mode: worldOpts?.mode ?? "tui",
			hasUI: worldOpts?.hasUI ?? true,
			cwd: tmp,
			isIdle: () => st.idle,
			hasPendingMessages: () => st.pending > 0,
			waitForIdle: async () => {
				st.pending = 0;
				while (!st.idle) await tick();
			},
			abort: () => {
				world.abortCalls++;
			},
			sendUserMessage: makeSendFor(st),
			sessionManager: {
				getSessionFile: () => st.sessionFile,
				getBranch: () => st.branch,
			},
			ui: {
				select: async (title: string, options: string[]) => {
					world.selects.push({ title, options });
					return world.selectResponses.shift();
				},
				notify: (message: string, type?: UiType) => {
					world.notifies.push({ message, type });
				},
				setStatus: (_key: string, text: string | undefined) => {
					world.statuses.push(text);
				},
				setWidget: (_key: string, content: string[] | undefined) => {
					world.widgets.push(content);
				},
			},
			newSession: async (o: {
				name?: string;
				setup?: (sm: { appendSessionInfo: (n: string) => string }) => Promise<void>;
				withSession: (fresh: unknown) => Promise<void>;
			}) => {
				world.newSessionCalls.push({ name: o.name, hasSetup: typeof o.setup === "function" });
				if (o.setup)
					await o.setup({
						appendSessionInfo: (n: string) => {
							world.appendSessionNames.push(n);
							return n;
						},
					});
				if (world.newSessionCancelled) return { cancelled: true };
				await o.withSession(freshChild());
				return { cancelled: false };
			},
			switchSession: async (p: string, o: { withSession: (fresh: unknown) => Promise<void> }) => {
				world.switchCalls.push(p);
				await o.withSession(freshChild(p));
				return { cancelled: false };
			},
		};
	}

	const pi = {
		on: (event: string, cb: (e: { aborted: boolean }) => void) => {
			if (event === "agent_settled") world.settledHandlers.push(cb);
		},
		registerCommand: (name: string, cmdOpts: CommandLike) => {
			expect(name).toBe("batch");
			world.command = cmdOpts;
		},
		sendUserMessage: (content: string, options?: { expandPromptTemplates?: boolean }) => makeSendFor(world.root)(content, options),
		// Only the `retry` section of pi.getSettings() matters to the command layer.
		getSettings: () => ({ retry: worldOpts?.retry }),
	};

	world.rootCtx = makeSessionCtx(world.root);

	vi.resetModules();
	const mod = await import("../src/index.ts");
	(mod.default as (pi: unknown) => void)(pi);
	const cmd = world.command;
	if (!cmd) throw new Error("/batch command not registered");

	// Default manifest: two "continue" tasks (tests may overwrite the same file).
	writeManifest(world, "list.md", TWO_CONTINUE);
	return { world, cmd, ctx: world.rootCtx };
}

afterEach(() => {
	for (const w of openWorlds.splice(0)) fs.rmSync(w.tmp, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.mocked(debug).mockClear();
});

// ============================================================================
// Routing and no-batch guards
// ============================================================================

describe("command layer: routing and no-batch guards", () => {
	it("empty args → what is missing, above the usage (error)", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("", ctx);
		expect(lastNotify(world).type).toBe("error");
		expect(lastNotify(world).message).toBe(
			"Missing <manifest>.\nUsage:\n  /batch <manifest> [--dry-run] [--start N] [--retries N] [--on-exhaust pause|skip|abort]\n  /batch stop [--now]\n  /batch status",
		);
	});

	it("diagnostics go through src/debug.ts with a [cmd] tag", async () => {
		// Whether anything is written is src/debug.ts's decision (see debug.test.ts);
		// this only pins that the command layer uses it instead of its own writer.
		const { cmd, ctx } = await setup();
		await cmd.handler("list.md --dry-run", ctx);
		expect(vi.mocked(debug)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(debug)).toHaveBeenCalledWith('[cmd] start manifest="list.md" mode=tui activeBatch=null');
	});

	it("stop (no running batch) → No batch is running", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("stop", ctx);
		expect(lastNotify(world).message).toBe("No batch is running");
	});

	it("status (no progress file) → No batch is running or left unfinished", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("status", ctx);
		expect(lastNotify(world).message).toBe("No batch is running or left unfinished");
	});

	it("status (progress file in cwd) → summary notify + widget", async () => {
		const { world, cmd, ctx } = await setup();
		writeProgress(world, [savedTask(1, "new", "ok"), savedTask(2, "continue", "pending")]);
		await cmd.handler("status", ctx);
		expect(lastNotify(world).message).toBe('Batch "list": 1 ok / 1 pending');
		const widget = world.widgets.at(-1)!;
		expect(widget?.[0]).toContain('── Batch "list":');
	});

	it("status (multiple progress files in cwd) → picks the newest mtime, readdir order irrelevant", async () => {
		const { world, cmd, ctx } = await setup();
		writeProgress(world, [savedTask(1, "new", "ok"), savedTask(2, "continue", "ok")]);
		const other = {
			schemaVersion: 1,
			listFile: path.join(world.tmp, "other.md"),
			batchTitle: "other",
			startedAt: 1,
			updatedAt: 1,
			retries: 3,
			onExhaust: "pause",
			tasks: [savedTask(1, "new", "pending")],
		};
		fs.writeFileSync(path.join(world.tmp, "other.md.progress.json"), JSON.stringify(other), "utf-8");
		// Set mtimes explicitly: other is 10s newer than list (removes write-order
		// and timer-resolution flakiness).
		const now = Date.now();
		fs.utimesSync(path.join(world.tmp, "other.md.progress.json"), new Date(now), new Date(now));
		fs.utimesSync(progressPath(world), new Date(now - 10_000), new Date(now - 10_000));

		await cmd.handler("status", ctx);

		expect(lastNotify(world).message).toContain('"other"');
	});
});

// ============================================================================
// Argument validation (all side-effect free)
// ============================================================================

describe("command layer: argument validation (zero side effects)", () => {
	const cases: Array<[string, string]> = [
		// Regression: parseInt used to turn 1.5 into 1 and start the batch there.
		["list.md --foo", 'Unknown option "--foo".'],
		["--dry-run", "Missing <manifest>."],
		["list.md --start", "Missing the value of --start."],
		["list.md --retries", "Missing the value of --retries."],
		["list.md --on-exhaust", "Missing the value of --on-exhaust."],
		["list.md --start 0", "--start: it is below the minimum of 1."],
		["list.md --start abc", '--start: "abc" is not a whole number.'],
		["list.md --start -1", '--start: "-1" is not a whole number.'],
		["list.md --start 1.5", '--start: "1.5" is not a whole number.'],
		["list.md --start +2", '--start: "+2" is not a whole number.'],
		["list.md --start 1e1", '--start: "1e1" is not a whole number.'],
		["list.md --retries -1", '--retries: "-1" is not a whole number.'],
		["list.md --retries abc", '--retries: "abc" is not a whole number.'],
		["list.md --retries 2.9", '--retries: "2.9" is not a whole number.'],
		["list.md --retries 1e3", '--retries: "1e3" is not a whole number.'],
		["list.md --on-exhaust bang", '--on-exhaust takes pause, skip or abort; got "bang".'],
		["list.md extra.md", 'Unexpected argument "extra.md".'],
		["stop extra", 'Unexpected argument "extra".'],
		["nope.md", "Manifest not found"],
		["list.md --dry-run --start 5", "is beyond the"],
	];

	for (const [args, expected] of cases) {
		it(`"${args}" → ${expected}`, async () => {
			const { world, cmd, ctx } = await setup();
			await cmd.handler(args, ctx);
			expect(lastNotify(world).type).toBe("error");
			expect(lastNotify(world).message).toContain(expected);
			expect(world.sent).toHaveLength(0);
			expect(fs.existsSync(progressPath(world))).toBe(false);
		});
	}

	it("--start beyond the task count", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("list.md --start 5", ctx);
		expect(lastNotify(world).message).toBe("--start 5 is beyond the 2 tasks of the manifest");
		expect(world.sent).toHaveLength(0);
	});
});

// ============================================================================
// pi @ file-mention compatibility
// ============================================================================

// pi's editor inserts file completions as `@path` / `@"path with spaces"` and
// the core passes command args to extensions verbatim, so the raw args can
// carry the `@`; the batch must resolve them like plain paths.
describe("command layer: pi @ file-mention compatibility", () => {
	it("@list.md runs like a plain path", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("@list.md", ctx);
		expect(world.sent).toHaveLength(2);
		expect(readDone(world).tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
	});

	it('@"my list.md" (quoted at-prefix, spaced filename) runs like the bare quoted form', async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "my list.md", TWO_CONTINUE);
		await cmd.handler('@"my list.md"', ctx);
		expect(world.sent).toHaveLength(2);
		const done = JSON.parse(fs.readFileSync(path.join(world.tmp, "my list.md.progress.json.done"), "utf-8"));
		expect(done.tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
	});

	it("@list.md --dry-run → preview only, nothing sent", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("@list.md --dry-run", ctx);
		expect(world.sent).toHaveLength(0);
		expect(world.widgets).toHaveLength(0);
		expect(lastNotify(world).message).toContain("Batch preview");
	});

	it("@nope.md → Manifest not found, error cites the normalized (bare) path", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("@nope.md", ctx);
		expect(lastNotify(world).type).toBe("error");
		expect(lastNotify(world).message).toContain(path.join(world.tmp, "nope.md"));
		expect(world.sent).toHaveLength(0);
		expect(fs.existsSync(progressPath(world))).toBe(false);
	});
});

// ============================================================================
// Pre-flight rejections
// ============================================================================

describe("command layer: pre-flight rejections", () => {
	it("print mode without UI → said on stderr: there is nothing to notify", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		const { world, cmd, ctx } = await setup({ mode: "print", hasUI: false });
		await cmd.handler("list.md", ctx);
		expect(world.notifies).toEqual([]);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy).toHaveBeenCalledWith("/batch requires interactive mode");
	});

	it("rpc mode (with a UI, but no terminal) → notify only, nothing on stderr", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		const { world, cmd, ctx } = await setup({ mode: "rpc", hasUI: true });
		await cmd.handler("list.md", ctx);
		expect(lastNotify(world).type).toBe("error");
		expect(lastNotify(world).message).toBe("/batch requires interactive mode");
		expect(spy).not.toHaveBeenCalled();
	});

	it("stop and status need no terminal: they run wherever there is something to show", async () => {
		const stopped = await setup({ mode: "rpc", hasUI: true });
		await stopped.cmd.handler("stop", stopped.ctx);
		expect(lastNotify(stopped.world).message).toBe("No batch is running");
	});

	it("agent busy (not idle) → refuses to start", async () => {
		const { world, cmd, ctx } = await setup({ isIdle: false });
		await cmd.handler("list.md", ctx);
		expect(lastNotify(world).message).toBe("The agent is running; wait until it is idle before starting a batch");
		expect(world.sent).toHaveLength(0);
	});
});

// ============================================================================
// Manifest read errors
// ============================================================================

describe("command layer: manifest read errors", () => {
	it("path is a directory → Could not read the manifest", async () => {
		const { world, cmd, ctx } = await setup();
		fs.mkdirSync(path.join(world.tmp, "dir.md"));
		await cmd.handler("dir.md", ctx);
		expect(lastNotify(world).type).toBe("error");
		expect(lastNotify(world).message).toContain("Could not read the manifest");
		expect(world.sent).toHaveLength(0);
	});

	it("manifest without separators → Could not parse the manifest", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "broken.md", "只有说明\n没有任务\n");
		await cmd.handler("broken.md", ctx);
		expect(lastNotify(world).message).toContain("Could not parse the manifest");
		expect(world.sent).toHaveLength(0);
	});
});

// ============================================================================
// dry-run preview and paths with spaces
// ============================================================================

describe("command layer: dry-run preview", () => {
	const NAMED_MANIFEST = [
		"---",
		"[new] 任务一",
		"正文一",
		"---",
		"[continue] 任务二",
		"正文二",
		"---",
		"[new]",
		"name: 专项",
		"优化导出模块性能",
		"正文三",
		"",
	].join("\n");

	it("preview notice, session-name annotations, no persistent widget, and zero side effects", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "list.md", NAMED_MANIFEST);
		await cmd.handler("list.md --dry-run", ctx);

		expect(world.widgets).toHaveLength(0);
		const lines = lastNotify(world).message.split("\n");
		expect(lines[0]).toContain("Batch preview · list.md · 3 tasks");
		expect(lines[1]).toBe("[new]  1 任务一");
		expect(lines[2]).toContain("[continue]");
		expect(lines[2]).toContain("任务二");
		expect(lines[3]).toContain("session name: 专项");
		expect(lastNotify(world).message).toContain("Dry run: 3 tasks listed, none executed");
		expect(world.sent).toHaveLength(0);
		expect(fs.existsSync(progressPath(world))).toBe(false);
	});

	it("--start 2: header notes the start, earlier tasks annotated as skipped", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "list.md", NAMED_MANIFEST);
		await cmd.handler("list.md --dry-run --start 2", ctx);

		expect(world.widgets).toHaveLength(0);
		const lines = lastNotify(world).message.split("\n");
		expect(lines[0]).toContain("starting at 2");
		expect(lines[1]).toContain("(skipped by --start)");
		expect(world.sent).toHaveLength(0);
	});

	it("path with spaces (double-quoted) + dry-run", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "my tasks.md", TWO_CONTINUE);
		await cmd.handler('"my tasks.md" --dry-run', ctx);
		expect(world.widgets).toHaveLength(0);
		const lines = lastNotify(world).message.split("\n");
		expect(lines[0]).toContain("Batch preview · my tasks.md · 2 tasks");
	});
});

// ============================================================================
// Tab completion
// ============================================================================

describe("command layer: tab completion", () => {
	/** What the user picks from, as the lines pi would make of them. */
	async function suggestions(cmd: CommandLike, typed: string): Promise<string[] | null> {
		return (await cmd.getArgumentCompletions?.(typed))?.map((item) => item.value) ?? null;
	}

	it("a new word: the subcommands, help, the options, and the .md/.txt files of the directory; other files excluded", async () => {
		const { world, cmd } = await setup();
		fs.writeFileSync(path.join(world.tmp, "notes.txt"), "x", "utf-8");
		fs.writeFileSync(path.join(world.tmp, "image.png"), "x", "utf-8");
		const spy = vi.spyOn(process, "cwd").mockReturnValue(world.tmp);
		expect(await suggestions(cmd, "")).toEqual([
			"stop ",
			"status ",
			"help ",
			"--dry-run ",
			"--start ",
			"--retries ",
			"--on-exhaust ",
			"list.md ",
			"notes.txt ",
		]);
		spy.mockRestore();
	});

	it('"st" → only stop/status', async () => {
		const { cmd } = await setup();
		const spy = vi.spyOn(process, "cwd").mockReturnValue("/nonexistent-batch-runner-test");
		expect(await suggestions(cmd, "st")).toEqual(["stop ", "status "]);
		spy.mockRestore();
	});

	it('"zzz" → null (no candidates)', async () => {
		const { cmd } = await setup();
		const spy = vi.spyOn(process, "cwd").mockReturnValue("/nonexistent-batch-runner-test");
		expect(await suggestions(cmd, "zzz")).toBeNull();
		spy.mockRestore();
	});

	it("the options after the manifest, each once, and the choices of --on-exhaust", async () => {
		const { cmd } = await setup();
		const spy = vi.spyOn(process, "cwd").mockReturnValue("/nonexistent-batch-runner-test");
		expect(await suggestions(cmd, "list.md --st")).toEqual(["list.md --start "]);
		expect(await suggestions(cmd, "list.md --dry-run -")).toEqual([
			"list.md --dry-run --start ",
			"list.md --dry-run --retries ",
			"list.md --dry-run --on-exhaust ",
			"list.md --dry-run --help ",
			"list.md --dry-run -h ",
		]);
		expect(await suggestions(cmd, "list.md --on-exhaust ")).toEqual([
			"list.md --on-exhaust pause ",
			"list.md --on-exhaust skip ",
			"list.md --on-exhaust abort ",
		]);
		expect(await suggestions(cmd, "stop --n")).toEqual(["stop --now "]);
		spy.mockRestore();
	});

	it("a file name with spaces comes in quotes, and a typed opening quote is replaced with it", async () => {
		const { world, cmd } = await setup();
		fs.writeFileSync(path.join(world.tmp, "my tasks.md"), "x", "utf-8");
		const spy = vi.spyOn(process, "cwd").mockReturnValue(world.tmp);

		expect(await suggestions(cmd, "my")).toEqual(['"my tasks.md" ']);
		// The suggestion replaces everything typed so far, the opening quote included.
		expect(await suggestions(cmd, '"my ta')).toEqual(['"my tasks.md" ']);
		spy.mockRestore();
	});
});

// ============================================================================
// Normal execution and artifacts
// ============================================================================

describe("command layer: normal execution and artifacts", () => {
	it("2 continue tasks all succeed: send options / report / progress rename / status-bar cleanup", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("list.md", ctx);

		expect(world.sent).toHaveLength(2);
		expect(world.sent.map((s) => s.content)).toEqual(["正文一", "正文二"]);
		expect(world.sent[0]!.options).toEqual({ expandPromptTemplates: true });
		expect(fs.existsSync(progressPath(world))).toBe(false);
		expect(fs.existsSync(donePath(world))).toBe(true);
		expect(fs.existsSync(reportPath(world))).toBe(true);
		const done = readDone(world);
		expect(done.tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
		expect(world.statuses.at(-1)).toBeUndefined();
		const summary = world.notifies.at(-1)!;
		expect(summary.message).toBe('Batch "list": 2 ok');
		expect(summary.type).toBe("info");
	});

	it("--start 2: task 1 marked skipped, the rest execute", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "list.md", THREE_CONTINUE);
		await cmd.handler("list.md --start 2", ctx);

		const done = readDone(world);
		expect(done.tasks[0]).toMatchObject({ status: "skipped", error: "skipped by --start 2" });
		expect(done.tasks.map((t: any) => t.status)).toEqual(["skipped", "ok", "ok"]);
		expect(world.sent.map((s) => s.content)).toEqual(["正文二", "正文三"]);
	});

	it("CLI options persist: --retries 2 --on-exhaust abort", async () => {
		const { world, cmd, ctx } = await setup();
		await cmd.handler("list.md --retries 2 --on-exhaust abort", ctx);
		const done = readDone(world);
		expect(done.retries).toBe(2);
		expect(done.onExhaust).toBe("abort");
	});

	it("a new task with name: → newSession receives the name and setup writes the session name", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "list.md", "---\n[new]\nname: 专项A\n标题A\n正文A\n---\n[continue] 跟进\n正文B\n");
		await cmd.handler("list.md", ctx);

		// adaptCtx converts name into a setup closure: the raw ctx.newSession
		// never sees a name field — the only channel is setup →
		// appendSessionInfo (pins the wiring).
		expect(world.newSessionCalls).toEqual([{ name: undefined, hasSetup: true }]);
		expect(world.appendSessionNames).toEqual(["专项A"]);
		expect(world.childSessions[0]!.sends).toEqual(["正文A", "正文B"]);
		expect(readDone(world).tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
	});

	it("a new task without name → unnamed (no setup)", async () => {
		const { world, cmd, ctx } = await setup();
		writeManifest(world, "list.md", "---\n[new] 无名任务\n正文\n");
		await cmd.handler("list.md", ctx);

		expect(world.newSessionCalls).toEqual([{ name: undefined, hasSetup: false }]);
		expect(world.appendSessionNames).toEqual([]);
		expect(readDone(world).tasks[0]!.status).toBe("ok");
	});
});

// ============================================================================
// Default retries from pi's settings
// ============================================================================

describe("command layer: default retries from pi's settings", () => {
	it("without --retries, a new batch takes retry.maxRetries from the settings", async () => {
		const { world, cmd, ctx } = await setup({ retry: { enabled: true, maxRetries: 5 } });
		await cmd.handler("list.md", ctx);
		expect(readDone(world).retries).toBe(5);
	});

	it("retry.maxRetries 0 in the settings is honored", async () => {
		const { world, cmd, ctx } = await setup({ retry: { maxRetries: 0 } });
		await cmd.handler("list.md", ctx);
		expect(readDone(world).retries).toBe(0);
	});

	it("retry.enabled false → built-in default 3, whatever maxRetries says", async () => {
		const { world, cmd, ctx } = await setup({ retry: { enabled: false, maxRetries: 0 } });
		await cmd.handler("list.md", ctx);
		expect(readDone(world).retries).toBe(3);
	});

	it("an invalid retry.maxRetries (pi does not validate settings.json) → built-in default 3", async () => {
		const { world, cmd, ctx } = await setup({ retry: { maxRetries: "5" } });
		await cmd.handler("list.md", ctx);
		expect(readDone(world).retries).toBe(3);
	});

	it("an empty retry section behaves as before (built-in default 3)", async () => {
		const { world, cmd, ctx } = await setup({ retry: {} });
		await cmd.handler("list.md", ctx);
		expect(readDone(world).retries).toBe(3);
	});

	it("--retries overrides the settings for this run", async () => {
		const { world, cmd, ctx } = await setup({ retry: { maxRetries: 5 } });
		await cmd.handler("list.md --retries 1", ctx);
		expect(readDone(world).retries).toBe(1);
	});

	it("resume without --retries keeps the saved value even though the settings changed since", async () => {
		const { world, cmd, ctx } = await setup({ retry: { maxRetries: 2 }, selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "pending")], {
			retries: 5,
		});
		await cmd.handler("list.md", ctx);

		expect(readDone(world).retries).toBe(5);
		expect(world.notifies.some((n) => n.message.includes("--retries="))).toBe(false);
	});

	it("resume with --retries overrides both the saved value and the settings, and says so", async () => {
		const { world, cmd, ctx } = await setup({ retry: { maxRetries: 5 }, selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "pending")], {
			retries: 4,
		});
		await cmd.handler("list.md --retries 0", ctx);

		expect(readDone(world).retries).toBe(0);
		expect(world.notifies.some((n) => n.message.includes("Resuming:") && n.message.includes("--retries=0 overrides the saved setting"))).toBe(
			true,
		);
	});
});

// ============================================================================
// Resume from breakpoint
// ============================================================================

describe("command layer: resume from breakpoint", () => {
	it("choosing cancel → cancelled, zero sends, progress untouched", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Cancel"] });
		writeProgress(world, [savedTask(1, "new", "ok"), savedTask(2, "continue", "pending")]);
		await cmd.handler("list.md", ctx);

		expect(lastNotify(world).message).toBe("Cancelled");
		expect(world.sent).toHaveLength(0);
		expect(fs.existsSync(progressPath(world))).toBe(true);
		expect(fs.existsSync(donePath(world))).toBe(false);
	});

	it("choosing restart → old .done backed up as .bak, all tasks rerun", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Start over from the beginning"] });
		fs.writeFileSync(donePath(world), "old", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok"), savedTask(2, "continue", "pending")]);
		await cmd.handler("list.md", ctx);

		expect(fs.readdirSync(world.tmp).filter((f) => f.endsWith(".bak"))).toHaveLength(1);
		expect(world.sent.map((s) => s.content)).toEqual(["正文一", "正文二"]);
		expect(readDone(world).tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
	});

	it("choosing resume but task counts mismatch → error, nothing executes", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		writeProgress(world, [savedTask(1, "new", "ok"), savedTask(2, "continue", "ok"), savedTask(3, "continue", "pending")]);
		await cmd.handler("list.md", ctx);

		expect(lastNotify(world).type).toBe("error");
		expect(lastNotify(world).message).toContain("different number of tasks than the saved progress");
		expect(world.sent).toHaveLength(0);
	});

	it('breakpoint on a "new" task → continues directly from that task', async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		writeManifest(world, "list.md", "---\n[new] 任务一\n正文一\n---\n[new] 任务二\n正文二\n");
		writeProgress(world, [savedTask(1, "new", "ok"), savedTask(2, "new", "pending")]);
		await cmd.handler("list.md", ctx);

		expect(world.newSessionCalls).toHaveLength(1);
		expect(world.switchCalls).toHaveLength(0);
		expect(world.sent.map((s) => s.content)).toEqual(["正文二"]);
		expect(readDone(world).tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
	});

	it('breakpoint on a "continue" task with the previous session file present → switchSession restores it', async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "pending")]);
		await cmd.handler("list.md", ctx);

		expect(world.switchCalls).toEqual([prevSession]);
		expect(world.sent.map((s) => s.content)).toEqual(["正文二"]);
		expect(world.sent[0]!.from.sessionFile).toBe(prevSession);
		expect(readDone(world).tasks[1]).toMatchObject({ status: "ok", sessionFile: prevSession });
	});

	it("previous session file missing → warning and fallback to a fresh session", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		writeProgress(world, [
			savedTask(1, "new", "ok", { sessionFile: path.join(world.tmp, "missing.jsonl") }),
			savedTask(2, "continue", "pending"),
		]);
		await cmd.handler("list.md", ctx);

		const warning = world.notifies.find((n) => n.type === "warning" && n.message.includes("continues from is gone"));
		expect(warning).toBeTruthy();
		expect(world.newSessionCalls).toHaveLength(1);
		expect(readDone(world).tasks[1]!.status).toBe("ok");
	});

	it("breakpoint task left running → resets then succeeds; counters reset on first start (pinned)", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "running", { attempts: 2 })]);
		await cmd.handler("list.md", ctx);

		expect(readDone(world).tasks[1]).toMatchObject({ status: "ok", attempts: 1 });
	});

	it("explicit --retries/--on-exhaust on resume override the saved config and say so", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "pending")], {
			retries: 5,
			onExhaust: "abort",
		});
		await cmd.handler("list.md --retries 0 --on-exhaust skip", ctx);

		expect(readDone(world).retries).toBe(0);
		expect(readDone(world).onExhaust).toBe("skip");
		expect(world.notifies.some((n) => n.message.includes("Resuming:") && n.message.includes("--retries=0"))).toBe(true);
		expect(world.notifies.some((n) => n.message.includes("--on-exhaust=skip"))).toBe(true);
	});

	it("resume without explicit options keeps the saved config (no silent fallback to defaults, no notice)", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "pending")], {
			retries: 5,
			onExhaust: "abort",
		});
		await cmd.handler("list.md", ctx);

		expect(readDone(world).retries).toBe(5);
		expect(readDone(world).onExhaust).toBe("abort");
		expect(world.notifies.some((n) => n.message.includes("Resuming:："))).toBe(false);
	});

	it("--start is ignored on resume with a notice (the breakpoint decides the start)", async () => {
		const { world, cmd, ctx } = await setup({ selectResponses: ["Resume from where it stopped"] });
		const prevSession = path.join(world.tmp, "prev.jsonl");
		fs.writeFileSync(prevSession, "{}", "utf-8");
		writeProgress(world, [savedTask(1, "new", "ok", { sessionFile: prevSession }), savedTask(2, "continue", "pending")]);
		await cmd.handler("list.md --start 2", ctx);

		expect(world.notifies.some((n) => n.message.includes("--start ignored"))).toBe(true);
		// Still resumes from the breakpoint (task 2).
		expect(world.sent.map((s) => s.content)).toEqual(["正文二"]);
	});
});

// ============================================================================
// Runtime intervention (orchestration: holdSettle with manual settling)
// ============================================================================

describe("command layer: runtime intervention (orchestration)", () => {
	it("a second /batch while running is rejected; the original batch finishes", async () => {
		const { world, cmd, ctx } = await setup({ holdSettle: true });
		const first = cmd.handler("list.md", ctx);
		await vi.waitFor(() => expect(world.sent).toHaveLength(1), { timeout: 5_000 });

		await cmd.handler("list.md", ctx);
		expect(lastNotify(world).message).toContain("A batch is already running");

		world.settleCurrent("ok");
		await vi.waitFor(() => expect(world.sent).toHaveLength(2), { timeout: 5_000 });
		world.settleCurrent("ok");
		await first;

		expect(readDone(world).tasks.map((t: any) => t.status)).toEqual(["ok", "ok"]);
	}, 15_000);

	it("/batch stop: stops after the current task ends naturally (no further advancing)", async () => {
		const { world, cmd, ctx } = await setup({ holdSettle: true });
		const first = cmd.handler("list.md", ctx);
		await vi.waitFor(() => expect(world.sent).toHaveLength(1), { timeout: 5_000 });

		await cmd.handler("stop", ctx);
		expect(lastNotify(world).message).toContain("The batch stops once the current task ends");

		world.settleCurrent("ok");
		await first;

		const done = readDone(world);
		expect(done.tasks.map((t: any) => t.status)).toEqual(["ok", "pending"]);
		expect(world.sent).toHaveLength(1);
		expect(world.notifies.some((n) => n.message.includes("1 pending"))).toBe(true);
	}, 15_000);

	it("/batch stop --now: aborts the current task and terminates the batch", async () => {
		const { world, cmd, ctx } = await setup({ holdSettle: true });
		const first = cmd.handler("list.md", ctx);
		await vi.waitFor(() => expect(world.sent).toHaveLength(1), { timeout: 5_000 });

		await cmd.handler("stop --now", ctx);
		expect(lastNotify(world).message).toContain("Aborting the current task and stopping the batch");
		expect(world.abortCalls).toBe(1);

		world.settleCurrent("aborted");
		await first;

		const done = readDone(world);
		expect(done.tasks[0]).toMatchObject({ status: "failed", error: "Batch stopped (stop --now)" });
		expect(done.tasks[1]!.status).toBe("pending");
	}, 15_000);
});
