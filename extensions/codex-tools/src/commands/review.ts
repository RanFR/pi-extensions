/**
 * `/review` command: prioritized code review of uncommitted changes (default), a
 * base branch, or a specific commit.
 *
 * Sends a review prompt into the current session so the agent inspects the diff with
 * its own tools and reports P0-P3 findings plus an overall verdict.
 *
 * Adapts material from OpenAI Codex (https://github.com/openai/codex), Apache-2.0.
 * See LICENSE and NOTICE in the extension root.
 *
 * @module
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { command, type Completer, sub, UsageError } from "@pi-extensions/command-kit";
import { commitTitle, defaultBranch, isGitRepo, localBranches, mergeBase } from "../git.ts";
import { RESPONSE_LANGUAGE } from "../language.ts";

/** Review guidelines and output format appended to every review prompt. */
const RUBRIC = `## Review guidelines

You are acting as a reviewer for a proposed code change made by another engineer.

General criteria for whether something is a bug and should be flagged:

1. It meaningfully impacts the accuracy, performance, security, or maintainability of the code.
2. The bug is discrete and actionable (not a general issue with the codebase or a combination of multiple issues).
3. Fixing the bug does not demand a level of rigor that is not present in the rest of the codebase.
4. The bug was introduced by these changes (pre-existing bugs should not be flagged).
5. The author of the original change would likely fix the issue if they were made aware of it.
6. The bug does not rely on unstated assumptions about the codebase or author's intent.
7. It is not enough to speculate that a change may disrupt another part of the codebase; identify the parts that are provably affected.
8. The bug is clearly not just an intentional change by the original author.

Comment style:

- Be clear about why the issue is a bug and communicate its severity accurately.
- Keep each finding to one paragraph; quote at most 3 lines of code (inline code or a code block).
- State the scenarios, environments, or inputs necessary for the bug to arise.
- Matter-of-fact tone, no flattery, no "Great job ..." filler.
- Ignore trivial style unless it obscures meaning or violates documented standards (AGENTS.md and similar files take precedence).

Output all findings the author would fix if they knew about them; prefer no findings over speculative ones. Deduplicate by changed location and defect.

## Output format

Report each finding as a Markdown section:

### [Pn] <short imperative title, max ~80 chars>

- **File**: <path>:<line range, as short as possible>
- **Confidence**: <0.0-1.0>
- one paragraph explaining why this is a problem, citing files/lines/functions

Priority tags: **[P0]** drop everything to fix (blocking) · **[P1]** urgent, next cycle · **[P2]** normal · **[P3]** low, nice to have.

End with a section "## Verdict" containing:
- **Overall**: "patch is correct" or "patch is incorrect" (correct implies existing code and tests will not break and no blocking bugs exist; ignore style/formatting/doc nits)
- **Explanation**: 1-3 sentences justifying the verdict.

Do not generate a fix for the findings.

## Language

Write the review in ${RESPONSE_LANGUAGE}, whether the code, its comments and commit messages are in that language or not: every finding's title and explanation, and the verdict's explanation. Keep the output format exactly as specified above — the \`### [Pn]\` headings, the labels \`File\` and \`Confidence\`, the section name \`Verdict\`, and the Overall values \`patch is correct\` / \`patch is incorrect\` stay in English — and never translate code identifiers, file paths, commands or quoted code.`;

/**
 * What to review: uncommitted changes, changes against a base branch, or the
 * changes introduced by a specific commit.
 */
type ReviewTarget = { kind: "uncommitted" } | { kind: "base"; branch: string } | { kind: "commit"; sha: string };

/** True when `value` looks like a git SHA (7-40 hex characters). */
function looksLikeSha(value: string): boolean {
	return /^[0-9a-f]{7,40}$/.test(value);
}

/** Asks what to review. Undefined when the picker is dismissed. */
async function pickTarget(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<ReviewTarget | undefined> {
	if (!ctx.hasUI) return { kind: "uncommitted" };

	const base = await defaultBranch(pi.exec, ctx.cwd);
	const options = ["Uncommitted changes", ...(base ? [`Base branch (${base})`] : ["Base branch"]), "Specific commit..."];
	const choice = await ctx.ui.select("Review what?", options);
	if (!choice) return undefined;
	if (choice.startsWith("Uncommitted")) return { kind: "uncommitted" };
	if (choice.startsWith("Base branch")) {
		if (base) return { kind: "base", branch: base };
		const branches = await localBranches(pi.exec, ctx.cwd);
		if (branches.length === 0) throw new Error("no local branches found");
		const branch = await ctx.ui.select("Base branch:", branches);
		if (!branch) return undefined;
		return { kind: "base", branch };
	}
	const sha = await ctx.ui.input("Commit SHA:");
	if (!sha || sha.trim().length === 0) return undefined;
	return { kind: "commit", sha: sha.trim() };
}

/** The branch `/review base` means: the one given, else the detected default (origin/HEAD, then main, then master). */
async function baseBranch(pi: ExtensionAPI, ctx: ExtensionCommandContext, named: string | undefined): Promise<ReviewTarget> {
	if (named !== undefined) return { kind: "base", branch: named };
	const branch = await defaultBranch(pi.exec, ctx.cwd);
	if (!branch) throw new UsageError("could not detect a default branch (origin/HEAD, main, master); name one: /review base <branch>.");
	return { kind: "base", branch };
}

/**
 * Reviews what `choose` settles on; the picker, when the arguments named nothing.
 * The repository is checked first, so that nothing else reaches git outside one.
 */
async function review(pi: ExtensionAPI, ctx: ExtensionCommandContext, choose: () => Promise<ReviewTarget | undefined>): Promise<void> {
	if (!(await isGitRepo(pi.exec, ctx.cwd))) {
		if (ctx.hasUI) ctx.ui.notify("/review — not inside a git repository", "error");
		return;
	}
	let prompt: string;
	try {
		const target = await choose();
		if (!target) return;
		prompt = await buildPrompt(pi, ctx.cwd, target);
	} catch (error) {
		// A refusal of the arguments is shown with the usage, by the command kit.
		if (error instanceof UsageError) throw error;
		if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		return;
	}
	// Behind a turn that is running; at once when the agent is idle.
	pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
}

/** How long the branch names of a completion stay good: pi asks again for every letter typed. */
const BRANCHES_GOOD_FOR_MS = 10_000;

/**
 * Suggests the local branches. pi's completion has no session context, so this looks at the
 * working directory of the process; where that is no repository, there is nothing to suggest.
 * The names are read from git once in a while, not for every letter.
 */
function branchNames(pi: ExtensionAPI): Completer {
	let known: { at: number; names: string[] } | undefined;
	return async ({ prefix }) => {
		if (!known || Date.now() - known.at > BRANCHES_GOOD_FOR_MS) {
			try {
				known = { at: Date.now(), names: await localBranches(pi.exec, process.cwd()) };
			} catch {
				return [];
			}
		}
		return known.names.filter((name) => name.startsWith(prefix)).map((name) => ({ value: name, label: name }));
	};
}

/**
 * Composes the review prompt: a task description for the target (enriched
 * with merge-base SHA or commit title when available) plus the shared
 * {@link RUBRIC}.
 */
async function buildPrompt(pi: ExtensionAPI, cwd: string, target: ReviewTarget): Promise<string> {
	let request: string;
	let hint: string;
	switch (target.kind) {
		case "uncommitted":
			request =
				"Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings. Start with `git status` and the working-tree diff (tracked and untracked), then inspect the surrounding code as needed.";
			hint = "uncommitted changes";
			break;
		case "base": {
			// Without a merge base there is nothing to review against: the name is
			// misspelt, or the branch shares no history with HEAD. Sending the agent
			// off to look for the merge itself only hid the mistake behind a vague task.
			const sha = await mergeBase(pi.exec, cwd, target.branch);
			if (!sha) {
				throw new Error(`could not find a merge base with '${target.branch}': no such branch, or it shares no history with HEAD`);
			}
			request = `Review the code changes against the base branch '${target.branch}'. The merge base commit for this comparison is ${sha}. Run \`git diff ${sha}\` to inspect the changes relative to ${target.branch}. Provide prioritized, actionable findings.`;
			hint = `changes vs ${target.branch}`;
			break;
		}
		case "commit": {
			const title = await commitTitle(pi.exec, cwd, target.sha);
			request = title
				? `Review the code changes introduced by commit ${target.sha} ("${title}"). Use \`git show ${target.sha}\` to see the change. Provide prioritized, actionable findings.`
				: `Review the code changes introduced by commit ${target.sha}. Use \`git show ${target.sha}\` to see the change. Provide prioritized, actionable findings.`;
			hint = `commit ${target.sha.slice(0, 12)}${title ? ` (${title})` : ""}`;
			break;
		}
	}
	return `Please review ${hint}.\n\n${request}\n\n${RUBRIC}`;
}

/**
 * Registers the `/review` command.
 *
 * What to review is read from the arguments: a branch or a commit by itself, `base`
 * with or without a branch, `commit` with a SHA. Without arguments the picker asks.
 */
export function registerReviewCommand(pi: ExtensionAPI): void {
	// One completer for both places a branch is typed: they share what was read from git.
	const branches = branchNames(pi);
	command(pi, "review", {
		summary: "Review changes and report findings by priority",
		params: {
			target: {
				description: "A branch to review the changes against, or the SHA of a commit to review",
				placeholder: "branch|sha",
				optional: true,
				complete: branches,
			},
		},
		subs: {
			base: sub({
				summary: "The changes against a branch: the default one when none is named",
				params: { branch: { description: "The branch", optional: true, complete: branches } },
				run: ({ params }, ctx) => review(pi, ctx, () => baseBranch(pi, ctx, params.branch)),
			}),
			commit: sub({
				summary: "The changes of one commit",
				params: { sha: { description: "The commit" } },
				run: ({ params }, ctx) => review(pi, ctx, async () => ({ kind: "commit", sha: params.sha })),
			}),
		},
		run: ({ params }, ctx) => {
			const named = params.target;
			// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
			return review(pi, ctx, async () => {
				if (named === undefined) return pickTarget(pi, ctx);
				return looksLikeSha(named) ? { kind: "commit", sha: named } : { kind: "base", branch: named };
			});
		},
	});
}
