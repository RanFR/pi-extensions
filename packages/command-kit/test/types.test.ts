/**
 * What `run` receives for a field with choices or a parse, pinned where it can regress without
 * a runtime test noticing: a value that widens to string still parses, and still runs.
 *
 * Not pinned: a `parse` that comes out of a generic factory, which the compiler does not see
 * through (types.ts says so). The inferred type of such a value depends on how it is used, so
 * there is nothing stable to pin; `choices` is the way to read one of a few words.
 */

import { describe, expectTypeOf, it } from "vitest";
import { command, sub } from "../src/index.ts";

const MODES = ["observe", "detailed"] as const;
type Mode = (typeof MODES)[number];

function toNumber(raw: string): number {
	return Number(raw);
}

function oneOfFixed(raw: string): Mode {
	return raw as Mode;
}

const pi = { registerCommand() {} };

describe("what run receives", () => {
	it("an option's value is one of its choices, given as a plain array literal", () => {
		command(pi, "exhaust", {
			summary: "s",
			flags: { onExhaust: { description: "", choices: ["pause", "skip", "abort"] } },
			run: ({ flags }) => {
				expectTypeOf(flags.onExhaust).toEqualTypeOf<"pause" | "skip" | "abort" | undefined>();
			},
		});
	});

	it("a switch is a boolean, and an option with a parse has what the parse returns, or undefined", () => {
		command(pi, "mixed", {
			summary: "s",
			flags: { now: "", count: { description: "", parse: toNumber }, mode: { description: "", parse: oneOfFixed } },
			run: ({ flags }) => {
				expectTypeOf(flags.now).toEqualTypeOf<boolean>();
				expectTypeOf(flags.count).toEqualTypeOf<number | undefined>();
				expectTypeOf(flags.mode).toEqualTypeOf<Mode | undefined>();
			},
		});
	});

	it("a parameter is one of its choices, and may be left out when it is optional", () => {
		command(pi, "scoped", {
			summary: "s",
			params: { mode: { description: "", choices: MODES }, level: { description: "", optional: true, choices: ["low", "high"] } },
			run: ({ params }) => {
				expectTypeOf(params.mode).toEqualTypeOf<Mode>();
				expectTypeOf(params.level).toEqualTypeOf<"low" | "high" | undefined>();
			},
		});
	});

	it("a parameter is what its parse returns, inside a subcommand as well", () => {
		command(pi, "timed", {
			summary: "s",
			params: { wait: { description: "", parse: toNumber } },
			run: ({ params }) => {
				expectTypeOf(params.wait).toEqualTypeOf<number>();
			},
		});
		command(pi, "with-sub", {
			summary: "s",
			subs: {
				after: sub({
					params: { seconds: { description: "", parse: toNumber } },
					run: ({ params }) => {
						expectTypeOf(params.seconds).toEqualTypeOf<number>();
					},
				}),
			},
			run: () => {},
		});
	});
});
