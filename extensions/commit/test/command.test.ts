/**
 * The /commit command end to end: the real index.ts with a scripted git and a
 * scripted model. These tests pin the order of things that touch the user's
 * repository — what gets staged, what is never staged or committed, when the
 * model is asked, when `git commit` runs — and the review loop of
 * `/commit check`.
 *
 * The git fake answers only the calls a test lists, in any order, and fails the
 * test on anything else; so each scenario spells out its whole git sequence.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExecOptions } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import commitCommand from "../src/index.ts";
import type { ExecFn } from "../src/git.ts";

type Answer = { stdout?: string; stderr?: string; code?: number; killed?: boolean; truncated?: boolean };
type Scripted = { args: string[]; answer?: Answer };
type ModelAnswer = string | { error: string } | { abort: true };

const ROOT = "/repo";
const NAME_STATUS = ["diff", "--cached", "--name-status"];

const IN_A_REPO: Scripted = { args: ["rev-parse", "--show-toplevel"], answer: { stdout: `${ROOT}\n` } };

/** /commit reads the index twice on every path: to decide whether to stage, then for the record. */
const INDEX_READ_TWICE = (nameStatus: string): Scripted[] => [
	{ args: NAME_STATUS, answer: { stdout: nameStatus } },
	{ args: NAME_STATUS, answer: { stdout: nameStatus } },
];

/** The read-only steps between settling the index and asking the model. */
const READS_BEFORE_THE_MODEL: Scripted[] = [
	{ args: ["diff", "--cached", "--stat=200"], answer: { stdout: " src/a.ts | 2 +-\n" } },
	{ args: ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv"], answer: { stdout: "diff --git a/src/a.ts b/src/a.ts\n+1\n" } },
	{ args: ["log", "--max-count", "15", "--format=%s"], answer: { stdout: "feat: earlier\n" } },
];

/** `git commit` followed by the lookup of the new hash. */
const COMMIT = (message: string, hash = "abc1234"): Scripted[] => [
	{ args: ["commit", "--message", message] },
	{ args: ["rev-parse", "--short", "HEAD"], answer: { stdout: `${hash}\n` } },
];

/** A change is already staged and left as it is. */
const STAGED = (nameStatus: string): Scripted[] => [IN_A_REPO, ...INDEX_READ_TWICE(nameStatus)];

/** A git whose every call must be one of the listed steps; anything else fails the test. */
function scriptedGit(steps: Scripted[]) {
	const calls: string[][] = [];
	// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
	const exec: ExecFn = async (_command, args, _options?: ExecOptions) => {
		const git = args[0] === "-c" ? args.slice(2) : args;
		calls.push(git);
		const index = steps.findIndex((step) => JSON.stringify(step.args) === JSON.stringify(git));
		if (index === -1) {
			const remaining = steps.map((step) => step.args.join(" ")).join(" | ") || "none";
			throw new Error(`unexpected git call: git ${git.join(" ")} (remaining: ${remaining})`);
		}
		const [step] = steps.splice(index, 1);
		return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...step?.answer };
	};
	return { exec, calls, pending: steps };
}

interface Options {
	mode?: string;
	hasUI?: boolean;
	model?: boolean;
	retry?: NonNullable<ReturnType<ExtensionAPI["getSettings"]>["retry"]>;
	git?: Scripted[];
	answers?: ModelAnswer[];
	selects?: Array<string | undefined>;
	inputs?: Array<string | undefined>;
	editor?: Array<string | undefined>;
}

interface ModelCall {
	prompt: string;
	signal: AbortSignal | undefined;
}

/** Registers /commit on a fake pi. Each model call consumes one scripted answer. */
function setup(options: Options = {}) {
	const mode = options.mode ?? "tui";
	const hasUI = options.hasUI ?? (mode === "tui" || mode === "rpc");
	const git = scriptedGit(options.git ?? []);

	const modelCalls: ModelCall[] = [];
	const answers = [...(options.answers ?? [])];
	// `streamSimple` returns the stream at once, like pi's registry does.
	const streamSimple = vi.fn(
		(_model: Model<Api>, request: { messages: Array<{ content: Array<{ text: string }> }> }, streamOptions: { signal?: AbortSignal }) => {
			const answer = answers.shift() ?? { error: "the test ran out of scripted model answers" };
			modelCalls.push({ prompt: request.messages[0]!.content[0]!.text, signal: streamOptions.signal });
			let release: (() => void) | undefined;
			const aborted = new Promise<void>((resolve) => (release = resolve));
			streamOptions.signal?.addEventListener("abort", () => release?.(), { once: true });
			return {
				async *[Symbol.asyncIterator]() {
					if (typeof answer === "string") {
						yield { type: "text_delta", delta: answer.slice(0, 6) };
						yield { type: "text_delta", delta: answer.slice(6) };
					} else if ("error" in answer) {
						yield { type: "error", error: answer.error };
					} else {
						// An in-flight call: nothing arrives until the signal aborts.
						await aborted;
					}
				},
				result: () =>
					typeof answer === "string"
						? { content: [{ type: "text", text: answer }], stopReason: "stop" }
						: "error" in answer
							? { content: [], stopReason: "error", errorMessage: answer.error }
							: { content: [], stopReason: "aborted" },
			};
		},
	);

	let terminalInput: ((data: string) => unknown) | undefined;
	const world = {
		command: undefined as unknown as { handler: (args: string, ctx: unknown) => Promise<void> },
		notices: [] as Array<{ message: string; type?: string }>,
		/** Every option every dialog offered, in order. */
		choices: [] as string[],
		dialogTitles: [] as string[],
		widgets: [] as Array<string | undefined>,
		statuses: [] as Array<string | undefined>,
		modelCalls,
		git,
	};
	const ctx = {
		mode,
		hasUI,
		cwd: `${ROOT}/sub`, // the command runs git at the repository root, not here
		model: options.model === false ? undefined : { id: "fake", provider: "fake", name: "Fake" },
		modelRegistry: { streamSimple, hasConfiguredAuth: () => true },
		ui: {
			notify: (message: string, type?: string) => void world.notices.push({ message, type }),
			select: (_title: string, choices: string[]) => {
				world.choices.push(...choices);
				return options.selects?.shift();
			},
			input: (title: string) => {
				world.dialogTitles.push(title);
				return options.inputs?.shift();
			},
			editor: (title: string) => {
				world.dialogTitles.push(title);
				return options.editor?.shift();
			},
			setWidget: (key: string, content: unknown) => void world.widgets.push(content === undefined ? undefined : key),
			setStatus: (_key: string, text: string | undefined) => void world.statuses.push(text),
			onTerminalInput: (handler: (data: string) => unknown) => {
				terminalInput = handler;
				return () => {};
			},
			// Styling is irrelevant here: every role returns the text it was given.
			theme: new Proxy(
				{},
				{
					get:
						() =>
						(...args: unknown[]) =>
							String(args.at(-1) ?? ""),
				},
			),
		},
	};
	const pi = {
		registerCommand: (_name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			world.command = command;
		},
		exec: git.exec,
		getSettings: () => ({ retry: options.retry ?? { enabled: false } }),
	};
	commitCommand(pi as unknown as Parameters<typeof commitCommand>[0]);
	return { world, ctx, press: (data: string) => terminalInput?.(data) };
}

type World = Awaited<ReturnType<typeof setup>>["world"];

const lastNotice = (world: World) => world.notices.at(-1)!;
/** Whether `git <subcommand>` ran at all. */
const ran = (world: World, subcommand: string) => world.git.calls.some((args) => args[0] === subcommand);

let originalKeybindings: KeybindingsManager;

// The interrupt key is pi's own binding (pi-tui ships only the tui.* set), so the
// command needs it installed here as pi does at startup.
beforeEach(() => {
	originalKeybindings = getKeybindings();
	setKeybindings(new KeybindingsManager({ "app.interrupt": { defaultKeys: "escape", description: "Interrupt" } }));
});

afterEach(() => {
	setKeybindings(originalKeybindings);
	vi.restoreAllMocks();
});

describe("/commit: staging", () => {
	it("with nothing staged, stages everything but secrets, asks the model once, and commits its message", async () => {
		const { world, ctx } = await setup({
			git: [
				IN_A_REPO,
				{ args: NAME_STATUS, answer: { stdout: "" } }, // nothing staged yet
				{ args: ["diff", "--name-only", "--no-renames"], answer: { stdout: "src/a.ts\n.env\n" } },
				{ args: ["ls-files", "--others", "--exclude-standard"], answer: { stdout: "notes.md\n" } },
				{ args: ["add", "--all", "--", "."] },
				{ args: ["reset", "--quiet", "--", ".env"] },
				{ args: NAME_STATUS, answer: { stdout: "M\tsrc/a.ts\nA\tnotes.md\n" } },
				...READS_BEFORE_THE_MODEL,
				...COMMIT("feat: add notes\n\nWhy."),
			],
			answers: ["feat: add notes\n\nWhy."],
		});

		await world.command.handler("", ctx);

		expect(world.git.pending).toEqual([]); // every git call was one the test listed
		expect(world.modelCalls).toHaveLength(1);
		expect(world.modelCalls[0]!.prompt).toContain("Recent commit subjects in this repository, newest first:\n- feat: earlier");
		expect(world.modelCalls[0]!.prompt).toContain("Staged changes:\nM\tsrc/a.ts\nA\tnotes.md");
		expect(lastNotice(world)).toEqual({
			message: "Committed abc1234: feat: add notes\nLeft uncommitted, they look like secrets: .env",
			type: "info",
		});
		expect(world.statuses.at(-1)).toBeUndefined(); // the footer is released
	});

	it("commits what is already staged as it is, and refuses when that includes a secret", async () => {
		const { world, ctx } = await setup({ git: STAGED("M\tsrc/a.ts\nM\t.env\n") });

		await world.command.handler("", ctx);

		expect(lastNotice(world)).toEqual({
			message: "/commit failed: staged files look like secrets, commit them yourself if that is intended: .env",
			type: "error",
		});
		expect(world.modelCalls).toHaveLength(0);
		expect(world.git.calls.map((args) => args[0])).toEqual(["rev-parse", "diff", "diff"]); // no add, no commit
	});

	it("says when the only changes were secrets", async () => {
		const { world, ctx } = await setup({
			git: [
				IN_A_REPO,
				{ args: NAME_STATUS, answer: { stdout: "" } },
				{ args: ["diff", "--name-only", "--no-renames"], answer: { stdout: ".env\nid_rsa\n" } },
				{ args: ["ls-files", "--others", "--exclude-standard"], answer: { stdout: "" } },
				{ args: ["add", "--all", "--", "."] },
				{ args: ["reset", "--quiet", "--", ".env", "id_rsa"] },
				{ args: NAME_STATUS, answer: { stdout: "" } },
			],
		});

		await world.command.handler("", ctx);

		expect(lastNotice(world)).toEqual({ message: "Nothing to commit\nLeft uncommitted, they look like secrets: .env, id_rsa", type: "info" });
		expect(world.modelCalls).toHaveLength(0);
	});

	it("restores the empty index when /commit check is cancelled after auto-staging", async () => {
		const { world, ctx } = await setup({
			git: [
				IN_A_REPO,
				{ args: NAME_STATUS, answer: { stdout: "" } },
				{ args: ["diff", "--name-only", "--no-renames"], answer: { stdout: "a.ts\n" } },
				{ args: ["ls-files", "--others", "--exclude-standard"], answer: { stdout: "" } },
				{ args: ["add", "--all", "--", "."] },
				{ args: NAME_STATUS, answer: { stdout: "M\ta.ts\n" } },
				...READS_BEFORE_THE_MODEL,
				{ args: ["reset", "--quiet"] },
			],
			answers: ["fix: tweak a"],
			selects: ["No, cancel"],
		});

		await world.command.handler("check", ctx);

		expect(lastNotice(world)).toEqual({ message: "Commit cancelled", type: "info" });
		expect(world.git.pending).toEqual([]);
	});
});

describe("/commit: refusals and failures", () => {
	it("outside a repository", async () => {
		const { world, ctx } = await setup({
			git: [{ args: ["rev-parse", "--show-toplevel"], answer: { code: 128, stderr: "fatal: not a git repository" } }],
		});
		await world.command.handler("", ctx);
		expect(lastNotice(world)).toEqual({ message: "/commit failed: not inside a git repository", type: "error" });
	});

	it("without a selected model: after reading the changes, before asking for a message", async () => {
		const { world, ctx } = await setup({ model: false, git: [...STAGED("M\ta.ts\n"), ...READS_BEFORE_THE_MODEL] });
		await world.command.handler("", ctx);
		expect(lastNotice(world)).toEqual({ message: "/commit failed: no model selected", type: "error" });
		expect(world.git.pending).toEqual([]);
	});

	it("when the model does not answer with a Conventional Commits message: nothing is committed", async () => {
		const { world, ctx } = await setup({
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL],
			answers: ["Here you go! I added a thing."],
		});

		await world.command.handler("", ctx);

		expect(lastNotice(world)).toEqual({
			message: "/commit failed: the model did not return a Conventional Commits message:\nHere you go! I added a thing.",
			type: "error",
		});
		expect(ran(world, "commit")).toBe(false);
		expect(world.statuses.at(-1)).toBeUndefined();
	});

	it("reports a model error after the last attempt, counting the attempts", async () => {
		const { world, ctx } = await setup({
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL],
			answers: [{ error: "Connection error" }, { error: "Connection error" }],
		});
		await world.command.handler("", ctx);
		expect(world.modelCalls).toHaveLength(2);
		expect(lastNotice(world)).toMatchObject({ type: "error" });
		expect(lastNotice(world).message).toMatch(/^\/commit failed: no commit message after 2 attempts in \d+s: Connection error$/);
		expect(ran(world, "commit")).toBe(false);
	});

	it("when git commit itself is rejected: git's output, and nothing about a hash", async () => {
		const { world, ctx } = await setup({
			git: [
				...STAGED("M\tsrc/a.ts\n"),
				...READS_BEFORE_THE_MODEL,
				{ args: ["commit", "--message", "feat: add notes\n\nWhy."], answer: { code: 1, stderr: "pre-commit: lint failed\n" } },
			],
			answers: ["feat: add notes\n\nWhy."],
		});
		await world.command.handler("", ctx);
		expect(lastNotice(world)).toEqual({ message: "/commit failed: git commit failed:\npre-commit: lint failed", type: "error" });
		// No hash lookup after a rejected commit (repoRoot's `rev-parse --show-toplevel` aside).
		expect(world.git.calls.some((args) => args[0] === "rev-parse" && args.includes("--short"))).toBe(false);
	});

	it("without a UI, reports on stderr", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { world, ctx } = await setup({
			mode: "print",
			git: [{ args: ["rev-parse", "--show-toplevel"], answer: { code: 128 } }],
		});
		await world.command.handler("", ctx);
		expect(error).toHaveBeenCalledWith("/commit failed: not inside a git repository");
		expect(world.notices).toHaveLength(0);
	});
});

describe("/commit: retries and cancellation", () => {
	it("retries a transient model error under the turn's policy, with the countdown in the footer", async () => {
		const { world, ctx } = await setup({
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL, ...COMMIT("feat: add notes\n\nWhy.")],
			answers: [{ error: "Connection error" }, "feat: add notes\n\nWhy."],
		});

		await world.command.handler("", ctx);

		expect(world.modelCalls).toHaveLength(2);
		expect(world.statuses).toContainEqual(expect.stringMatching(/retry 1\/2 in 1s: Connection error \(\d+s\)/));
		expect(lastNotice(world)).toMatchObject({ type: "info" });
		expect(lastNotice(world).message).toMatch(/^Committed abc1234: feat: add notes/);
	});

	it("the interrupt key aborts the in-flight model call through its signal; nothing is committed", async () => {
		const { world, ctx, press } = await setup({ git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL], answers: [{ abort: true }] });

		const run = world.command.handler("", ctx);
		await vi.waitFor(() => expect(world.modelCalls).toHaveLength(1));
		press("\x1b");
		await run;

		expect(lastNotice(world)).toMatchObject({ type: "info" });
		expect(lastNotice(world).message).toMatch(/^Commit cancelled after \d+s$/);
		expect(ran(world, "commit")).toBe(false);
		expect(world.statuses.at(-1)).toBeUndefined();
	});
});

describe("/commit check: reviewing the message first", () => {
	const REVIEW_CHOICES = ["Yes, commit", "Edit message", "Revise with feedback", "No, cancel"];
	const PROPOSED = "feat: add notes\n\nWhy.";

	it("needs an interactive session, and says so where there is none", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { world, ctx } = await setup({ mode: "print", git: [] });
		await world.command.handler("check", ctx);
		expect(error).toHaveBeenCalledWith("/commit check requires interactive mode");
		expect(world.git.calls).toHaveLength(0);
	});

	it("'Yes, commit' commits the proposed message as it is", async () => {
		const { world, ctx } = await setup({
			selects: ["Yes, commit"],
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL, ...COMMIT(PROPOSED)],
			answers: [PROPOSED],
		});

		await world.command.handler("check", ctx);

		expect(world.choices).toEqual(REVIEW_CHOICES);
		expect(world.widgets).toEqual(["commit-proposal", undefined]); // shown above the editor, then removed
		expect(lastNotice(world)).toMatchObject({ type: "info" });
		expect(lastNotice(world).message).toMatch(/^Committed abc1234: feat: add notes/);
	});

	it("'Edit message' commits what was typed instead", async () => {
		const { world, ctx } = await setup({
			selects: ["Edit message", "Yes, commit"],
			editor: ["fix: add notes\n\nTyped by hand."],
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL, ...COMMIT("fix: add notes\n\nTyped by hand.")],
			answers: [PROPOSED],
		});

		await world.command.handler("check", ctx);

		expect(world.dialogTitles).toEqual(["Commit message"]);
		expect(world.modelCalls).toHaveLength(1); // the edit is the user's, not the model's
		expect(world.git.pending).toEqual([]);
	});

	it("an edited message that is not a Conventional Commits message is reported, and the review goes on", async () => {
		const { world, ctx } = await setup({
			selects: ["Edit message", "No, cancel"],
			editor: ["whatever I feel like"],
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL],
			answers: [PROPOSED],
		});

		await world.command.handler("check", ctx);

		expect(world.notices).toContainEqual({
			message: "the model did not return a Conventional Commits message:\nwhatever I feel like",
			type: "error",
		});
		expect(lastNotice(world)).toEqual({ message: "Commit cancelled", type: "info" });
	});

	it("'No, cancel' commits nothing", async () => {
		const { world, ctx } = await setup({
			selects: ["No, cancel"],
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL],
			answers: [PROPOSED],
		});

		await world.command.handler("check", ctx);

		expect(lastNotice(world)).toEqual({ message: "Commit cancelled", type: "info" });
		expect(ran(world, "commit")).toBe(false);
		expect(world.widgets).toEqual(["commit-proposal", undefined]);
	});

	it("'Revise with feedback' asks the model again with the feedback, then commits the rewrite", async () => {
		const { world, ctx } = await setup({
			selects: ["Revise with feedback", "Yes, commit"],
			inputs: ["shorter"],
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL, ...COMMIT("fix: add notes\n\nBecause.")],
			answers: [PROPOSED, "fix: add notes\n\nBecause."],
		});

		await world.command.handler("check", ctx);

		expect(world.dialogTitles).toEqual(["What should change in the message?"]);
		expect(world.modelCalls).toHaveLength(2);
		expect(world.modelCalls[1]!.prompt).toContain("Your previous message was:\nfeat: add notes\n\nWhy.");
		expect(world.modelCalls[1]!.prompt).toContain("Feedback: shorter");
		expect(lastNotice(world)).toMatchObject({ type: "info" });
		expect(lastNotice(world).message).toMatch(/^Committed abc1234: fix: add notes/);
	});

	it("passing instructions hands them to the model", async () => {
		const { world, ctx } = await setup({
			git: [...STAGED("M\tsrc/a.ts\n"), ...READS_BEFORE_THE_MODEL, ...COMMIT(PROPOSED)],
			answers: [PROPOSED],
		});

		await world.command.handler("mention the migration", ctx);

		expect(world.modelCalls[0]!.prompt).toContain("The user's instructions for the message:\nmention the migration");
	});
});
