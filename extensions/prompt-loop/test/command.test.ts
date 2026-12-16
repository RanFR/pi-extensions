import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import promptLoopExtension from "../src/index.ts";
import type { LoopConfig } from "../src/types.ts";

/** Every engine the command created, with whether it was started. */
const engines = vi.hoisted(() => [] as Array<{ config: LoopConfig; started: boolean }>);

// The command layer is what is under test: the engine is replaced by one that only records.
vi.mock("../src/engine.ts", () => ({
	LoopEngine: class {
		private readonly record;
		constructor(deps: { config: LoopConfig }) {
			this.record = { config: deps.config, started: false };
			engines.push(this.record);
		}
		start() {
			this.record.started = true;
		}
		isActive() {
			return false;
		}
		getSnapshot() {
			return undefined;
		}
		requestStop() {}
		onSettled() {}
		shutdown() {}
	},
}));

type Options = {
	description?: string;
	getArgumentCompletions?: (typed: string) => Promise<Array<{ value: string }>> | null;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
};
interface Notice {
	message: string;
	type: string | undefined;
}

let dir: string;

/** A pi that keeps what was registered, and a context that keeps what was shown. */
function setup(mode: "tui" | "print" = "tui") {
	const commands = new Map<string, Options>();
	const notices: Notice[] = [];
	const pi = {
		registerCommand: (name: string, options: Options) => void commands.set(name, options),
		sendUserMessage: vi.fn(),
		on: () => () => {},
	};
	promptLoopExtension(pi as unknown as ExtensionAPI);
	const ctx = {
		mode,
		hasUI: mode !== "print",
		cwd: dir,
		model: { id: "mock", provider: "mock" },
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort: () => {},
		sessionManager: { getBranch: () => [] },
		ui: { notify: (message: string, type?: string) => void notices.push({ message, type }), setStatus: () => {}, setWidget: () => {} },
		newSession: async () => ({ cancelled: false }),
	} as unknown as ExtensionCommandContext;
	/** Runs `/loop` with `args`, the way pi does. */
	const run = (args = "") => commands.get("loop")!.handler(args, ctx);
	/** What the user would pick from, as the lines pi would make of them. */
	const completions = async (typed: string) => (await commands.get("loop")!.getArgumentCompletions?.(typed))?.map((item) => item.value) ?? null;
	return { notices, commands, run, completions, pi };
}

const USAGE = [
	"Usage:",
	"  /loop <interval> [--count N] [--duration D] [--new] [--file <path>] [prompt]",
	"  /loop status",
	"  /loop stop [--now]",
].join("\n");

beforeEach(() => {
	engines.length = 0;
	dir = mkdtempSync(join(tmpdir(), "prompt-loop-command-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("/loop: the line in the / menu and the help", () => {
	it("is called by its interval, its options, its prompt, or its subcommands", () => {
		expect(setup().commands.get("loop")?.description).toBe(
			"<interval> [options] [prompt] | status | stop [--now] — Send a prompt again and again, at a fixed interval",
		);
	});

	it("shows the help for help, --help and -h, and starts nothing", async () => {
		const { notices, run } = setup();
		for (const args of ["help", "--help", "-h"]) {
			notices.length = 0;
			await run(args);
			expect(notices).toHaveLength(1);
			expect(notices[0]?.type).toBe("info");
			expect(notices[0]?.message).toContain("/loop — Send a prompt again and again, at a fixed interval");
			expect(notices[0]?.message).toContain(USAGE);
			// The value stands once, after the last spelling.
			expect(notices[0]?.message).toMatch(/^ {2}--count, --max, -n N {2,}Stop after this many runs$/m);
		}
		expect(engines).toEqual([]);
	});
});

describe("/loop <interval> [options] <prompt>", () => {
	it("reads the interval, the options, and the prompt as typed, flags inside it included", async () => {
		const { run } = setup();
		await run("5m --count 10 --duration 2h --new run vitest --reporter verbose");
		expect(engines).toEqual([
			{
				config: {
					intervalMs: 300_000,
					maxCount: 10,
					maxDurationMs: 7_200_000,
					newSession: true,
					prompt: "run vitest --reporter verbose",
					promptSource: "inline",
				},
				started: true,
			},
		]);
	});

	it("reads the options by their aliases, wherever they come", async () => {
		const { run } = setup();
		await run("-n 3 -d 10m 30s p");
		expect(engines[0]?.config).toEqual({
			intervalMs: 30_000,
			maxCount: 3,
			maxDurationMs: 600_000,
			newSession: false,
			prompt: "p",
			promptSource: "inline",
		});
	});

	it("reads the prompt from --file, also when pi's file completion put a @ in front of the path", async () => {
		writeFileSync(join(dir, "my-task.md"), "  Check the build.  \n");
		const { run } = setup();
		await run("30s --file @my-task.md");
		expect(engines[0]?.config).toEqual({ intervalMs: 30_000, newSession: false, prompt: "Check the build.", promptSource: "my-task.md" });
		await run("30s -f my-task.md");
		expect(engines[1]?.config.promptSource).toBe("my-task.md");
	});

	it("takes what follows -- literally, and one word in quotes as it is", async () => {
		const { run } = setup();
		await run("1m -- - check item 1");
		expect(engines[0]?.config.prompt).toBe("- check item 1");
		await run('1m "check item 1"');
		expect(engines[1]?.config.prompt).toBe("check item 1");
	});

	it("reports a prompt file that cannot be read, or that is empty", async () => {
		writeFileSync(join(dir, "empty.md"), "   \n");
		const { notices, run } = setup();
		await run("5m --file missing.md");
		expect(notices.at(-1)?.type).toBe("error");
		expect(notices.at(-1)?.message).toContain('Failed to read prompt file "missing.md":');
		await run("5m --file empty.md");
		expect(notices.at(-1)).toEqual({ message: 'Prompt file "empty.md" is empty.', type: "error" });
		expect(engines).toEqual([]);
	});

	it("refuses what it cannot read, with what is wrong above the usage", async () => {
		const { notices, run } = setup();
		const cases: Array<[string, string]> = [
			["", "Missing <interval>."],
			["invalid hello", '<interval>: "invalid" is not a duration; write one like 30s, 5m, 1h or 1h30m.'],
			["5m", "Missing <prompt>: write it on the command line, or name a file with --file."],
			["5m --count 0 hello", "--count: it is below the minimum of 1."],
			["5m --count x hello", '--count: "x" is not a whole number.'],
			["5m --duration 25d hello", "--duration: it cannot exceed 24d."],
			["5m --file a.md inline text", "Name a file with --file, or write the prompt on the command line: not both."],
			['5m --file ""', "--file names no file."],
			["5m --unknown hello", 'Unknown option "--unknown".'],
			["5m --count", "Missing the value of --count."],
		];
		for (const [args, problem] of cases) {
			notices.length = 0;
			await run(args);
			expect(notices, JSON.stringify(args)).toEqual([{ message: `${problem}\n${USAGE}`, type: "error" }]);
		}
		expect(engines).toEqual([]);
	});
});

describe("/loop status and /loop stop", () => {
	it("say when there is no loop", async () => {
		const { notices, run } = setup();
		await run("status");
		expect(notices.at(-1)).toEqual({ message: "No prompt loop has been started yet.", type: "info" });
		await run("stop");
		expect(notices.at(-1)).toEqual({ message: "No active prompt loop to stop.", type: "info" });
		await run("stop --now");
		expect(notices.at(-1)?.message).toBe("No active prompt loop to stop.");
	});

	it("refuse what the subcommands have no place for", async () => {
		const { notices, run } = setup();
		await run("status extra");
		expect(notices.at(-1)?.message).toBe(`Unexpected argument "extra".\n${USAGE}`);
		await run("stop --bad");
		expect(notices.at(-1)?.message).toBe(`Unknown option "--bad".\n${USAGE}`);
	});
});

describe("/loop outside a UI", () => {
	it("says on stderr that it needs one, and starts nothing", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let written: string[];
		try {
			const { run } = setup("print");
			await run("5m p");
			// Read before the spy is restored: restoring forgets what was logged.
			written = error.mock.calls.map(([line]) => line);
		} finally {
			error.mockRestore();
		}
		expect(written).toEqual(["/loop requires interactive mode"]);
		expect(engines).toEqual([]);
	});
});

describe("/loop: completion", () => {
	it("offers the subcommands by their first letters", async () => {
		const { completions } = setup();
		// In the order they are declared.
		expect(await completions("st")).toEqual(["status ", "stop "]);
		expect(await completions("status -")).toEqual(["status --help ", "status -h "]);
	});

	it("offers the options after a dash, each once, by long name or alias", async () => {
		const { completions } = setup();
		expect(await completions("5m --d")).toEqual(["5m --duration "]);
		expect(await completions("-")).toEqual(["--count ", "--duration ", "--new ", "--file ", "--help ", "-h "]);
		expect(await completions("--new --n")).toBeNull();
		expect(await completions("stop --n")).toEqual(["stop --now "]);
	});

	it("offers nothing once the prompt has begun", async () => {
		const { completions } = setup();
		expect(await completions("5m run vitest --rep")).toBeNull();
	});

	it("offers the files of the directory for --file", async () => {
		writeFileSync(join(dir, "check.md"), "x");
		const spy = vi.spyOn(process, "cwd").mockReturnValue(dir);
		const { completions } = setup();
		const offered = await completions("--file ch");
		spy.mockRestore();
		expect(offered).toEqual(["--file check.md "]);
	});
});
