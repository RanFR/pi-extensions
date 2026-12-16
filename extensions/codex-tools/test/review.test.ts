/**
 * /review: how the command turns its arguments (and the picker) into a review
 * prompt, driven through the registered command with a fake pi and a scripted
 * git. The prompt itself is checked only where it reveals the resolved target.
 */

import { describe, expect, it } from "vitest";
import { createHost, lastNotice, notARespository, repository, sentPrompt, type HostOptions } from "./fake-host.ts";
import { registerReviewCommand } from "../src/commands/review.ts";
import { RESPONSE_LANGUAGE } from "../src/language.ts";

const MERGE_BASE = "cafe1234567890abcdef1234567890abcdef1234";

async function setup(options: HostOptions = {}) {
	const { pi, host } = createHost(options);
	registerReviewCommand(pi);
	return host;
}

describe("/review <target>: named targets", () => {
	it("/review base reviews against the default branch reported by origin/HEAD", async () => {
		const host = await setup({ git: repository({ defaultBranch: "origin/main", mergeBase: MERGE_BASE }) });
		await host.command.handler("base", host.ctx);
		const prompt = sentPrompt(host);
		expect(prompt.startsWith("Please review changes vs origin/main.")).toBe(true);
		expect(prompt).toContain("against the base branch 'origin/main'");
		expect(prompt).toContain(`The merge base commit for this comparison is ${MERGE_BASE}`);
	});

	it("/review base falls back to the local main when origin/HEAD is unset", async () => {
		const host = await setup({ git: repository({ defaultBranch: "main" }) });
		await host.command.handler("base", host.ctx);
		expect(sentPrompt(host).startsWith("Please review changes vs main.")).toBe(true);
		expect(host.gitCalls).toContainEqual(["rev-parse", "--verify", "--quiet", "main"]);
	});

	it('/review base with no detectable default branch reports why instead of reviewing a branch named "base"', async () => {
		// Regression: "base" without an argument used to fall through to the bare-branch
		// form, so the agent was asked to diff against a branch literally called "base".
		const host = await setup({ git: repository({}) });
		await host.command.handler("base", host.ctx);
		expect(host.sent).toHaveLength(0);
		expect(lastNotice(host).type).toBe("error");
		expect(lastNotice(host).message).toContain("could not detect a default branch");
		expect(lastNotice(host).message).toContain("/review base <branch>");
		expect(lastNotice(host).message).toContain("\nUsage:\n  /review [<branch|sha>]");
	});

	it("/review base <branch> that shares no history with HEAD is an error, not a review of nothing", async () => {
		// Regression: without a merge base the agent was handed a prompt asking it to go
		// looking for the merge itself — for a branch name that was simply wrong.
		const base = repository({ defaultBranch: "main" });
		const host = await setup({
			git: (args) => (args[0] === "merge-base" ? { code: 128, stderr: "fatal: Not a valid object name main" } : base(args)),
		});
		await host.command.handler("base main", host.ctx);
		expect(host.sent).toHaveLength(0);
		expect(lastNotice(host).type).toBe("error");
		expect(lastNotice(host).message).toContain("'main'");
	});

	it("/review base <branch> reviews against the named branch without looking for a default", async () => {
		const host = await setup({ git: repository({ defaultBranch: "main", branches: ["main", "develop"] }) });
		await host.command.handler("base develop", host.ctx);
		expect(sentPrompt(host).startsWith("Please review changes vs develop.")).toBe(true);
		expect(host.gitCalls.some((args) => args[0] === "symbolic-ref")).toBe(false);
	});

	it("/review commit without a SHA is rejected", async () => {
		// Regression: it used to be read as a base branch named "commit".
		const host = await setup({ git: repository({ defaultBranch: "main" }) });
		await host.command.handler("commit", host.ctx);
		expect(host.sent).toHaveLength(0);
		expect(lastNotice(host).type).toBe("error");
		expect(lastNotice(host).message).toBe("Missing <sha>.\nUsage:\n  /review [<branch|sha>]\n  /review base [<branch>]\n  /review commit <sha>");
	});

	it("/review commit <sha> names the commit and its subject", async () => {
		const host = await setup({ git: repository({ subjectOf: (sha) => `Fix ${sha}` }) });
		await host.command.handler("commit abc1234", host.ctx);
		const prompt = sentPrompt(host);
		expect(prompt.startsWith("Please review commit abc1234 (Fix abc1234).")).toBe(true);
		expect(prompt).toContain("`git show abc1234`");
	});

	it("/review <sha> is a commit, also when its subject cannot be read", async () => {
		const host = await setup({ git: repository({ subjectOf: () => "" }) });
		await host.command.handler("deadbeef", host.ctx);
		expect(sentPrompt(host).startsWith("Please review commit deadbeef.")).toBe(true);
		expect(sentPrompt(host)).not.toContain("undefined");
	});

	it("/review <branch> is a base branch", async () => {
		const host = await setup({ git: repository() });
		await host.command.handler("feature/login", host.ctx);
		expect(sentPrompt(host).startsWith("Please review changes vs feature/login.")).toBe(true);
	});

	it("rejects extra words", async () => {
		const host = await setup({ git: repository({ defaultBranch: "main" }) });
		await host.command.handler("base a b", host.ctx);
		expect(host.sent).toHaveLength(0);
		expect(lastNotice(host).message).toContain('Unexpected argument "b".');
	});

	it("outside a repository: reports and sends nothing", async () => {
		const host = await setup({ git: notARespository });
		await host.command.handler("base", host.ctx);
		expect(host.sent).toHaveLength(0);
		expect(lastNotice(host)).toEqual({ message: "/review — not inside a git repository", type: "error" });
		// Nothing beyond the repository check reached git.
		expect(host.gitCalls).toHaveLength(1);
	});

	it("queues the review behind a running turn, or sends it at once when idle", async () => {
		const busy = await setup({ git: repository({ defaultBranch: "main" }), idle: false });
		await busy.command.handler("base", busy.ctx);
		expect(busy.sent[0]?.options).toEqual({ deliverAs: "followUp" });

		const idle = await setup({ git: repository({ defaultBranch: "main" }) });
		await idle.command.handler("base", idle.ctx);
		expect(idle.sent[0]?.options).toBeUndefined();
	});
});

describe("/review: the picker", () => {
	const picker = (host: Awaited<ReturnType<typeof setup>>) => host.selects.map((dialog) => dialog.options);

	it("without arguments outside the TUI: uncommitted changes, no dialogs", async () => {
		const host = await setup({ mode: "print", git: repository({ defaultBranch: "main" }) });
		await host.command.handler("", host.ctx);
		expect(host.selects).toHaveLength(0);
		expect(sentPrompt(host).startsWith("Please review uncommitted changes.")).toBe(true);
		expect(sentPrompt(host)).toContain("staged, unstaged, and untracked files");
	});

	it("offers uncommitted changes, the detected base branch and a specific commit", async () => {
		const host = await setup({ git: repository({ defaultBranch: "main" }), selects: ["Base branch (main)"] });
		await host.command.handler("   ", host.ctx);
		expect(picker(host)).toEqual([["Uncommitted changes", "Base branch (main)", "Specific commit..."]]);
		expect(sentPrompt(host).startsWith("Please review changes vs main.")).toBe(true);
	});

	it("'Base branch' lists the local branches when no default can be detected", async () => {
		const host = await setup({ git: repository({ branches: ["develop", "feature"] }), selects: ["Base branch", "develop"] });
		await host.command.handler("", host.ctx);
		expect(picker(host)).toEqual([
			["Uncommitted changes", "Base branch", "Specific commit..."],
			["develop", "feature"],
		]);
		expect(sentPrompt(host).startsWith("Please review changes vs develop.")).toBe(true);
	});

	it("'Specific commit...' asks for the SHA", async () => {
		const host = await setup({ git: repository(), selects: ["Specific commit..."], inputs: ["abc1234"] });
		await host.command.handler("", host.ctx);
		expect(host.inputs).toEqual(["Commit SHA:"]);
		expect(sentPrompt(host).startsWith("Please review commit abc1234 (Subject of abc1234).")).toBe(true);
	});

	it("a dismissed picker, or an empty SHA, sends nothing", async () => {
		const dismissed = await setup({ git: repository(), selects: [undefined] });
		await dismissed.command.handler("", dismissed.ctx);
		expect(dismissed.sent).toHaveLength(0);

		const blank = await setup({ git: repository(), selects: ["Specific commit..."], inputs: ["   "] });
		await blank.command.handler("", blank.ctx);
		expect(blank.sent).toHaveLength(0);
	});
});

describe("/review: the prompt", () => {
	it("asks for the review in the response language, and keeps the markers of the format as documented", async () => {
		const host = await setup({ mode: "print", git: repository() });
		await host.command.handler("", host.ctx);
		const prompt = sentPrompt(host);
		expect(prompt).toContain(`Write the review in ${RESPONSE_LANGUAGE}`);
		// Prose is translated; what a reader greps for is not.
		for (const marker of ["### [Pn]", "**File**", "**Confidence**", "## Verdict", "patch is correct", "patch is incorrect"]) {
			expect(prompt).toContain(marker);
		}
	});
});

describe("/review: argument completions", () => {
	it("offer the subcommands and help by their first letters, each a whole word", async () => {
		const host = await setup({ git: repository() });
		// `value` is what pi inserts in place of everything typed so far.
		const complete = async (typed: string) => (await host.command.getArgumentCompletions?.(typed))?.map((item) => item.value) ?? null;
		expect(await complete("")).toEqual(["base ", "commit ", "help "]);
		expect(await complete("b")).toEqual(["base "]);
		expect(await complete("comm")).toEqual(["commit "]);
		expect(await complete("zzz")).toBeNull();
	});

	it("offer the local branches for a parameter that is a branch, reading them from git once in a while", async () => {
		const host = await setup({ git: repository({ branches: ["develop", "feature/login"] }) });
		const complete = async (typed: string) => (await host.command.getArgumentCompletions?.(typed))?.map((item) => item.value) ?? null;
		expect(await complete("f")).toEqual(["feature/login "]);
		expect(await complete("fe")).toEqual(["feature/login "]);
		expect(await complete("base d")).toEqual(["base develop "]);
		// pi asks for every letter typed; four suggestions cost one `git branch`.
		expect(host.gitCalls.filter((args) => args[0] === "branch")).toHaveLength(1);
	});
});
