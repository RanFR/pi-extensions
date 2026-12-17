// @ts-check
/**
 * What the bundle registers in pi, per extension folder: its tools and its slash commands.
 *
 * One list for the three places that need it. `verify-bundle.mjs` compares a staged bundle with
 * it; `pack.mjs` writes the commands into INSTALL.md; `test/command-contract.test.ts` checks that
 * the extensions loaded from source register exactly this. An extension, a tool or a command that
 * is not listed here fails `npm run pack` and `npm test` until it is.
 */

/** @type {Record<string, { tools: string[], commands: string[] }>} */
export const EXPECTED = {
	"ask-user-question": { tools: ["ask_user_question"], commands: [] },
	"codex-tools": { tools: [], commands: ["diff", "init", "recap", "review"] },
	commit: { tools: [], commands: ["commit"] },
	"compaction-progress": { tools: [], commands: ["compact-progress"] },
	"batch-runner": { tools: [], commands: ["batch"] },
	handoff: { tools: [], commands: ["handoff"] },
	"plan-mode": { tools: [], commands: ["plan", "steps"] },
	"prompt-loop": { tools: [], commands: ["loop"] },
	"session-clear": { tools: [], commands: ["clear"] },
	"session-name": { tools: [], commands: ["session-name"] },
	"schedule-prompt": { tools: ["schedule_prompt"], commands: ["schedule-prompt"] },
	"shell-timeout": { tools: [], commands: [] },
	todo: { tools: ["todo"], commands: ["todos"] },
};

/** Every slash command of the bundle, in the order the extensions are listed above. */
export function allCommands(expected = EXPECTED) {
	return Object.values(expected).flatMap((extension) => extension.commands);
}
