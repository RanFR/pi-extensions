import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { complete } from "../src/complete.ts";
import { files } from "../src/files.ts";
import { sub } from "../src/index.ts";
import type { CommandModel } from "../src/model.ts";
import { compile } from "../src/model.ts";

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "command-kit-"));
	writeFileSync(join(dir, "tasks.md"), "");
	writeFileSync(join(dir, "my tasks.md"), "");
	writeFileSync(join(dir, "notes.txt"), "");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = () => {};

/** A command that takes nothing, like `/plan`. */
const plan = compile("plan", { summary: "Toggles", run });

/** A command with a subcommand, flags of every kind, and a parameter completed with files. */
const batch = compile("batch", {
	summary: "Runs a manifest",
	params: { manifest: { description: "The file", complete: files(() => dir, { extensions: [".md"] }) } },
	flags: {
		dryRun: "List the tasks and run none of them",
		start: { description: "Begin with task N", placeholder: "N", parse: Number },
		onExhaust: { description: "What happens when the retries are used up", choices: ["pause", "skip", "abort"] },
	},
	subs: { stop: sub({ summary: "End the batch", flags: { now: "At once" }, run }), status: sub({ summary: "Show the batch", run }) },
	run,
});

const free = compile("free", { summary: "Takes a text", rest: { name: "text", description: "Anything" }, run });

/** What the user would get to choose from, as the lines they would turn into; null for no list. */
async function suggestions(command: CommandModel, typed: string): Promise<string[] | null> {
	const items = await complete(command, typed);
	return items?.map((item) => item.value) ?? null;
}

describe("complete: the first word", () => {
	it("offers the subcommands whose word starts with what is typed", async () => {
		expect(await suggestions(batch, "st")).toEqual(["stop ", "status "]);
		expect(await suggestions(batch, "stop")).toEqual(["stop "]);
	});

	it("offers help with the subcommands, and a parameter's values beside them", async () => {
		expect(await suggestions(batch, "h")).toEqual(["help "]);
		expect(await suggestions(batch, "s")).toEqual(["stop ", "status "]);
		expect(await suggestions(batch, "m")).toEqual(['"my tasks.md" ']);
	});

	it("offers nothing for the free text of a command", async () => {
		expect(await suggestions(free, "a")).toBeNull();
	});
});

describe("complete: flags", () => {
	it("offers every flag not given yet after a dash, the help with them", async () => {
		expect(await suggestions(batch, "-")).toEqual(["--dry-run ", "--start ", "--on-exhaust ", "--help ", "-h "]);
		expect(await suggestions(batch, "--s")).toEqual(["--start "]);
		expect(await suggestions(batch, "--help")).toEqual(["--help "]);
	});

	it("offers the flags after a subcommand and after a parameter", async () => {
		expect(await suggestions(batch, "stop -")).toEqual(["stop --now ", "stop --help ", "stop -h "]);
		expect(await suggestions(batch, "tasks.md --o")).toEqual(["tasks.md --on-exhaust "]);
		expect(await suggestions(batch, "stop --n")).toEqual(["stop --now "]);
	});

	it("offers a flag only once", async () => {
		expect(await suggestions(batch, "--dry-run --dr")).toBeNull();
		expect(await suggestions(batch, "--dry-run -")).toEqual([
			"--dry-run --start ",
			"--dry-run --on-exhaust ",
			"--dry-run --help ",
			"--dry-run -h ",
		]);
	});

	it("offers nothing once -- has ended the flags", async () => {
		expect(await suggestions(batch, "-- -")).toBeNull();
	});

	it("offers nothing for a flag the command does not know", async () => {
		expect(await suggestions(batch, "--nope ")).toBeNull();
	});
});

describe("complete: values", () => {
	it("offers the choices of an option, after its name or a dash", async () => {
		expect(await suggestions(batch, "--on-exhaust ")).toEqual(["--on-exhaust pause ", "--on-exhaust skip ", "--on-exhaust abort "]);
		expect(await suggestions(batch, "tasks.md --on-exhaust s")).toEqual(["tasks.md --on-exhaust skip "]);
		expect(await suggestions(batch, "--on-exhaust x")).toBeNull();
	});

	it("offers nothing for a value that is typed by hand", async () => {
		expect(await suggestions(batch, "--start ")).toBeNull();
	});

	it("offers the choices of a parameter where the parameter stands", async () => {
		const scoped = compile("scoped", {
			summary: "Scoped",
			params: { mode: { description: "The mode", choices: ["observe", "detailed"] } },
			run,
		});
		expect(await suggestions(scoped, "")).toEqual(["help ", "observe ", "detailed "]);
		expect(await suggestions(scoped, "d")).toEqual(["detailed "]);
		expect(await suggestions(scoped, "x")).toBeNull();
	});
});

describe("complete: files", () => {
	it("offers the parameter's files after the line as typed, a space behind", async () => {
		expect(await suggestions(batch, "ta")).toEqual(["tasks.md "]);
		expect(await suggestions(batch, "tasks.md ")).toEqual(["tasks.md --dry-run ", "tasks.md --start ", "tasks.md --on-exhaust "]);
	});

	it("closes the quotes of a name with spaces, and adds them when the user typed none", async () => {
		expect(await suggestions(batch, '"my')).toEqual(['"my tasks.md" ']);
		expect(await suggestions(batch, "my")).toEqual(['"my tasks.md" ']);
	});

	it("replaces the @ of pi's file completion along with the word", async () => {
		expect(await suggestions(batch, "@ta")).toEqual(["tasks.md "]);
		expect(await suggestions(batch, '@"my')).toEqual(['"my tasks.md" ']);
	});
});

describe("complete: nothing to offer", () => {
	it("offers help for an empty line, and nothing for a word it knows no place for", async () => {
		expect(await suggestions(plan, "")).toEqual(["help "]);
		expect(await suggestions(plan, "x")).toBeNull();
	});
});
