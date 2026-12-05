/**
 * codex-tools: the `/init`, `/diff`, `/review` and `/recap` slash commands.
 *
 * Commands:
 * - `/init` — analyze the repo and write an AGENTS.md contributor guide
 * - `/diff` — show the working-tree git diff (tracked + untracked) in a pager
 * - `/review` — review uncommitted changes, a base branch, or a commit (P0-P3 findings)
 * - `/recap` — catch-up summary of the current conversation, without compacting
 *
 * This extension adapts material from OpenAI Codex (https://github.com/openai/codex),
 * Apache-2.0. See LICENSE and NOTICE in the extension root.
 *
 * @module
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDiffCommand } from "./commands/diff.ts";
import { registerInitCommand } from "./commands/init.ts";
import { registerRecapCommand } from "./commands/recap.ts";
import { registerReviewCommand } from "./commands/review.ts";

/**
 * Extension entry point: registers the four commands.
 *
 * @param pi - Extension API used to register the commands.
 */
export default function (pi: ExtensionAPI) {
	registerInitCommand(pi);
	registerDiffCommand(pi);
	registerReviewCommand(pi);
	registerRecapCommand(pi);
}
