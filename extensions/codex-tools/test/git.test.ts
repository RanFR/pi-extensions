/**
 * The git helpers behind /diff and /review, with a `pi.exec` that answers from a
 * script: the exact git invocations (hooks off, no external drivers, bounded
 * output) and how their output becomes a working-tree diff or a review target.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DIFF_FLAGS } from "@pi-extensions/common";
import { gitArguments } from "./fake-host.ts";
import { commitTitle, defaultBranch, getWorkingTreeDiff, isGitRepo, localBranches, mergeBase, type ExecFn } from "../src/git.ts";

type Answer = { stdout?: string; stderr?: string; code?: number; killed?: boolean; truncated?: boolean };
const OK: Answer = {};

/** A fake pi.exec: answers by the git arguments after the `-c <config>` pairs and records every call. */
function fakeExec(answer: (git: string[]) => Answer) {
	const calls: Array<{ config: string[]; git: string[]; options: { timeout?: number; maxBuffer?: number } | undefined }> = [];
	// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
	const exec: ExecFn = async (_command, args, options) => {
		const git = gitArguments(args);
		calls.push({ config: args.slice(0, args.length - git.length), git, options });
		return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...answer(git) };
	};
	const ran = () => calls.map((call) => call.git.join(" "));
	return { exec, calls, ran };
}

const CWD = "/repo";
/** The diff flags getWorkingTreeDiff passes: the ones of every diff in the repository, and the two that keep submodules short. */
const FLAGS = [...DIFF_FLAGS, "--submodule=short", "--ignore-submodules=dirty"];
const IS_A_REPO: Answer = { stdout: "true\n" };

describe("repository questions", () => {
	it("every call disables hooks and switches off path quoting, and has a time limit", async () => {
		const git = fakeExec(() => IS_A_REPO);
		expect(await isGitRepo(git.exec, CWD)).toBe(true);
		expect(git.ran()).toEqual(["rev-parse --is-inside-work-tree"]);
		// Git quotes a path outside ASCII as an octal escape ("\346\226\260.txt"); handed
		// back to git as a path, that names nothing. So paths are listed as they are.
		expect(git.calls[0]!.config).toEqual(["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false"]);
		expect(git.calls[0]!.options).toMatchObject({ cwd: CWD, timeout: 30_000 });
	});

	it("isGitRepo is false for anything but an unqualified `true`", async () => {
		expect(await isGitRepo(fakeExec(() => ({ stdout: "false\n" })).exec, CWD)).toBe(false);
		expect(await isGitRepo(fakeExec(() => ({ code: 128 })).exec, CWD)).toBe(false);
		expect(await isGitRepo(fakeExec(() => ({ code: 1, stdout: "true\n" })).exec, CWD)).toBe(false);
	});

	it("defaultBranch: origin's HEAD, else local main, else master, else nothing", async () => {
		const origin = fakeExec(() => ({ stdout: "origin/trunk\n" }));
		expect(await defaultBranch(origin.exec, CWD)).toBe("origin/trunk");
		expect(origin.ran()).toEqual(["symbolic-ref --short refs/remotes/origin/HEAD"]);

		const main = fakeExec((git) => (git.at(-1) === "main" ? OK : { code: 1 }));
		expect(await defaultBranch(main.exec, CWD)).toBe("main");
		expect(main.ran()).toEqual(["symbolic-ref --short refs/remotes/origin/HEAD", "rev-parse --verify --quiet main"]);

		const master = fakeExec((git) => (git.at(-1) === "master" ? OK : { code: 1 }));
		expect(await defaultBranch(master.exec, CWD)).toBe("master");
		expect(master.ran()).toEqual([
			"symbolic-ref --short refs/remotes/origin/HEAD",
			"rev-parse --verify --quiet main",
			"rev-parse --verify --quiet master",
		]);

		expect(await defaultBranch(fakeExec(() => ({ code: 1 })).exec, CWD)).toBeUndefined();
	});

	it("localBranches lists short names without the HEAD pseudo-branch; nothing when git fails", async () => {
		const git = fakeExec(() => ({ stdout: "main\n  develop\n\nHEAD\n" }));
		expect(await localBranches(git.exec, CWD)).toEqual(["main", "develop"]);
		expect(git.ran()).toEqual(["branch --format=%(refname:short)"]);
		expect(await localBranches(fakeExec(() => ({ code: 128 })).exec, CWD)).toEqual([]);
	});

	it("mergeBase and commitTitle: the answer, or undefined when git has none", async () => {
		expect(await mergeBase(fakeExec(() => ({ stdout: "cafe123\n" })).exec, CWD, "main")).toBe("cafe123");
		expect(await mergeBase(fakeExec(() => ({ code: 1 })).exec, CWD, "main")).toBeUndefined();
		expect(await commitTitle(fakeExec(() => ({ stdout: "Fix the parser\n" })).exec, CWD, "abc1234")).toBe("Fix the parser");
		expect(await commitTitle(fakeExec(() => ({ stdout: "\n" })).exec, CWD, "abc1234")).toBeUndefined();
		expect(await commitTitle(fakeExec(() => ({ code: 128 })).exec, CWD, "nope")).toBeUndefined();
	});
});

describe("getWorkingTreeDiff", () => {
	it("is a repository check, the tracked diff against HEAD, and every untracked file as an addition", async () => {
		const git = fakeExec((args) => {
			if (args.includes("--is-inside-work-tree")) return IS_A_REPO;
			if (args[0] === "diff" && args[1] === "HEAD") return { stdout: "diff --git a/a.ts b/a.ts\n+changed\n" };
			if (args[0] === "ls-files") return { stdout: "new.txt\nnotes/todo.md\n\n" };
			if (args.includes("--no-index")) return { code: 1, stdout: `diff --git a/${args.at(-1)} b/${args.at(-1)}\n+new\n` };
			return { code: 128, stderr: `unexpected: ${args.join(" ")}` };
		});

		expect(await getWorkingTreeDiff(git.exec, CWD)).toEqual({
			ok: true,
			diff: "diff --git a/a.ts b/a.ts\n+changed\ndiff --git a/new.txt b/new.txt\n+new\ndiff --git a/notes/todo.md b/notes/todo.md\n+new\n",
			warnings: [],
		});

		// Hooks never run, and no repository-configured diff driver either.
		for (const call of git.calls) expect(call.options).toMatchObject({ cwd: CWD, timeout: 30_000 });
		for (const call of git.calls.filter((the) => the.git[0] === "diff")) expect(call.git).toEqual(expect.arrayContaining(FLAGS));
		// Diffs may be huge: they get a buffer of their own; the file listing does not.
		expect(git.calls[1]!.options).toMatchObject({ maxBuffer: 8 * 1024 * 1024 });
		expect(git.calls[1]!.git).toEqual(["diff", "HEAD", ...FLAGS]);
		expect(git.calls[2]!.git).toEqual(["ls-files", "--others", "--exclude-standard"]);
		expect(git.calls[2]!.options?.maxBuffer).toBeUndefined();
		// One diff per untracked file, against /dev/null, so it reads as a new file. Exit code 1 means "differences".
		expect(git.calls[3]!.git).toEqual(["diff", ...FLAGS, "--no-index", "--", "/dev/null", "new.txt"]);
		expect(git.calls[4]!.git).toEqual(["diff", ...FLAGS, "--no-index", "--", "/dev/null", "notes/todo.md"]);
	});

	it("stops at the repository check outside a repository", async () => {
		const git = fakeExec(() => ({ code: 128, stderr: "fatal: not a git repository" }));
		expect(await getWorkingTreeDiff(git.exec, CWD)).toEqual({ ok: false, error: "not inside a git repository" });
		expect(git.ran()).toEqual(["rev-parse --is-inside-work-tree"]);
	});

	it("falls back to the index plus the working tree when HEAD cannot be diffed (a repository without commits)", async () => {
		const git = fakeExec((args) => {
			if (args.includes("--is-inside-work-tree")) return IS_A_REPO;
			if (args[0] === "diff" && args[1] === "HEAD") return { code: 128, stderr: "fatal: bad revision 'HEAD'" };
			if (args[0] === "diff" && args[1] === "--cached") return { stdout: "staged\n" };
			if (args[0] === "diff") return { stdout: "unstaged\n" };
			if (args[0] === "ls-files") return { stdout: "" };
			return { code: 128 };
		});

		expect(await getWorkingTreeDiff(git.exec, CWD)).toEqual({ ok: true, diff: "staged\nunstaged\n", warnings: [] });
		expect(git.ran().slice(2, 4)).toEqual([`diff --cached ${FLAGS.join(" ")}`, `diff ${FLAGS.join(" ")}`]);
	});

	it("reports which git step failed, by name", async () => {
		// A HEAD that cannot be diffed is not an error: it means a repository without
		// commits, and the index and working tree are diffed instead.
		const failing = (brokenStep: string) =>
			fakeExec((args) => {
				if (args.includes("--is-inside-work-tree")) return IS_A_REPO;
				const step = args[0] === "diff" ? `diff ${args[1]}`.trim() : args[0];
				if (step === brokenStep) return { code: 128, stderr: `fatal: ${brokenStep} is broken` };
				if (step === "diff HEAD") return { code: 128, stderr: "fatal: bad revision 'HEAD'" };
				return OK;
			});

		expect(await getWorkingTreeDiff(failing("ls-files").exec, CWD)).toEqual({
			ok: false,
			error: "git ls-files failed: fatal: ls-files is broken",
		});
		expect(await getWorkingTreeDiff(failing("diff --cached").exec, CWD)).toEqual({
			ok: false,
			error: "git diff --cached failed: fatal: diff --cached is broken",
		});
		expect(await getWorkingTreeDiff(failing("diff --no-color").exec, CWD)).toEqual({
			ok: false,
			error: "git diff failed: fatal: diff --no-color is broken",
		});
	});

	it("keeps the rest when one untracked file cannot be diffed, and names that file and git's reason", async () => {
		// Regression: the failure was dropped without a word, so a file vanished from the
		// diff and nobody could tell.
		const git = fakeExec((args) => {
			if (args.includes("--is-inside-work-tree")) return IS_A_REPO;
			if (args[0] === "diff" && args[1] === "HEAD") return OK;
			if (args[0] === "ls-files") return { stdout: "fine.txt\nbroken.bin\n" };
			if (args.at(-1) === "fine.txt") return { code: 1, stdout: "+fine\n" };
			return { code: 2, stderr: "error: cannot read broken.bin\nmore detail" };
		});
		expect(await getWorkingTreeDiff(git.exec, CWD)).toEqual({
			ok: true,
			diff: "+fine\n",
			warnings: ["could not show the untracked file broken.bin: error: cannot read broken.bin"],
		});
	});
});

describe("against the real git", () => {
	/** pi.exec as far as git.ts uses it: a bounded, synchronous child process. */
	// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
	const realExec: ExecFn = async (command, args, options) => {
		const result = spawnSync(command, args, { cwd: options?.cwd, timeout: options?.timeout, maxBuffer: options?.maxBuffer, encoding: "utf8" });
		return {
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			code: result.status ?? -1,
			killed: result.signal !== null,
			truncated: false,
		};
	};
	const hasGit = spawnSync("git", ["--version"]).status === 0;

	it.skipIf(!hasGit)("shows untracked files whose names are not ASCII", async () => {
		// Regression: `git ls-files` quotes such names by default, the quoted text was
		// handed to `git diff --no-index` as a path, git answered with its usage text,
		// and the file was missing from /diff without a word.
		const dir = mkdtempSync(join(tmpdir(), "pi-diff-git-"));
		try {
			const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
			expect(git(["init", "--quiet"]).status).toBe(0);
			expect(git(["config", "user.email", "test@example.com"]).status).toBe(0);
			expect(git(["config", "user.name", "test"]).status).toBe(0);
			writeFileSync(join(dir, "base.txt"), "base\n");
			expect(git(["add", "."]).status).toBe(0);
			expect(git(["commit", "--quiet", "-m", "base"]).status).toBe(0);
			writeFileSync(join(dir, "新建 文档.txt"), "非 ASCII 文件名，带空格\n");
			writeFileSync(join(dir, "ascii.txt"), "plain name\n");

			const result = await getWorkingTreeDiff(realExec, dir);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.warnings).toEqual([]);
			expect(result.diff).toContain("+++ b/ascii.txt");
			expect(result.diff).toContain("+++ b/新建 文档.txt");
			expect(result.diff).toContain("+非 ASCII 文件名，带空格");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
