/**
 * Suggests the next word of a command line.
 *
 * pi hands over everything typed after the command name, and replaces all of it with the
 * value of the item the user picks. So the words before the cursor are read the way the
 * parser reads them, to learn what can come next, and every value is the whole line up to
 * that word with the word added, a space behind it: the next word begins there.
 *
 * @module
 */

import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { type ActionModel, type CommandModel, type FlagModel, HELP_SPELLINGS, HELP_WORD, type ParamModel } from "./model.ts";
import { type Token, tokenize } from "./tokenize.ts";
import type { CompletionInput } from "./types.ts";

const HELP_DESCRIPTION = "Show this help";

/** What the words before the cursor leave room for. */
type Position =
	| { kind: "none" }
	/** The value of an option whose name is the last word before the cursor. */
	| { kind: "value"; flag: FlagModel }
	| WordPosition;

/** A word to type: what the words before it leave room for. */
interface WordPosition {
	kind: "word";
	action: ActionModel;
	/** The options already on the line. */
	used: readonly FlagModel[];
	/** How many positional parameters are filled. */
	filled: number;
	/** Nothing is typed yet: a subcommand may come. */
	first: boolean;
	/** `--` was typed: no option may follow. */
	flagsEnded: boolean;
}

const NONE: Position = { kind: "none" };

/** Suggests the word being typed, or null when there is nothing to suggest. */
export async function complete(command: CommandModel, typed: string): Promise<AutocompleteItem[] | null> {
	const tokens = tokenize(typed, "lenient");
	const last = tokens[tokens.length - 1];
	const atNewWord = !last || last.end < typed.length;
	const current = atNewWord ? undefined : last;
	const before = atNewWord ? tokens : tokens.slice(0, -1);
	const input: CompletionInput = { prefix: current?.value ?? "" };
	// The line up to the word being typed; the word goes with its opening quote or `@`.
	const head = current ? typed.slice(0, current.start) : typed;
	const item = (piece: AutocompleteItem): AutocompleteItem => ({ ...piece, value: `${head}${piece.value} ` });

	const position = read(command, before);
	if (position.kind === "none") return null;

	const items: AutocompleteItem[] = [];
	if (position.kind === "value") items.push(...(await values(position.flag, input)));
	else items.push(...(await words(command, position, input)));
	return items.length > 0 ? items.map(item) : null;
}

/** What may come where a word goes: a subcommand, an option, the value of the next parameter. */
async function words(command: CommandModel, position: WordPosition, input: CompletionInput): Promise<AutocompleteItem[]> {
	const { action, used, filled, first, flagsEnded } = position;
	return [
		...(first ? subcommands(command, input.prefix) : []),
		...(flagsEnded ? [] : options(action, used, input.prefix)),
		...(action.params[filled] ? await values(action.params[filled], input) : []),
	];
}

/** The subcommands that start with the prefix, and the help, which is a word like them. */
function subcommands(command: CommandModel, prefix: string): AutocompleteItem[] {
	const items = command.subs
		.filter((sub) => sub.word.startsWith(prefix))
		.map((sub) => ({ value: sub.word, label: sub.word, description: sub.summary }));
	if (HELP_WORD.startsWith(prefix)) items.push({ value: HELP_WORD, label: HELP_WORD, description: HELP_DESCRIPTION });
	return items;
}

/** The options not yet on the line, each in the first of its spellings that starts with the prefix; and the help where they are. */
function options(action: ActionModel, used: readonly FlagModel[], prefix: string): AutocompleteItem[] {
	const items: AutocompleteItem[] = [];
	for (const flag of action.flags) {
		if (used.includes(flag)) continue;
		const spelling = flag.spellings.find((candidate) => candidate.startsWith(prefix));
		if (spelling) items.push({ value: spelling, label: spelling, description: flag.description });
	}
	// The help is a flag like the others, and is offered where they are: after a dash.
	if (prefix.startsWith("-")) {
		for (const spelling of HELP_SPELLINGS) {
			if (spelling.startsWith(prefix)) items.push({ value: spelling, label: spelling, description: HELP_DESCRIPTION });
		}
	}
	return items;
}

/** What an option with a value, or a parameter, takes. A completer of its own names what to offer; otherwise the choices do, and one with neither offers nothing. */
function values(target: FlagModel | ParamModel, input: CompletionInput): Promise<AutocompleteItem[]> | AutocompleteItem[] {
	return target.complete ? target.complete(input) : choices(target, input.prefix);
}

/** The words before the cursor, read like the parser reads them. */
function read(command: CommandModel, before: readonly Token[]): Position {
	const sub = before[0] ? command.subs.find((candidate) => candidate.word === before[0]?.value) : undefined;
	const action = sub ?? command.default;
	const used: FlagModel[] = [];
	let filled = 0;
	let flagsEnded = false;

	for (let i = sub ? 1 : 0; i < before.length; i++) {
		const word = before[i]?.value ?? "";
		if (word === "--") {
			flagsEnded = true;
			continue;
		}
		if (!flagsEnded && word.startsWith("-")) {
			if (HELP_SPELLINGS.includes(word)) return NONE;
			const flag = action.flags.find((candidate) => candidate.spellings.includes(word));
			if (!flag) return NONE;
			used.push(flag);
			if (!flag.switch) {
				// The word being typed is the value.
				if (i + 1 >= before.length) return { kind: "value", flag };
				i += 1;
			}
			continue;
		}
		if (action.params[filled]) {
			filled += 1;
			continue;
		}
		// The free text begins here, or nothing may follow: either way there is nothing to suggest.
		return NONE;
	}
	return { kind: "word", action, used, filled, first: before.length === 0, flagsEnded };
}

/** The choices of an option or a parameter that start with the prefix. */
function choices(target: FlagModel | ParamModel, prefix: string): AutocompleteItem[] {
	return (target.choices ?? []).filter((choice) => choice.startsWith(prefix)).map((choice) => ({ value: choice, label: choice }));
}
