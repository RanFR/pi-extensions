/**
 * Reads the arguments of one invocation.
 *
 * - The first word names a subcommand when the command has one by that name.
 * - A word that starts with `-` is a flag. A switch stands alone; an option takes the word
 *   after it as its value.
 * - `--help` and `-h` wherever a flag is read, and `help` when it is all that was typed,
 *   show the help instead.
 * - `--` ends the flags: every word after it is a parameter or free text, dashes included.
 * - What is neither a flag nor a parameter still unfilled begins the free text, which runs
 *   to the end as typed.
 *
 * @module
 */

import { type ActionModel, type CommandModel, type FlagModel, HELP_SPELLINGS, HELP_WORD, type ParamModel, type ParsedArgs } from "./model.ts";
import { angle, lead, placeholder } from "./synopsis.ts";
import { type Token, tokenize } from "./tokenize.ts";
import { UsageError } from "./types.ts";

export type Outcome = { kind: "help" } | { kind: "run"; action: ActionModel; args: ParsedArgs };

const HELP: Outcome = { kind: "help" };

/**
 * Reads `raw`, everything after the command name.
 *
 * @throws {UsageError} For input the command does not accept, saying what is wrong.
 */
export function parse(command: CommandModel, raw: string): Outcome {
	const text = raw.trim();
	const tokens = tokenize(text, "strict");
	const first = tokens[0];
	const sub = first ? command.subs.find((candidate) => candidate.word === first.value) : undefined;
	const action = sub ?? command.default;
	// Every parameter and flag is there from the start, with what it is when not given.
	const args: ParsedArgs = {
		flags: Object.fromEntries(action.flags.map((flag) => [flag.name, flag.switch ? false : undefined])),
		params: Object.fromEntries(action.params.map((param) => [param.name, undefined])),
		rest: undefined,
	};
	const unfilled = [...action.params];
	let flagsEnded = false;

	for (let i = sub ? 1 : 0; i < tokens.length; i++) {
		const word = tokens[i]?.value ?? "";
		if (word === "--") {
			flagsEnded = true;
			continue;
		}
		// `help` is a word, not a flag: it counts only when it is all that was typed, since a free text can begin with it.
		if (!flagsEnded && word === HELP_WORD && tokens.length === 1) return HELP;
		if (!flagsEnded && word.startsWith("-")) {
			if (HELP_SPELLINGS.includes(word)) return HELP;
			i += readFlag(action, args, tokens, i);
			continue;
		}
		const param = unfilled[0];
		if (param) {
			unfilled.shift();
			args.params[param.name] = readParam(param, word);
			continue;
		}
		if (action.rest) {
			args.rest = freeText(text, tokens, i);
			break;
		}
		throw new UsageError(`Unexpected argument "${word}".`);
	}

	const missing = unfilled.find((param) => param.required);
	if (missing) throw new UsageError(`Missing ${angle(missing)}.`);
	if (action.rest?.required && args.rest === undefined) throw new UsageError(`Missing <${action.rest.name}>.`);
	const problem = action.validate?.(args);
	if (problem) throw new UsageError(problem);
	return { kind: "run", action, args };
}

/**
 * Reads the option at `at` into `args`: a switch as on, one with a value together with the
 * token after it. Returns how many tokens the option took beyond its name.
 *
 * @throws {UsageError} For an option the action does not have, or one whose value is missing.
 */
function readFlag(action: ActionModel, args: ParsedArgs, tokens: readonly Token[], at: number): number {
	const word = tokens[at]?.value ?? "";
	const flag = action.flags.find((candidate) => candidate.spellings.includes(word));
	if (!flag) throw new UsageError(`Unknown option "${word}".`);
	if (flag.switch) {
		args.flags[flag.name] = true;
		return 0;
	}
	const value = tokens[at + 1];
	if (!value) throw new UsageError(`Missing the value of ${lead(flag)}.`);
	args.flags[flag.name] = readValue(flag, value.value);
	return 1;
}

function readParam(param: ParamModel, raw: string): unknown {
	if (param.choices && !param.choices.includes(raw)) {
		throw new UsageError(`${angle(param)} must be ${listed(param.choices)}; got "${raw}".`);
	}
	if (!param.parse) return raw;
	try {
		return param.parse(raw);
	} catch (error) {
		throw refused(error, placeholder(param));
	}
}

function readValue(flag: FlagModel, raw: string): unknown {
	if (flag.choices && !flag.choices.includes(raw)) {
		throw new UsageError(`${lead(flag)} takes ${listed(flag.choices)}; got "${raw}".`);
	}
	if (!flag.parse) return raw;
	try {
		return flag.parse(raw);
	} catch (error) {
		throw refused(error, lead(flag));
	}
}

/** A refusal from a definition's own `parse`, with what it refused in front of it. Anything else is not the parser's. */
function refused(error: unknown, by: string): unknown {
	return error instanceof UsageError ? new UsageError(`${by}: ${error.message}`) : error;
}

/** "pause, skip or abort". */
function listed(values: readonly string[]): string {
	return values.length > 1 ? `${values.slice(0, -1).join(", ")} or ${values.at(-1)}` : (values[0] ?? "");
}

/** The free text from the word at `from` on, as typed. One word in quotes is that word without them. */
function freeText(text: string, tokens: readonly Token[], from: number): string {
	const first = tokens[from];
	if (!first) return "";
	return first.quoted && first.end === text.length ? first.value : text.slice(first.start);
}
