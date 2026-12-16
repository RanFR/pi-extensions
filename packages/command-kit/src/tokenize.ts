/**
 * Word splitting for command lines. The parser and the completion share it: the two must
 * agree on where a word begins, or a completion would replace the wrong text.
 *
 * - Whitespace separates words.
 * - A word that starts with `"`, or with `'`, runs to the matching quote and keeps what is
 *   between them, spaces included; the quotes go. Nowhere else does a quote mean anything.
 * - A `@` in front of a word is dropped: pi's file completion inserts `@path`, and nothing
 *   else on a command line is meant by it. A lone `@` is a word of its own.
 * - Every other character is itself, the backslash included: a Windows path stays as typed.
 *
 * @module
 */

import { UsageError } from "./types.ts";

/** One word of a command line. */
export interface Token {
	/** The word as the command reads it: without its quotes and without a leading `@`. */
	value: string;
	/** Where the word starts in the text: at a quote or a `@` when there is one. */
	start: number;
	/** One past the last character of the word. */
	end: number;
	/** The word was one pair of quotes and nothing else. */
	quoted: boolean;
}

const WHITESPACE = /\s/;
const QUOTES = new Set(['"', "'"]);

/**
 * Splits `input` into words.
 *
 * A quote that is never closed is refused in strict mode; the completion reads it as running
 * to the end of the text, because that is what the user is in the middle of typing.
 *
 * @throws {UsageError} In strict mode, for a quote that is never closed, or for text that
 *   follows a closing quote on the same word.
 */
export function tokenize(input: string, mode: "strict" | "lenient"): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < input.length) {
		const lead = input[i];
		if (lead === undefined || WHITESPACE.test(lead)) {
			i += 1;
			continue;
		}
		const start = i;
		// The file-mention prefix, when a word follows it.
		if (lead === "@" && i + 1 < input.length && !WHITESPACE.test(input[i + 1] ?? "")) i += 1;

		const quote = input[i];
		const opened = quote !== undefined && QUOTES.has(quote);
		if (opened) i += 1;
		let value = "";
		let closed = false;
		while (i < input.length) {
			const ch = input[i];
			if (ch === undefined) break;
			if (opened) {
				if (ch === quote) {
					i += 1;
					closed = true;
					break;
				}
				value += ch;
				i += 1;
				continue;
			}
			if (WHITESPACE.test(ch)) break;
			value += ch;
			i += 1;
		}
		if (mode === "strict") {
			if (opened && !closed) throw new UsageError(`Unclosed ${quote} quote in arguments.`);
			const after = input[i];
			if (closed && after !== undefined && !WHITESPACE.test(after)) {
				throw new UsageError(`Nothing may follow the closing quote of "${value}".`);
			}
		}
		const quoted = closed && (i >= input.length || WHITESPACE.test(input[i] ?? ""));
		tokens.push({ value, start, end: i, quoted });
	}
	return tokens;
}
