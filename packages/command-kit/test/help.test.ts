import { describe, expect, it } from "vitest";
import { description, help, usage, usageError } from "../src/help.ts";
import { sub } from "../src/index.ts";
import { compile } from "../src/model.ts";
import { deriveHint, usageLines } from "../src/synopsis.ts";
import { wholeNumber } from "../src/values.ts";

const run = () => {};

const clear = compile("clear", {
	summary: "Empty the conversation; the session and its name stay",
	flags: { purge: "Delete every message and branch for good" },
	run,
});

const plan = compile("plan", { summary: "Toggle plan mode", run });

const batch = compile("batch", {
	summary: "Run the prompt tasks of a manifest one after another",
	params: { manifest: { description: "The file that lists the tasks" } },
	flags: {
		dryRun: "List the tasks and run none of them",
		start: { description: "Begin with task N", placeholder: "N", parse: wholeNumber(1) },
		retries: { description: "How often a failed task is tried again", placeholder: "N", parse: wholeNumber(0) },
		onExhaust: { description: "What happens when the retries are used up", choices: ["pause", "skip", "abort"] },
	},
	subs: {
		stop: sub({ summary: "End the running batch", flags: { now: "Abort the task in progress" }, run }),
		status: sub({ summary: "Show the progress of the batch", run }),
	},
	details: ["Only in the interactive terminal."],
	examples: ["/batch tasks.md --dry-run", "/batch stop --now"],
	run,
});

describe("usageLines", () => {
	it("is one line per way to call the command, the default first", () => {
		expect(usageLines(plan)).toEqual(["/plan"]);
		expect(usageLines(clear)).toEqual(["/clear [--purge]"]);
		expect(usageLines(batch)).toEqual([
			"/batch <manifest> [--dry-run] [--start N] [--retries N] [--on-exhaust pause|skip|abort]",
			"/batch stop [--now]",
			"/batch status",
		]);
	});

	it("tells a required parameter from an optional one, and a flag by its long name", () => {
		const review = compile("review", {
			summary: "Reviews",
			params: { target: { description: "A branch or a commit", placeholder: "branch|sha", optional: true } },
			subs: { base: sub({ params: { branch: { description: "Against", optional: true } }, run }) },
			run,
		});
		expect(usageLines(review)).toEqual(["/review [<branch|sha>]", "/review base [<branch>]"]);
	});
});

describe("description: the line of the / menu", () => {
	it("is the hint and the summary, in the form pi gives its own commands", () => {
		expect(description(clear)).toBe("[--purge] — Empty the conversation; the session and its name stay");
		expect(description(batch)).toBe("<manifest> [options] | stop [--now] | status — Run the prompt tasks of a manifest one after another");
	});

	it("is the summary alone for a command that takes nothing", () => {
		expect(description(plan)).toBe("Toggle plan mode");
	});

	it("takes the hint from the definition when it gives one", () => {
		const handoff = compile("handoff", { summary: "Moves the work to a new session", hint: "<goal>", run });
		expect(description(handoff)).toBe("<goal> — Moves the work to a new session");
	});
});

describe("deriveHint", () => {
	it("lists up to two flags and folds more into [options]", () => {
		const two = compile("two", { summary: "s", flags: { new: "a", file: { description: "b" } }, run });
		expect(deriveHint(two)).toBe("[--new] [--file <file>]");
		expect(deriveHint(batch)).toBe("<manifest> [options] | stop [--now] | status");
	});

	it("names an optional parameter and the free text in brackets", () => {
		const loop = compile("loop", {
			summary: "s",
			params: { interval: { description: "d" } },
			flags: { new: "a" },
			rest: { name: "prompt", description: "d", optional: true },
			run,
		});
		expect(deriveHint(loop)).toBe("<interval> [--new] [prompt]");
	});

	it("puts a list of subcommands in brackets, like every other hint shows that all of it is optional", () => {
		const sessionName = compile("session-name", {
			summary: "s",
			subs: { on: sub({ summary: "s", run }), off: sub({ summary: "s", run }) },
			run,
		});
		expect(deriveHint(sessionName)).toBe("[on | off]");
		expect(description(sessionName)).toBe("[on | off] — s");
	});

	it("is nothing for a command without arguments", () => {
		expect(deriveHint(plan)).toBeUndefined();
	});
});

describe("usage and usageError", () => {
	it("puts the usage under its heading, and what is wrong above it", () => {
		expect(usage(clear)).toBe("Usage:\n  /clear [--purge]");
		expect(usageError(clear, 'Unexpected argument "later".')).toBe('Unexpected argument "later".\nUsage:\n  /clear [--purge]');
	});
});

describe("help", () => {
	it("is the summary, the usage, and what else there is", () => {
		expect(help(plan)).toBe("/plan — Toggle plan mode\n\nUsage:\n  /plan");
		expect(help(clear)).toBe(
			[
				"/clear — Empty the conversation; the session and its name stay",
				"",
				"Usage:",
				"  /clear [--purge]",
				"",
				"Options:",
				"  --purge  Delete every message and branch for good",
			].join("\n"),
		);
	});

	it("lists the subcommands, the arguments and options of every action, the notes and the examples", () => {
		expect(help(batch)).toBe(
			[
				"/batch — Run the prompt tasks of a manifest one after another",
				"",
				"Usage:",
				"  /batch <manifest> [--dry-run] [--start N] [--retries N] [--on-exhaust pause|skip|abort]",
				"  /batch stop [--now]",
				"  /batch status",
				"",
				"Commands:",
				"  stop    End the running batch",
				"  status  Show the progress of the batch",
				"",
				"Arguments and options:",
				"  <manifest>                     The file that lists the tasks",
				"  --dry-run                      List the tasks and run none of them",
				"  --start N                      Begin with task N",
				"  --retries N                    How often a failed task is tried again",
				"  --on-exhaust pause|skip|abort  What happens when the retries are used up",
				"  stop --now                     Abort the task in progress",
				"",
				"Only in the interactive terminal.",
				"",
				"Examples:",
				"  /batch tasks.md --dry-run",
				"  /batch stop --now",
			].join("\n"),
		);
	});

	it("takes the notes as one paragraph or as lines", () => {
		const paragraph = compile("p", { summary: "s", details: "One paragraph.", run });
		const lines = compile("l", { summary: "s", details: ["First.", "Second."], run });
		expect(help(paragraph)).toContain("\n\nOne paragraph.");
		expect(help(lines)).toContain("\n\nFirst.\nSecond.");
	});
});
