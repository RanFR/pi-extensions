/**
 * The contract of every command of every extension.
 *
 * All of them are defined with packages/command-kit, so all of them answer the same way.
 * This is what keeps it that way once a command is added or changed by hand:
 *
 * - `help`, `--help` and `-h` show the help, and nothing else happens;
 * - an option the command does not have is refused with what is wrong above the usage;
 * - an argument a command without arguments does not have is refused the same way;
 * - completion offers the help like an option, and puts a whole line in place of the line typed so far;
 * - the line in the `/` menu is `<how it is called> — <what it does>`, the form pi gives its own.
 *
 * The commands are discovered by loading every extension the way pi does, and what they register
 * is compared with scripts/lib/bundle-surface.mjs, the list the bundle is verified against; nothing
 * is listed here by hand except the commands that take no arguments at all.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { EXPECTED } from "../scripts/lib/bundle-surface.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const extensionsDir = join(repoRoot, "extensions");
const kitVersion: string = JSON.parse(readFileSync(join(repoRoot, "packages", "command-kit", "package.json"), "utf8")).version;

/** The commands that take no arguments at all, so that any word is one too many. */
const WITHOUT_ARGUMENTS = ["plan", "steps", "todos", "recap", "diff", "schedule-prompt"];

interface Notice {
	message: string;
	type: string | undefined;
}

interface Registered {
	extension: string;
	name: string;
	description: string | undefined;
	getArgumentCompletions?: (typed: string) => Promise<Array<{ value: string }>> | Array<{ value: string }> | null;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

/** A pi that accepts whatever an extension does while it loads, and keeps the tools and commands it registers. */
function permissivePi(extension: string, commands: Registered[], tools: string[]): ExtensionAPI {
	const register = (name: string, options: Omit<Registered, "extension" | "name">) => {
		commands.push({ extension, name, ...options });
	};
	const registerTool = (tool: { name: string }) => {
		tools.push(tool.name);
		return () => {};
	};
	return new Proxy(
		{},
		{
			get: (_target, key: string) => (key === "registerCommand" ? register : key === "registerTool" ? registerTool : () => () => {}),
		},
	) as unknown as ExtensionAPI;
}

/**
 * A context that lets a command show a notification and read where it is, and records
 * anything else it touches: showing the help or a refusal must touch nothing else.
 */
function strictContext(notices: Notice[], touched: string[]): ExtensionCommandContext {
	const ui = new Proxy(
		{ notify: (message: string, type?: string) => void notices.push({ message, type }) },
		{
			get: (target, key: string) => {
				if (key === "notify") return target.notify;
				touched.push(`ui.${key}`);
				return undefined;
			},
		},
	);
	return new Proxy(
		{ ui, mode: "tui", hasUI: true },
		{
			get: (target, key: string) => {
				if (key in target) return target[key as keyof typeof target];
				touched.push(key);
				return undefined;
			},
		},
	) as unknown as ExtensionCommandContext;
}

/** What the user would pick from, as the lines pi would make of them. */
async function suggestions(command: Registered, typed: string): Promise<string[] | null> {
	const items = await Promise.resolve(command.getArgumentCompletions?.(typed));
	return items?.map((item) => item.value) ?? null;
}

/** What one extension registered while it loaded: its tools, and its commands. */
interface Surface {
	tools: string[];
	commands: Registered[];
}

/** Every extension, loaded once, before a test is registered: the tests below are one per command found. */
async function loadAll(): Promise<{ commands: Registered[]; surface: Record<string, Surface> }> {
	const surface: Record<string, Surface> = {};
	for (const entry of readdirSync(extensionsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.sort((a, b) => a.name.localeCompare(b.name))) {
		surface[entry.name] = { tools: [], commands: [] };
		const module = (await import(pathToFileURL(join(extensionsDir, entry.name, "src", "index.ts")).href)) as {
			default: (pi: ExtensionAPI) => void;
		};
		module.default(permissivePi(entry.name, surface[entry.name]!.commands, surface[entry.name]!.tools));
	}
	const commands = Object.values(surface).flatMap((extension) => extension.commands);
	commands.sort((a, b) => a.name.localeCompare(b.name));
	return { commands, surface };
}

const { commands, surface } = await loadAll();

describe("the command contract", () => {
	it("covers every command of every extension", () => {
		const registered = Object.fromEntries(
			Object.entries(surface).map(([extension, { tools, commands }]) => [
				extension,
				{ tools: tools.sort(), commands: commands.map((command) => command.name).sort() },
			]),
		);
		const expected = Object.fromEntries(
			Object.entries(EXPECTED)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([extension, { tools, commands }]) => [extension, { tools: [...tools].sort(), commands: [...commands].sort() }]),
		);
		// scripts/lib/bundle-surface.mjs is the one list: what the bundle is verified against, what INSTALL.md promises.
		expect(registered).toEqual(expected);
	});

	it("every extension with a command declares the command kit at its version", () => {
		const withCommands = new Set(commands.map((command) => command.extension));
		const problems = [...withCommands].flatMap((extension) => {
			const declared = JSON.parse(readFileSync(join(extensionsDir, extension, "package.json"), "utf8")).dependencies?.[
				"@pi-extensions/command-kit"
			];
			return declared === kitVersion ? [] : [`${extension}: "@pi-extensions/command-kit" is ${String(declared)}, the kit is ${kitVersion}`];
		});
		expect(problems).toEqual([]);
	});
});

describe.each(commands)("/$name ($extension)", (command) => {
	const USAGE = /^Usage:\n {2}\/[a-z-]+/m;

	async function show(args: string): Promise<{ notices: Notice[]; touched: string[] }> {
		const notices: Notice[] = [];
		const touched: string[] = [];
		await command.handler(args, strictContext(notices, touched));
		return { notices, touched };
	}

	it("answers help, --help and -h with its help, and touches nothing else", async () => {
		for (const args of ["help", "--help", "-h"]) {
			const { notices, touched } = await show(args);
			expect(notices, args).toHaveLength(1);
			expect(notices[0]?.type, args).toBe("info");
			expect(notices[0]?.message, args).toMatch(new RegExp(`^/${command.name} — [^\\n]+\\n\\nUsage:\\n {2}/${command.name}(?:\\s|\\n|$)`));
			expect(touched, args).toEqual([]);
		}
	});

	it("refuses an option it does not have, with what is wrong above the usage, and touches nothing else", async () => {
		const { notices, touched } = await show("--no-such-option");
		expect(notices).toEqual([{ message: expect.stringMatching(/^Unknown option "--no-such-option"\.\nUsage:\n {2}\/[a-z-]+/), type: "error" }]);
		expect(notices[0]?.message).toMatch(USAGE);
		expect(touched).toEqual([]);
	});

	it("completes its help like an option, as the whole line typed so far", async () => {
		expect(await suggestions(command, "--help")).toEqual(["--help "]);
		expect(await suggestions(command, "help")).toContain("help ");
	});

	it("is listed in the / menu as <how it is called> — <what it does>, or by what it does alone", () => {
		const description = command.description ?? "";
		expect(description.length).toBeGreaterThan(0);
		if (description.includes(" — ")) expect(description).toMatch(/^[<[].* — \S/);
	});
});

describe.each(commands.filter((command) => WITHOUT_ARGUMENTS.includes(command.name)))(
	"/$name ($extension): a command without arguments",
	(command) => {
		it("refuses any word, with what is wrong above the usage", async () => {
			const notices: Notice[] = [];
			await command.handler("later", strictContext(notices, []));
			expect(notices).toEqual([{ message: expect.stringMatching(/^Unexpected argument "later"\.\nUsage:\n {2}/), type: "error" }]);
		});
	},
);
