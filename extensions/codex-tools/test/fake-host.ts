/**
 * Test host for the codex-tools commands.
 *
 * A fake ExtensionAPI that captures the registered command, a fake `pi.exec`
 * that answers from a script, and a fake ExtensionCommandContext that records
 * what a command shows, asks and sends. Each test then only describes the git
 * answers and the UI choices it cares about.
 */

import type { Component } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";

/** One canned answer for a git invocation. Missing fields default to empty output and exit code 0. */
interface GitAnswer {
	stdout?: string;
	stderr?: string;
	code?: number;
	killed?: boolean;
	truncated?: boolean;
}

/** Answers one git invocation. `args` excludes the leading `-c <config>` pairs (see {@link gitArguments}). */
export type GitScript = (args: string[]) => GitAnswer;

/** The git subcommand and its flags: what is left of the arguments after the `-c <config>` pairs every call starts with. */
export function gitArguments(args: readonly string[]): string[] {
	let i = 0;
	while (args[i] === "-c") i += 2;
	return args.slice(i);
}

export interface HostOptions {
	mode?: "tui" | "print" | "rpc" | "json";
	/** Defaults to true outside print and json mode. */
	hasUI?: boolean;
	/** Whether the agent is idle; defaults to true. */
	idle?: boolean;
	/** The directory the command runs in; `/repo` by default. A command that looks at the file system gets a real one. */
	cwd?: string;
	git?: GitScript;
	/** Answers to `ui.select`, consumed in order. `undefined` models a dismissed dialog. */
	selects?: Array<string | undefined>;
	/** Answers to `ui.input`, consumed in order. `undefined` models a cancelled dialog. */
	inputs?: Array<string | undefined>;
	/** Answer to `ui.confirm`; defaults to false. */
	confirm?: boolean;
	/** Session entries returned by `sessionManager.getBranch()`. */
	branch?: unknown[];
	/** The session's model, as `ctx.model` reports it; unset models "no model selected". */
	model?: unknown;
	/** Whether `modelRegistry.hasConfiguredAuth()` says yes; defaults to false. */
	auth?: boolean;
	/** Answers `modelRegistry.complete`; defaults to an empty answer, so a test says what the model returns. */
	complete?: (request: unknown, options: unknown) => Promise<unknown>;
}

export interface Host {
	/** The command the extension registered. */
	command: RegisteredCommand;
	ctx: ExtensionCommandContext;
	/** Every prompt sent into the session, with the delivery options. */
	sent: Array<{ prompt: string; options: unknown }>;
	notices: Array<{ message: string; type: string | undefined }>;
	selects: Array<{ title: string; options: string[] }>;
	/** Titles of the `ui.input` dialogs. */
	inputs: string[];
	confirmations: Array<{ title: string; message: string }>;
	statuses: Array<[key: string, text: string | undefined]>;
	/** Git arguments of every invocation, without the leading `-c <config>` pairs. */
	gitCalls: string[][];
	/** Every `modelRegistry.complete` call with the model, the request and the options it was given. */
	modelCalls: Array<{ model: unknown; request: unknown; options: unknown }>;
	/** Components opened through `ui.custom`, oldest first. */
	overlays: Component[];
	/** Resolves the oldest open overlay with `value` (what its `done` callback receives). */
	closeOverlay: (value?: unknown) => void;
	/** How often the open overlays asked for a repaint. */
	renders: number;
}

/** The shape of a git repository as the helpers in git.ts read it. */
export interface Repository {
	/** What `defaultBranch()` detects: `origin/<name>` answers symbolic-ref, a plain name is a local branch. */
	defaultBranch?: string;
	/** Local branches (also what `rev-parse --verify` accepts). */
	branches?: string[];
	mergeBase?: string;
	subjectOf?: (sha: string) => string;
}

const NOT_A_SYMBOLIC_REF = "fatal: ref refs/remotes/origin/HEAD is not a symbolic ref";

/** A repository answering every read-only helper in git.ts; unknown calls fail loudly. */
export function repository(repo: Repository = {}): GitScript {
	const branches = repo.branches ?? (repo.defaultBranch && !repo.defaultBranch.startsWith("origin/") ? [repo.defaultBranch] : []);
	return (args) => {
		const last = args.at(-1) ?? "";
		if (args.includes("--is-inside-work-tree")) return { stdout: "true\n" };
		if (args[0] === "symbolic-ref") {
			return repo.defaultBranch?.startsWith("origin/") ? { stdout: `${repo.defaultBranch}\n` } : { code: 128, stderr: NOT_A_SYMBOLIC_REF };
		}
		if (args[0] === "rev-parse" && args.includes("--verify")) return branches.includes(last) ? {} : { code: 128 };
		if (args[0] === "branch") return { stdout: `${branches.join("\n")}\n` };
		if (args[0] === "merge-base") return { stdout: `${repo.mergeBase ?? "0000000000000000000000000000000000000000"}\n` };
		if (args[0] === "log") return { stdout: `${repo.subjectOf?.(last) ?? `Subject of ${last}`}\n` };
		return { code: 128, stderr: `unexpected git call: ${args.join(" ")}` };
	};
}

/** A directory that is not inside a git repository. */
export const notARespository: GitScript = (args) =>
	args.includes("--is-inside-work-tree")
		? { stdout: "false\n", code: 128, stderr: "fatal: not a git repository" }
		: { code: 128, stderr: "fatal: not a git repository" };

/**
 * Creates the fake pi and context. Register the command under test on the
 * returned `pi`, e.g. `registerReviewCommand(pi)`, then read `host`.
 */
export function createHost(options: HostOptions = {}): { pi: ExtensionAPI; host: Host } {
	const mode = options.mode ?? "tui";
	const hasUI = options.hasUI ?? (mode !== "print" && mode !== "json");
	const git = options.git ?? notARespository;

	const host: Host = {
		command: undefined as unknown as RegisteredCommand,
		ctx: undefined as unknown as ExtensionCommandContext,
		sent: [],
		notices: [],
		selects: [],
		inputs: [],
		confirmations: [],
		statuses: [],
		gitCalls: [],
		modelCalls: [],
		overlays: [],
		closeOverlay: () => {},
		renders: 0,
	};

	const ctx = {
		mode,
		hasUI,
		cwd: options.cwd ?? "/repo",
		isIdle: () => options.idle ?? true,
		model: options.model,
		sessionManager: { getBranch: () => options.branch ?? [] },
		modelRegistry: {
			hasConfiguredAuth: () => options.auth ?? false,
			complete: async (model: unknown, request: unknown, callOptions: unknown) => {
				host.modelCalls.push({ model, request, options: callOptions });
				return options.complete ? options.complete(request, callOptions) : { content: [] };
			},
		},
		ui: {
			notify: (message: string, type?: string) => {
				host.notices.push({ message, type });
			},
			select: async (title: string, selectOptions: string[]) => {
				host.selects.push({ title, options: selectOptions });
				return options.selects?.shift();
			},
			input: async (title: string) => {
				host.inputs.push(title);
				return options.inputs?.shift();
			},
			confirm: async (title: string, message: string) => {
				host.confirmations.push({ title, message });
				return options.confirm ?? false;
			},
			setStatus: (key: string, text: string | undefined) => {
				host.statuses.push([key, text]);
			},
			custom: (factory: (...args: unknown[]) => Component) =>
				new Promise((resolve) => {
					const done = (value?: unknown) => {
						host.overlays.shift();
						resolve(value);
					};
					host.closeOverlay = done;
					host.overlays.push(
						factory(
							{ terminal: { columns: 100, rows: 24 }, requestRender: () => void host.renders++ },
							// Styling is irrelevant here: every role returns the text it was given
							// (the last argument, so that `fg(role, text)` and `bold(text)` both work).
							new Proxy(
								{},
								{
									get:
										() =>
										(...args: unknown[]) =>
											String(args.at(-1) ?? ""),
								},
							),
							{ matches: () => false },
							done,
						),
					);
				}),
		},
	};

	const pi = {
		registerCommand: (name: string, command: RegisteredCommand) => {
			host.command = { ...command, name };
		},
		sendUserMessage: (prompt: string, sendOptions?: unknown) => {
			host.sent.push({ prompt, options: sendOptions });
		},
		exec: async (_command: string, args: string[]) => {
			const gitArgs = gitArguments(args);
			host.gitCalls.push(gitArgs);
			return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...git(gitArgs) };
		},
	};

	host.ctx = ctx as unknown as ExtensionCommandContext;
	return { pi: pi as unknown as ExtensionAPI, host };
}

/** The prompt a command sent at `index` (default: its only prompt), failing when it sent nothing there. */
export function sentPrompt(host: Host, index = 0): string {
	const sent = host.sent[index];
	if (!sent) throw new Error(`expected a sent prompt at index ${index}, got ${host.sent.length} in total`);
	return sent.prompt;
}

/** The last notification, failing when the command showed nothing. */
export function lastNotice(host: Host): { message: string; type: string | undefined } {
	const notice = host.notices.at(-1);
	if (!notice) throw new Error("expected a notification, got none");
	return notice;
}
