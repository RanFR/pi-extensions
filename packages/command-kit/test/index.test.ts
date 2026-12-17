import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { argumentless, command, sub, UsageError, wholeNumber } from "../src/index.ts";

type Options = Omit<RegisteredCommand, "name" | "sourceInfo">;
interface Notice {
	message: string;
	type: string | undefined;
}

/** A pi that keeps what was registered, and a context that keeps what was shown. */
function host(mode: "tui" | "rpc" | "print" = "tui") {
	const commands = new Map<string, Options>();
	const notices: Notice[] = [];
	const pi: Pick<ExtensionAPI, "registerCommand"> = {
		registerCommand: (name, options) => void commands.set(name, options),
	};
	const ctx = {
		mode,
		hasUI: mode !== "print",
		ui: { notify: (message: string, type?: string) => void notices.push({ message, type }) },
	} as unknown as ExtensionCommandContext;
	/** Runs a command the way pi does. */
	const run = (name: string, args = "") => commands.get(name)!.handler(args, ctx);
	const completions = async (name: string, typed: string) =>
		(await Promise.resolve(commands.get(name)!.getArgumentCompletions?.(typed)))?.map((item) => item.value) ?? null;
	return { pi, notices, commands, run, completions };
}

const CLEAR = { summary: "Empty the conversation", flags: { purge: "For good" } } as const;
const CLEAR_HELP = ["/clear — Empty the conversation", "", "Usage:", "  /clear [--purge]", "", "Options:", "  --purge  For good"].join("\n");

describe("command", () => {
	it("names the commands that take nothing, for the contract that checks them", () => {
		const { pi } = host();
		command(pi, "bare", { summary: "Toggles", run: () => {} });
		command(pi, "flagged", { ...CLEAR, run: () => {} });
		command(pi, "worded", { summary: "Takes a text", rest: { name: "text", description: "", optional: true }, run: () => {} });
		command(pi, "with-sub", { summary: "s", subs: { go: sub({ run: () => {} }) }, run: () => {} });
		expect(argumentless.has("bare")).toBe(true);
		for (const name of ["flagged", "worded", "with-sub"]) expect(argumentless.has(name), name).toBe(false);
	});
	it("registers the command under its name, with the line of the / menu", () => {
		const { pi, commands } = host();
		command(pi, "clear", { ...CLEAR, run: () => {} });
		expect([...commands.keys()]).toEqual(["clear"]);
		expect(commands.get("clear")?.description).toBe("[--purge] — Empty the conversation");
	});

	it("shows the help for help, --help and -h, and runs nothing", async () => {
		const { pi, notices, run } = host();
		const action = vi.fn();
		command(pi, "clear", { ...CLEAR, run: action });
		for (const args of ["help", "--help", "-h"]) {
			notices.length = 0;
			await run("clear", args);
			expect(notices).toEqual([{ message: CLEAR_HELP, type: "info" }]);
		}
		expect(action).not.toHaveBeenCalled();
	});

	it("shows what is wrong above the usage, and runs nothing", async () => {
		const { pi, notices, run } = host();
		const action = vi.fn();
		command(pi, "clear", { ...CLEAR, run: action });
		await run("clear", "later");
		expect(notices).toEqual([{ message: 'Unexpected argument "later".\nUsage:\n  /clear [--purge]', type: "error" }]);
		expect(action).not.toHaveBeenCalled();
	});

	it("runs the action with what was read", async () => {
		const { pi, notices, run } = host();
		const action = vi.fn();
		command(pi, "clear", { ...CLEAR, run: action });
		await run("clear", "  --purge  ");
		expect(action).toHaveBeenCalledTimes(1);
		expect(action.mock.calls[0]?.[0]).toEqual({ flags: { purge: true }, params: {}, rest: undefined });
		expect(notices).toEqual([]);
	});

	it("shows what the action refuses while it runs the same way", async () => {
		const { pi, notices, run } = host();
		command(pi, "clear", {
			summary: "Empty the conversation",
			run: () => {
				throw new UsageError("Nothing to clear.");
			},
		});
		await run("clear");
		expect(notices).toEqual([{ message: "Nothing to clear.\nUsage:\n  /clear", type: "error" }]);
	});

	it("leaves what else the action throws to pi", async () => {
		const { pi, run } = host();
		command(pi, "clear", {
			summary: "Empty the conversation",
			run: () => {
				throw new Error("git is gone");
			},
		});
		await expect(run("clear")).rejects.toThrow("git is gone");
	});

	it("says where an action needs the terminal UI, and runs nothing there", async () => {
		const rpc = host("rpc");
		const action = vi.fn();
		command(rpc.pi, "demo", {
			summary: "Needs the terminal",
			needsUI: "tui",
			subs: { check: sub({ needsUI: "any", run: action }) },
			run: action,
		});
		await rpc.run("demo");
		await rpc.run("demo", "check");
		expect(rpc.notices).toEqual([{ message: "/demo requires interactive mode", type: "error" }]);
		expect(action).toHaveBeenCalledTimes(1);
	});

	it("writes on stderr where there is no UI to notify, as print mode has none", async () => {
		// pi's notify is a no-op there: a refusal that nobody sees is no refusal.
		const print = host("print");
		const action = vi.fn();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let written: string[];
		try {
			command(print.pi, "clear", { ...CLEAR, run: () => {} });
			await print.run("clear", "later");
			await print.run("clear", "--help");
			command(print.pi, "demo", { summary: "Needs to be seen", needsUI: "any", run: action });
			await print.run("demo");
			// Read before the spy is restored: restoring forgets what was logged.
			written = error.mock.calls.map(([line]) => line);
		} finally {
			error.mockRestore();
		}
		expect(action).not.toHaveBeenCalled();
		expect(print.notices).toEqual([]);
		expect(written).toEqual(['Unexpected argument "later".\nUsage:\n  /clear [--purge]', CLEAR_HELP, "/demo requires interactive mode"]);
	});

	it("completes from the same definition", async () => {
		const { pi, completions } = host();
		command(pi, "demo", { summary: "s", subs: { stop: sub({ flags: { now: "At once" }, run: () => {} }) }, run: () => {} });
		expect(await completions("demo", "st")).toEqual(["stop "]);
		expect(await completions("demo", "stop --n")).toEqual(["stop --now "]);
	});
});

describe("the types a definition gives its run", () => {
	// keeps<T>(x) compiles only when x is a T: the annotations are the test, and tsc runs it.
	const keeps = <T>(_value: T): void => {};

	it("are those of its own flags, parameters, free text and subcommands", () => {
		const { pi } = host();
		command(pi, "typed", {
			summary: "s",
			params: { interval: { description: "d", parse: Number }, branch: { description: "d", optional: true } },
			flags: {
				purge: "A switch",
				count: { description: "A number", parse: wholeNumber(1) },
				exhaust: { description: "A choice", choices: ["pause", "skip"] },
				name: { description: "A string" },
			},
			rest: { name: "prompt", description: "d", optional: true },
			subs: {
				stop: sub({
					summary: "s",
					flags: { now: "At once" },
					run: (args) => keeps<boolean>(args.flags.now),
				}),
			},
			validate: (args) => (args.flags.count === 1 ? "one is too few" : undefined),
			run: (args) => {
				keeps<boolean>(args.flags.purge);
				keeps<number | undefined>(args.flags.count);
				keeps<string | undefined>(args.flags.exhaust);
				keeps<string | undefined>(args.flags.name);
				keeps<number>(args.params.interval);
				keeps<string | undefined>(args.params.branch);
				keeps<string | undefined>(args.rest);
			},
		});
	});

	it("make the free text a string when it is required, and nothing at all when there is none", () => {
		const { pi } = host();
		command(pi, "required", {
			summary: "s",
			rest: { name: "goal", description: "d" },
			run: (args) => keeps<string>(args.rest),
		});
		command(pi, "none", {
			summary: "s",
			run: (args) => keeps<undefined>(args.rest),
		});
	});
});
