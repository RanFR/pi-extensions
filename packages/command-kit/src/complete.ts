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
import { HELP_SPELLINGS, HELP_WORD, type ActionModel, type CommandModel, type FlagModel, type ParamModel } from "./model.ts";
import { tokenize, type Token } from "./tokenize.ts";
import type { CompletionInput } from "./types.ts";

const HELP_DESCRIPTION = "Show this help";

/** What the words before the cursor leave room for. */
type Position =
	| { kind: "none" }
	/** The value of an option whose name is the last word before the cursor. */
	| { kind: "value"; flag: FlagModel }
	| { kind: "word"; action: ActionModel; used: readonly FlagModel[]; filled: number; first: boolean; flagsEnded: boolean };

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
	if (position.kind === "value") {
		const found = position.flag.complete ? await position.flag.complete(input) : choices(position.flag, input.prefix);
		items.push(...found);
	} else {
		const { action, used, filled, first, flagsEnded } = position;
		if (first) {
			for (const sub of command.subs) {
				if (sub.word.startsWith(input.prefix)) items.push({ value: sub.word, label: sub.word, description: sub.summary });
			}
			if (HELP_WORD.startsWith(input.prefix)) items.push({ value: HELP_WORD, label: HELP_WORD, description: HELP_DESCRIPTION });
		}
		if (!flagsEnded) {
			for (const flag of action.flags) {
				if (used.includes(flag)) continue;
				const spelling = flag.spellings.find((candidate) => candidate.startsWith(input.prefix));
				if (spelling) items.push({ value: spelling, label: spelling, description: flag.description });
			}
			// The help is a flag like the others, and is offered where they are: after a dash.
			if (input.prefix.startsWith("-")) {
				for (const spelling of HELP_SPELLINGS) {
					if (spelling.startsWith(input.prefix)) items.push({ value: spelling, label: spelling, description: HELP_DESCRIPTION });
				}
			}
		}
		const param = action.params[filled];
		// A completer of its own names what to offer; otherwise the choices do, and a parameter with neither offers nothing.
		if (param) items.push(...(param.complete ? await param.complete(input) : choices(param, input.prefix)));
	}
	return items.length > 0 ? items.map(item) : null;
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
