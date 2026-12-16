/**
 * How a command is called: the usage lines of its help and of its errors, and the shorter
 * hint that the `/` menu shows.
 *
 * @module
 */

import type { ActionModel, CommandModel, FlagModel, ParamModel } from "./model.ts";

/** A form long enough to list every flag, or short enough for the `/` menu, which folds them into "[options]". */
type Form = "long" | "short";

/** Flags up to this many are listed in the hint of the `/` menu; more become "[options]". */
const HINT_FLAGS = 2;

/** The spelling a flag is listed by: its long one. */
export function lead(flag: FlagModel): string {
	return flag.spellings[0] ?? `--${flag.name}`;
}

/** What stands for a parameter: `<interval>`. */
export function placeholder(param: ParamModel): string {
	return param.placeholder.startsWith("<") ? param.placeholder : `<${param.placeholder}>`;
}

/** A parameter in the usage line: `<interval>`; `[<branch>]` when it may be left out. */
export function angle(param: ParamModel): string {
	return param.required ? placeholder(param) : `[${placeholder(param)}]`;
}

/** The parameters, flags and free text of an action, in the order they are read. */
function argumentsOf(action: ActionModel, form: Form): string {
	const params = action.params.map(angle);
	const flags =
		form === "long" || action.flags.length <= HINT_FLAGS
			? action.flags.map((flag) => (flag.switch ? `[${lead(flag)}]` : `[${lead(flag)} ${flag.placeholder}]`))
			: action.flags.length > 0
				? ["[options]"]
				: [];
	const rest = action.rest ? [action.rest.required ? `<${action.rest.name}>` : `[${action.rest.name}]`] : [];
	return [...params, ...flags, ...rest].join(" ");
}

/** `/<command>` for what it does by default, `/<command> <word>` for a subcommand. */
export function path(command: CommandModel, action: ActionModel): string {
	return `/${command.name}${action.word ? ` ${action.word}` : ""}`;
}

/** One usage line per way there is to call the command. */
export function usageLines(command: CommandModel): string[] {
	return [command.default, ...command.subs].map((action) => {
		const args = argumentsOf(action, "long");
		return `${path(command, action)}${args ? ` ${args}` : ""}`;
	});
}

/**
 * How the command is called, for the `/` menu: `<manifest> [options] | stop [--now]`, `[off | on]`.
 * Undefined for a command that takes nothing.
 */
export function deriveHint(command: CommandModel): string | undefined {
	const forms = [argumentsOf(command.default, "short"), ...command.subs.map((sub) => [sub.word, argumentsOf(sub, "short")].join(" ").trim())];
	const given = forms.filter((form) => form.length > 0);
	if (given.length === 0) return undefined;
	const hint = given.join(" | ");
	// What is there to type is optional; a list that does not show it by a bracket is given one.
	return /^[<[]/.test(hint) ? hint : `[${hint}]`;
}
