/**
 * What a command definition is made of, and what its `run` receives.
 *
 * @module
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

/** The context pi hands to a command handler. */
export type CommandContext = ExtensionCommandContext;

/** Thrown while the arguments are read to refuse input; the command shows it above the usage lines. */
export class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}
}

/** What a completion is asked about: the word being typed. */
export interface CompletionInput {
	/** The word so far, without its opening quote and without the `@` that pi's file completion puts in front. */
	prefix: string;
}

/**
 * Suggests the values of one parameter or option: whole words, each spelled as it goes on the
 * command line (a file name with spaces in quotes, for instance), without those that do not
 * start with the prefix.
 */
export type Completer = (input: CompletionInput) => AutocompleteItem[] | Promise<AutocompleteItem[]>;

/**
 * A parameter: a word at its place, before the free text.
 *
 * `T` is what its `choices` spell and `U` what its `parse` returns; a field without either hands `run` the word.
 */
interface ParamSpec<T extends string = string, U = T> {
	/** What the parameter is, in the help. */
	description: string;
	/** What stands for it in the usage line; its name by default. */
	placeholder?: string;
	/** The command runs without it. */
	optional?: true;
	/** The values accepted, as they are spelled on the command line; completion offers them and the command refuses every other. */
	choices?: readonly T[];
	/**
	 * Turns the word into what `run` receives; the word itself by default. Throw {@link UsageError} to refuse a value.
	 *
	 * The signature must be fixed. A parse that comes out of a generic factory, `oneOf(MODES)`, is not
	 * seen through, and the value widens to `string`: give the field its `choices`.
	 */
	parse?: (raw: string) => U;
	complete?: Completer;
}

/** An option that is given a value: `--count 10`. A switch is only described: `flags: { now: "…" }`. */
interface OptionSpec<T extends string = string, U = T> {
	description: string;
	/** Other spellings, dashes included: "-n", "--max". */
	aliases?: readonly string[];
	/** What stands for the value in the usage line: the choices joined by "|" by default, else the name in angle brackets. */
	placeholder?: string;
	/** The values accepted, as they are spelled on the command line; completion offers them and the command refuses every other. */
	choices?: readonly T[];
	/** Turns the value into what `run` receives; the word itself by default. Throw {@link UsageError} to refuse a value. */
	parse?: (raw: string) => U;
	complete?: Completer;
}

/** A switch, given as its description, or an option with a value. The key is its name in camelCase; on the command line it is kebab-case with two dashes. */
type FlagSpec<T extends string = string, U = T> = string | OptionSpec<T, U>;

/**
 * What `run` receives for one flag: false or true for a switch. For an option, one of its choices or
 * what its `parse` returns (else the word), and undefined when it was not given.
 */
type FlagValue<S extends FlagSpec<string, unknown>> = S extends string
	? boolean
	: (S extends { choices: readonly (infer T)[] } ? T : S extends { parse: (raw: string) => infer T } ? T : string) | undefined;

/** What `run` receives for one parameter: its value, or undefined when it may be left out and was. */
type ParamValue<S extends ParamSpec<string, unknown>> = S extends { optional: true } ? ParamValueOf<S> | undefined : ParamValueOf<S>;

type ParamValueOf<S extends ParamSpec<string, unknown>> = S extends { choices: readonly (infer T)[] }
	? T
	: S extends { parse: (raw: string) => infer T }
		? T
		: string;

/** The free text at the end of the command line: a prompt, a goal, instructions. */
export interface RestSpec {
	/** What the text is; it stands for the text in the usage line: `/<command> <goal>`. */
	name: string;
	description: string;
	/** The command runs without it. */
	optional?: true;
}

export type Params = Record<string, ParamSpec<string, unknown>>;
export type Flags = Record<string, FlagSpec<string, unknown>>;
/** Where the command runs: in the terminal UI only, or wherever something can be shown (the terminal UI and RPC). */
export type NeedsUI = "tui" | "any";

/** The arguments of one invocation, as `run` and `validate` read them. */
interface Parsed<F extends Flags, P extends Params, R extends RestSpec | undefined> {
	/** The switches and options that were given. A switch is false when it was not. */
	flags: { [K in keyof F]: FlagValue<F[K]> };
	/** The parameters by name. */
	params: { [K in keyof P]: ParamValue<P[K]> };
	/** The free text from its first word on, as typed; one word in quotes is the word without them. Undefined when there was none or the command takes none. */
	rest: R extends { optional: true } ? string | undefined : R extends RestSpec ? string : undefined;
}

/** One thing a command does: by default, or as a subcommand. */
export interface ActionSpec<F extends Flags = Flags, P extends Params = Params, R extends RestSpec | undefined = undefined> {
	/** What the action does, one line; the help lists a subcommand under it. */
	summary?: string;
	params?: P;
	flags?: F;
	rest?: R;
	/** Where the action runs. Elsewhere it says so and does nothing. */
	needsUI?: NeedsUI;
	/** Refuses what the fields allow on their own, two options that exclude each other for instance; returns what is wrong. It runs once the fields are read. */
	validate?: (args: Parsed<F, P, R>) => string | undefined;
	/** The action itself. */
	run: (args: Parsed<F, P, R>, ctx: CommandContext) => Promise<void> | void;
}

/** A subcommand as {@link sub} hands it to {@link command}. */
export interface Subcommand {
	/** The definition as it was given. Only the command kit reads it. */
	readonly definition: unknown;
}

/** A command: what it does by default, and the other things it does by their first word. */
export interface CommandSpec<F extends Flags = Flags, P extends Params = Params, R extends RestSpec | undefined = undefined> extends ActionSpec<
	F,
	P,
	R
> {
	/** What the command does, one line: in the `/` menu and at the top of the help. */
	summary: string;
	/** How the command is called, for the `/` menu: "[--purge]", "<goal>". Derived from the definition when left out. */
	hint?: string;
	/** What the help says between the usage and the examples: a paragraph, or the lines of a list. */
	details?: string | readonly string[];
	/** Command lines to copy, under "Examples:". */
	examples?: readonly string[];
	/** The other things the command does, by their first word: `subs: { stop: sub({ … }) }` for `/batch stop`. The key is the word in camelCase. */
	subs?: Readonly<Record<string, Subcommand>>;
}
