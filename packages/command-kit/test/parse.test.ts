import { describe, expect, it } from "vitest";
import { sub } from "../src/index.ts";
import { type CommandModel, compile } from "../src/model.ts";
import { type Outcome, parse } from "../src/parse.ts";
import { UsageError } from "../src/types.ts";
import { wholeNumber } from "../src/values.ts";

const run = () => {};

/** A command with one of everything: parameters, switches, options, free text, subcommands. */
const demo = compile("demo", {
	summary: "Demonstrates every kind of argument",
	params: {
		interval: {
			description: "How long to wait",
			optional: true,
			parse: (raw) => {
				if (raw === "bad") throw new UsageError(`"${raw}" is no interval.`);
				return raw.length;
			},
		},
	},
	flags: {
		count: { description: "How often", aliases: ["-n"], placeholder: "N", parse: wholeNumber(1) },
		exhaust: { description: "What to do then", choices: ["pause", "skip", "abort"] },
		new: "In a new session",
	},
	rest: { name: "prompt", description: "What to send", optional: true },
	validate: ({ flags, rest }) => (flags.count === 7 && rest === undefined ? "--count 7 needs a prompt." : undefined),
	subs: {
		status: sub({ summary: "Show the status", run }),
		stop: sub({
			flags: { now: "At once" },
			run,
		}),
		base: sub({
			params: { branch: { description: "Against", optional: true } },
			run,
		}),
	},
	run,
});

/** A command that takes nothing, like `/plan`. */
const plain = compile("plain", { summary: "Toggles", run });

/** A command whose one parameter is required, like `/batch <manifest>`. */
const batch = compile("batch", {
	summary: "Runs a manifest",
	params: { manifest: { description: "The file" } },
	run,
});

/** A command that takes nothing but free text, like `/init`. */
const free = compile("free", {
	summary: "Takes a text",
	rest: { name: "text", description: "Anything" },
	run,
});

/** Reads `args`, which the command accepts: the outcome of running it. */
function read(command: CommandModel, args: string): Extract<Outcome, { kind: "run" }> {
	const outcome = parse(command, args);
	if (outcome.kind !== "run") throw new Error(`/${command.name} ${JSON.stringify(args)} showed the help`);
	return outcome;
}

function problem(args: string, command: CommandModel = demo): string {
	try {
		parse(command, args);
	} catch (error) {
		if (error instanceof UsageError) return error.message;
		throw error;
	}
	throw new Error(`/${command.name} ${JSON.stringify(args)} was accepted`);
}

describe("parse: what a command does by default", () => {
	it("reads nothing when nothing is typed: switches are off, the rest is absent", () => {
		expect(read(demo, "")).toEqual({
			kind: "run",
			action: demo.default,
			args: { flags: { count: undefined, exhaust: undefined, new: false }, params: { interval: undefined }, rest: undefined },
		});
		expect(read(plain, "   ")).toMatchObject({ kind: "run" });
	});

	it("refuses an argument a command has no place for", () => {
		expect(problem("later", plain)).toBe('Unexpected argument "later".');
	});

	it("reports a parameter that is required and missing", () => {
		expect(problem("", batch)).toBe("Missing <manifest>.");
	});
});

describe("parse: parameters", () => {
	it("fills the parameters in order, before the free text", () => {
		expect(read(demo, "5m").args.params).toEqual({ interval: 2 });
		expect(read(batch, "tasks.md").args.params).toEqual({ manifest: "tasks.md" });
	});

	it("reads an optional parameter that was given, and leaves out the one that was not", () => {
		expect(read(demo, "base main").args.params).toEqual({ branch: "main" });
		expect(read(demo, "base").args.params).toEqual({ branch: undefined });
	});

	it("reads what a definition's parse makes of a word, and names the parameter when it refuses", () => {
		expect(problem("bad")).toBe('<interval>: "bad" is no interval.');
	});

	it("refuses a second word where only one parameter is", () => {
		expect(problem("base a b")).toBe('Unexpected argument "b".');
	});
	it("refuses a value that is not one of the parameter's choices, and names them", () => {
		const scoped = compile("scoped", {
			summary: "Scoped",
			params: { mode: { description: "The mode", choices: ["on", "off"] } },
			run,
		});
		expect(problem("maybe", scoped)).toBe('<mode> must be on or off; got "maybe".');
		expect(problem("pause", scoped)).toBe('<mode> must be on or off; got "pause".');
		expect(read(scoped, "off").args.params.mode).toBe("off");
	});
});

describe("parse: flags", () => {
	it("turns a switch on", () => {
		expect(read(demo, "--new").args.flags.new).toBe(true);
		expect(read(demo, "--new 5m p").args.flags.new).toBe(true);
	});

	it("reads an option's value, under its long name or an alias", () => {
		expect(read(demo, "--count 3").args.flags.count).toBe(3);
		expect(read(demo, "-n 3").args.flags.count).toBe(3);
	});

	it("finds flags wherever they come, before and after a parameter", () => {
		expect(read(demo, "--new 5m --count 3 p").args).toMatchObject({ params: { interval: 2 }, flags: { new: true, count: 3 }, rest: "p" });
	});

	it("refuses a flag that is not known", () => {
		expect(problem("5m --nope")).toBe('Unknown option "--nope".');
	});

	it("refuses an option without its value", () => {
		expect(problem("5m --count")).toBe("Missing the value of --count.");
	});

	it("names the option when its parse refuses the value", () => {
		expect(problem("5m --count x")).toBe('--count: "x" is not a whole number.');
		expect(problem("5m --count 0")).toBe("--count: it is below the minimum of 1.");
	});

	it("refuses a value that is not one of the choices, and names them", () => {
		expect(problem("5m --exhaust wait")).toBe('--exhaust takes pause, skip or abort; got "wait".');
		expect(read(demo, "5m --exhaust skip").args.flags.exhaust).toBe("skip");
	});

	it("reads nothing after -- as a flag", () => {
		// The dashes are part of the word: a parameter, or the beginning of a free text.
		expect(read(demo, "-- --new").args.params).toEqual({ interval: 5 });
		expect(read(demo, "5m -- --count").args.rest).toBe("--count");
	});
});

describe("parse: help", () => {
	it("shows the help for help, --help and -h", () => {
		for (const args of ["help", "--help", "-h"]) {
			expect(parse(demo, args)).toEqual({ kind: "help" });
			expect(parse(plain, args)).toEqual({ kind: "help" });
		}
	});

	it("finds --help and -h wherever a flag is read", () => {
		expect(parse(demo, "stop --help")).toEqual({ kind: "help" });
		expect(parse(demo, "5m --count 3 -h")).toEqual({ kind: "help" });
	});

	it("leaves the word help alone unless it is all that was typed, since a free text can begin with it", () => {
		expect(parse(free, "help")).toEqual({ kind: "help" });
		expect(read(free, "help me with the tests").args.rest).toBe("help me with the tests");
		expect(read(demo, "5m help").args.rest).toBe("help");
		expect(problem("stop help")).toBe('Unexpected argument "help".');
	});
});

describe("parse: free text", () => {
	it("runs from the first word that is neither a flag nor a parameter, as typed", () => {
		expect(read(demo, "5m Check the build; fix what fails").args.rest).toBe("Check the build; fix what fails");
		expect(read(demo, '5m say "hi" there').args.rest).toBe('say "hi" there');
		// A dash is nothing special once the free text has begun.
		expect(read(demo, "5m fix the --verbose flag").args.rest).toBe("fix the --verbose flag");
	});

	it("is the word itself when the whole free text is one word in quotes", () => {
		expect(read(demo, '5m "fix the bug"').args.rest).toBe("fix the bug");
		expect(read(demo, '-- "fix it"').args.params).toEqual({ interval: 6 });
	});

	it("is required unless the definition says it may be left out", () => {
		expect(problem("", free)).toBe("Missing <text>.");
		expect(read(free, "anything at all --here").args.rest).toBe("anything at all --here");
	});
});

describe("parse: subcommands", () => {
	it("reads the subcommand the first word names, with its own flags", () => {
		expect(read(demo, "stop")).toMatchObject({ kind: "run", action: { word: "stop" }, args: { flags: { now: false } } });
		expect(read(demo, "stop --now").args.flags.now).toBe(true);
	});

	it("refuses what the subcommand has no place for", () => {
		expect(problem("status extra")).toBe('Unexpected argument "extra".');
		expect(problem("stop --new")).toBe('Unknown option "--new".');
	});

	it("takes the first word for a parameter when it is the name of no subcommand", () => {
		expect(read(batch, "status").args.params).toEqual({ manifest: "status" });
	});
});

describe("parse: the definition's own refusals", () => {
	it("shows what validate finds wrong", () => {
		expect(problem("--count 7")).toBe("--count 7 needs a prompt.");
		expect(read(demo, "--count 7 5m p").args.rest).toBe("p");
	});

	it("refuses a quote that is never closed, or text glued to a closing quote", () => {
		expect(problem('5m "unclosed')).toBe('Unclosed " quote in arguments.');
		expect(problem('"5m"x')).toBe('Nothing may follow the closing quote of "5m".');
	});
});

describe("compile: a definition that cannot work is refused when the command is registered", () => {
	const refusal = (name: string, spec: Parameters<typeof compile>[1]): string => {
		try {
			compile(name, spec);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		throw new Error(`/${name} was accepted`);
	};

	it("names the command and what is wrong with it", () => {
		expect(refusal("Demo", { summary: "x", run })).toBe("command /Demo: a command name is lowercase letters, digits and dashes");
		expect(refusal("demo", { summary: "x", flags: { dry_run: "x" }, run })).toBe(
			'/demo: the flag "dry_run" is not a name in camelCase, like "onExhaust"',
		);
		expect(refusal("demo", { summary: "x", flags: { a: "x", b: { description: "x", aliases: ["--a"] } }, run })).toBe(
			'/demo: the flag "--a" is spelled twice',
		);
		expect(refusal("demo", { summary: "x", flags: { a: { description: "x", aliases: ["-help"] } }, run })).toBe(
			'/demo: the flag "-help" is not spelled like "--dry-run" or "-n"',
		);
		expect(refusal("demo", { summary: "x", flags: { a: { description: "x", aliases: ["--help"] } }, run })).toBe(
			'/demo: the flag "--help" is spelled twice',
		);
		expect(refusal("demo", { summary: "x", params: { Interval: { description: "x" } }, run })).toBe(
			'/demo: the parameter "Interval" is not a name in camelCase, like "onExhaust"',
		);
		expect(refusal("demo", { summary: "x", subs: { Help: { definition: { run } } }, run })).toBe(
			'/demo: the subcommand "Help" is not a name in camelCase, like "onExhaust"',
		);
		expect(refusal("demo", { summary: "x", subs: { help: { definition: { run } } }, run })).toBe(
			'/demo help: "help" shows the help of a command, so a subcommand cannot be called that',
		);
		expect(refusal("demo", { summary: "x", rest: { name: "The Prompt", description: "x" }, run })).toBe(
			'/demo: the name of the free text "The Prompt" is not a name in camelCase, like "onExhaust"',
		);
	});
});
