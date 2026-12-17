/**
 * A command definition read once into plain structures. The parser, the help and the
 * completion work on these, where the types of a definition no longer matter.
 *
 * A definition that cannot work, a flag spelled twice for instance, is refused here, when
 * the extension registers the command: pi then reports the extension as failed to load.
 *
 * @module
 */

import { deriveHint } from "./synopsis.ts";
import type { ActionSpec, CommandContext, CommandSpec, Completer, Flags, NeedsUI, Params, RestSpec } from "./types.ts";

/** A parameter as the parser reads it. */
export interface ParamModel {
	name: string;
	/** What stands for it in the usage line. */
	placeholder: string;
	description: string;
	required: boolean;
	parse?: (raw: string) => unknown;
	complete?: Completer;
	/** The values accepted, as they are spelled on the command line. */
	choices?: readonly string[];
}

/** A switch or an option as the parser reads it. */
export interface FlagModel {
	/** The name in camelCase, as `run` reads it back: `flags.onExhaust`. */
	name: string;
	/** The long spelling first, then the aliases. */
	spellings: readonly string[];
	description: string;
	switch: boolean;
	/** What stands for the value in the usage line. */
	placeholder: string;
	choices?: readonly string[];
	parse?: (raw: string) => unknown;
	complete?: Completer;
}

/** The free text at the end, as the parser reads it. */
interface RestModel {
	name: string;
	description: string;
	required: boolean;
}

/** The arguments of one invocation, with the types of the definition erased. */
export interface ParsedArgs {
	flags: Record<string, unknown>;
	params: Record<string, unknown>;
	rest: string | undefined;
}

type Runs = (args: ParsedArgs, ctx: CommandContext) => Promise<void> | void;
type Validates = (args: ParsedArgs) => string | undefined;

/** One thing a command does: what it does by default, or a subcommand. */
export interface ActionModel {
	/** The subcommand's word; empty for what the command does by default. */
	word: string;
	/** What the action does, one line. */
	summary: string;
	params: readonly ParamModel[];
	flags: readonly FlagModel[];
	rest?: RestModel;
	needsUI?: NeedsUI;
	validate?: Validates;
	run: Runs;
}

export interface CommandModel {
	name: string;
	/** What the command does, one line. */
	summary: string;
	/** How the command is called, for the `/` menu. */
	hint?: string;
	details: readonly string[];
	examples: readonly string[];
	/** What the command does by default. */
	default: ActionModel;
	subs: readonly ActionModel[];
}

/** A definition with whatever types its own `run` was given. */
type AnyActionSpec = ActionSpec<Flags, Params, RestSpec | undefined>;

/** A command name on the command line: `batch-runner`. */
const COMMAND_NAME = /^[a-z][a-z0-9-]*$/;
/** The key of a parameter, flag or subcommand in a definition: camelCase. */
const KEY = /^[a-z][a-zA-Z0-9]*$/;
/** A flag as it is spelled on the command line: `--on-exhaust`, `-n`. */
const SPELLING = /^(?:--[a-z][a-z0-9-]*|-[a-zA-Z])$/;
/** Reserved for the help of every command. */
export const HELP_SPELLINGS: readonly string[] = ["--help", "-h"];
/** The word that shows the help of every command, like the spellings do. */
export const HELP_WORD = "help";

/** The command-line spelling of a camelCase key of a definition: `onExhaust` becomes `on-exhaust`. */
function kebab(key: string): string {
	return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** Reads a definition. */
export function compile<F extends Flags = Flags, P extends Params = Params, R extends RestSpec | undefined = undefined>(
	name: string,
	spec: CommandSpec<F, P, R>,
): CommandModel {
	if (!COMMAND_NAME.test(name)) throw new Error(`command /${name}: a command name is lowercase letters, digits and dashes`);
	const subs = Object.entries(spec.subs ?? {}).map(([key, sub]) => {
		checkKey(key, `/${name}`, "subcommand");
		return compileAction(kebab(key), `/${name} ${kebab(key)}`, sub.definition as AnyActionSpec);
	});
	const model: CommandModel = {
		name,
		summary: spec.summary,
		hint: spec.hint,
		details: typeof spec.details === "string" ? [spec.details] : (spec.details ?? []),
		examples: spec.examples ?? [],
		default: compileAction("", `/${name}`, spec as unknown as AnyActionSpec),
		subs,
	};
	return { ...model, hint: spec.hint ?? deriveHint(model) };
}

function compileAction(word: string, where: string, spec: AnyActionSpec): ActionModel {
	if (word === HELP_WORD) throw new Error(`${where}: "help" shows the help of a command, so a subcommand cannot be called that`);

	const spellings = new Set<string>(HELP_SPELLINGS);
	const flags = Object.entries(spec.flags ?? {}).map(([key, flag]): FlagModel => {
		checkKey(key, where, "flag");
		const option = typeof flag === "string" ? { description: flag } : flag;
		const all = [`--${kebab(key)}`, ...(option.aliases ?? [])];
		for (const spelling of all) {
			if (!SPELLING.test(spelling)) throw new Error(`${where}: the flag "${spelling}" is not spelled like "--dry-run" or "-n"`);
			if (spellings.has(spelling)) throw new Error(`${where}: the flag "${spelling}" is spelled twice`);
			spellings.add(spelling);
		}
		return {
			name: key,
			spellings: all,
			description: option.description,
			switch: typeof flag === "string",
			placeholder: option.placeholder ?? (option.choices ? option.choices.join("|") : `<${kebab(key)}>`),
			choices: option.choices,
			parse: option.parse,
			complete: option.complete,
		};
	});

	const params = Object.entries(spec.params ?? {}).map(([key, param]): ParamModel => {
		checkKey(key, where, "parameter");
		return {
			name: key,
			placeholder: param.placeholder ?? kebab(key),
			description: param.description,
			required: param.optional !== true,
			parse: param.parse,
			complete: param.complete,
			choices: param.choices,
		};
	});

	if (spec.rest) checkKey(spec.rest.name, where, "name of the free text");

	return {
		word,
		summary: spec.summary ?? "",
		params,
		flags,
		...(spec.rest ? { rest: { name: kebab(spec.rest.name), description: spec.rest.description, required: spec.rest.optional !== true } } : {}),
		...(spec.needsUI ? { needsUI: spec.needsUI } : {}),
		// The functions keep what they do; their argument types are those of this one definition.
		validate: spec.validate as unknown as Validates | undefined,
		run: spec.run as unknown as Runs,
	};
}

/** `where` is the command, `/batch`, or a subcommand of it. */
function checkKey(key: string, where: string, role: string): void {
	if (!KEY.test(key)) throw new Error(`${where}: the ${role} "${key}" is not a name in camelCase, like "onExhaust"`);
}
