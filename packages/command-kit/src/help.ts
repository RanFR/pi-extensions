/**
 * The texts a command shows: its help, an error with the usage, and its line in the `/` menu.
 *
 * @module
 */

import type { CommandModel } from "./model.ts";
import { angle, usageLines } from "./synopsis.ts";

/** The usage under its heading: what an error shows below what is wrong. */
export function usage(command: CommandModel): string {
	return ["Usage:", ...usageLines(command).map((line) => `  ${line}`)].join("\n");
}

/** What is wrong, and how the command is called. */
export function usageError(command: CommandModel, problem: string): string {
	return `${problem}\n${usage(command)}`;
}

/** The command's line in the `/` menu, in the form pi gives its own commands: `<provider/model> — Select a model`. */
export function description(command: CommandModel): string {
	return command.hint ? `${command.hint} — ${command.summary}` : command.summary;
}

/** A word or words on the left, what they are for on the right. */
interface Row {
	spelling: string;
	description: string;
}

/** Two columns with a gap, when there is something to put on the right. */
function listed(rows: readonly Row[]): string[] {
	const width = Math.max(...rows.map((row) => (row.description ? row.spelling.length : 0)));
	return rows.map((row) => `  ${row.description ? `${row.spelling.padEnd(width)}  ${row.description}` : row.spelling}`);
}

/** The parameters, the flags and the free text of a command; those of a subcommand follow its word. */
function argumentsAndOptions(command: CommandModel): { rows: Row[]; positional: boolean } {
	const rows: Row[] = [];
	let positional = false;
	for (const action of [command.default, ...command.subs]) {
		const before = action.word ? `${action.word} ` : "";
		const add = (spelling: string, description: string, isPositional: boolean): void => {
			rows.push({ spelling: `${before}${spelling}`, description });
			positional = positional || isPositional;
		};
		for (const param of action.params) add(angle(param), param.description, true);
		for (const flag of action.flags) {
			// The value stands once, after the last spelling: `--count, --max, -n N`.
			add(`${flag.spellings.join(", ")}${flag.switch ? "" : ` ${flag.placeholder}`}`, flag.description, false);
		}
		if (action.rest) add(action.rest.required ? `<${action.rest.name}>` : `[${action.rest.name}]`, action.rest.description, true);
	}
	return { rows, positional };
}

/** Everything the help says, top to bottom. */
export function help(command: CommandModel): string {
	const text = [`/${command.name} — ${command.summary}`, "", usage(command)];
	if (command.subs.length > 0) {
		text.push("", "Commands:", ...listed(command.subs.map((sub) => ({ spelling: sub.word, description: sub.summary }))));
	}
	const { rows, positional } = argumentsAndOptions(command);
	if (rows.length > 0) text.push("", positional ? "Arguments and options:" : "Options:", ...listed(rows));
	if (command.details.length > 0) text.push("", ...command.details);
	if (command.examples.length > 0) text.push("", "Examples:", ...command.examples.map((line) => `  ${line}`));
	return text.join("\n");
}
