import { describe, expect, it } from "vitest";
import { tokenize } from "../src/tokenize.ts";
import { UsageError } from "../src/types.ts";

/** The words with what the parser and the completion need of them. */
function words(input: string, mode: "strict" | "lenient" = "strict") {
	return tokenize(input, mode).map((token) => [token.value, token.start, token.end, token.quoted]);
}

describe("tokenize", () => {
	it("splits on whitespace, however much of it there is", () => {
		expect(words("  stop\t--now  ")).toEqual([
			["stop", 2, 6, false],
			["--now", 7, 12, false],
		]);
		expect(words("")).toEqual([]);
		expect(words("   ")).toEqual([]);
	});

	it("keeps a quoted value with spaces together and drops the quotes", () => {
		expect(words('"my tasks.md" --dry-run')).toEqual([
			["my tasks.md", 0, 13, true],
			["--dry-run", 14, 23, false],
		]);
		expect(words("'single quoted' x")).toEqual([
			["single quoted", 0, 15, true],
			["x", 16, 17, false],
		]);
		expect(words('""')).toEqual([["", 0, 2, true]]);
	});

	it("means nothing by a quote that does not start the word", () => {
		// A file name with an apostrophe is a word like any other.
		expect(words("bob's-tasks.md")).toEqual([["bob's-tasks.md", 0, 14, false]]);
	});

	it("leaves every other character as it is, the backslash included", () => {
		// A Windows path must survive: it is the manifest the user named.
		expect(words("C:\\Users\\me\\tasks.md")).toEqual([["C:\\Users\\me\\tasks.md", 0, 20, false]]);
	});

	it("drops the @ that pi's file completion puts in front of a path", () => {
		expect(words("@tasks.md --dry-run")).toEqual([
			["tasks.md", 0, 9, false],
			["--dry-run", 10, 19, false],
		]);
		expect(words('@"my tasks.md"')).toEqual([["my tasks.md", 0, 14, true]]);
	});

	it("keeps a @ that is in the name, or on its own", () => {
		expect(words('"@my tasks.md"')).toEqual([["@my tasks.md", 0, 14, true]]);
		expect(words("@ x")).toEqual([
			["@", 0, 1, false],
			["x", 2, 3, false],
		]);
	});

	it("marks a word as quoted only when the quotes are all there is around it", () => {
		expect(words('"a"')).toEqual([["a", 0, 3, true]]);
		// Lenient mode is for a user in the middle of typing.
		expect(words('"a"b', "lenient")).toEqual([
			["a", 0, 3, false],
			["b", 3, 4, false],
		]);
	});

	it("refuses, for the parser, a quote that is never closed", () => {
		expect(() => tokenize('"my tasks.md', "strict")).toThrow(UsageError);
		expect(() => tokenize('"my tasks.md', "strict")).toThrow('Unclosed " quote in arguments.');
		expect(() => tokenize("'x", "strict")).toThrow("Unclosed ' quote in arguments.");
	});

	it("refuses, for the parser, text on the same word after a closing quote", () => {
		expect(() => tokenize('"tasks.md"--dry-run', "strict")).toThrow('Nothing may follow the closing quote of "tasks.md".');
	});

	it("reads, for the completion, an open quote as running to the end of the text", () => {
		expect(words('"my ta', "lenient")).toEqual([["my ta", 0, 6, false]]);
		expect(words('"', "lenient")).toEqual([["", 0, 1, false]]);
	});
});
