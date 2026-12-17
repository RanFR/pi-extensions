/**
 * command-kit: one definition per slash command, and everything the user sees made from it.
 *
 * Every command of every extension in this repository answers the same way, because none of
 * them parses its arguments, writes its usage or completes its options itself:
 *
 * - `/<command>` does what it does by default; it is never help, and an error only when a
 *   required argument is missing.
 * - `help`, `--help` and `-h` show the help.
 * - A word names a subcommand; a `--flag` is a switch or takes a value; the free text comes
 *   last, as typed.
 * - What the command does not accept is an error that says what is wrong above the usage.
 *
 * @module
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { complete } from "./complete.ts";
import { description, help, usageError } from "./help.ts";
import { compile } from "./model.ts";
import { parse } from "./parse.ts";
import { path } from "./synopsis.ts";
import { type ActionSpec, type CommandSpec, type Flags, type NeedsUI, type Params, type RestSpec, type Subcommand, UsageError } from "./types.ts";

export { type Completer, UsageError } from "./types.ts";
export { files } from "./files.ts";
export { wholeNumber } from "./values.ts";

const withoutArguments = new Set<string>();
/**
 * The commands defined with nothing to type after them, `/plan` and `/todos` among them. The
 * repository's command contract reads the set instead of keeping a list of its own.
 */
export const argumentless: ReadonlySet<string> = withoutArguments;

/**
 * A subcommand of a command, made on its own so that its `run` is typed by its own
 * definition: `subs: { stop: sub({ flags: { now: "…" }, run: ({ flags }) => … }) }`.
 */
export function sub<const F extends Flags = Flags, const P extends Params = Params, const R extends RestSpec | undefined = undefined>(
	definition: ActionSpec<F, P, R>,
): Subcommand {
	return { definition };
}

/**
 * Registers `/<name>`: the parser, the help, the error messages, the completion and the line
 * in the `/` menu all come from `spec`.
 *
 * What `run` throws is for pi to report, a {@link UsageError} aside: that is shown above the
 * usage lines, like input the parser refuses.
 */
export function command<const F extends Flags = Flags, const P extends Params = Params, const R extends RestSpec | undefined = undefined>(
	pi: Pick<ExtensionAPI, "registerCommand">,
	name: string,
	spec: CommandSpec<F, P, R>,
): void {
	const model = compile(name, spec);
	if (model.default.params.length === 0 && model.default.flags.length === 0 && model.default.rest === undefined && model.subs.length === 0) {
		withoutArguments.add(name);
	}
	pi.registerCommand(name, {
		description: description(model),
		getArgumentCompletions: (typed) => complete(model, typed),
		handler: async (args, ctx) => {
			try {
				const outcome = parse(model, args);
				if (outcome.kind === "help") {
					report(ctx, help(model), "info");
					return;
				}
				const action = outcome.action;
				if (action.needsUI && !available(action.needsUI, ctx)) {
					report(ctx, `${path(model, action)} requires interactive mode`, "error");
					return;
				}
				await action.run(outcome.args, ctx);
			} catch (error) {
				if (!(error instanceof UsageError)) throw error;
				report(ctx, usageError(model, error.message), "error");
			}
		},
	});
}

/**
 * Shows a text where the user reads it, from a command or from anywhere else in an extension.
 * pi's notification is a no-op without a UI (print and JSON mode), so the text goes to stderr
 * there: what a command refuses must be seen.
 */
export function report(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else console.error(message);
}

/** Whether the action can show what it needs to where it is. */
function available(where: NeedsUI, ctx: ExtensionCommandContext): boolean {
	return where === "tui" ? ctx.mode === "tui" : ctx.hasUI;
}
