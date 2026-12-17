/**
 * The git helpers of /commit, with a `pi.exec` that answers from a script: the
 * exact git invocations, how their output is parsed, and the one safety rule
 * the whole command rests on — which files are never staged or committed.
 */

import type { ExecOptions } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { commit, type ExecFn, isSecretPath, pendingPaths, readStagedDiff, recentSubjects, repoRoot, stageAll, stagedFiles } from "../src/git.ts";

type Answer = { stdout?: string; stderr?: string; code?: number; killed?: boolean; truncated?: boolean };

/** A fake pi.exec that answers by git subcommand and records every call. */
function fakeGit(answers: Record<string, Answer | ((args: string[]) => Answer)>) {
	const calls: Array<{ args: string[]; options: ExecOptions | undefined }> = [];
	// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
	const exec: ExecFn = vi.fn(async (_command, args, options) => {
		calls.push({ args, options });
		// Most helpers run git with `-c core.quotePath=false` in front; repoRoot does not.
		const answer = answers[args[0] === "-c" ? args[2]! : args[0]!];
		return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...(typeof answer === "function" ? answer(args) : answer) };
	});
	/** The git arguments of every call, without the leading configuration pair. */
	const ran = () => calls.map((call) => call.args.slice(argsStart(call.args)));
	return { exec, calls, ran };
}

function argsStart(args: string[]): number {
	return args[0] === "-c" ? 2 : 0;
}

const ROOT = "/repo";

describe("isSecretPath", () => {
	it("keeps credential stores out of a commit, wherever they sit", () => {
		const secrets = [
			// dotenv files
			".env",
			"config/prod.env",
			".env.production",
			// keys and credential files
			"id_rsa",
			"deploy/id_ed25519",
			".netrc",
			".htpasswd",
			"config/credentials.json",
			"certs/server.pem",
			"certs/client.key",
			"bundle.p12",
			"keystore.jks",
			// Regression: /commit used to stage and commit all of these.
			".git-credentials",
			".npmrc",
			".pypirc",
			".envrc",
			"secrets.yaml",
			"config/secrets.json",
			"secret.toml",
			"service-account.json",
			"gcp-service-account-prod.json",
			"proj_service_account.json",
		];
		for (const path of secrets) expect(isSecretPath(path), path).toBe(true);
	});

	it("lets templates, public keys and ordinary source through", () => {
		const fine = [
			".env.example",
			".env.sample",
			".env.template",
			"env.example",
			"id_ed25519.pub",
			".gitignore",
			"package.json",
			"config/environment.ts",
			// Regression: a module about the environment is not a dotenv file; /commit
			// refused changes to any file literally named `env.<code extension>`.
			"src/env.ts",
			"src/env.test.js",
			"src/env.d.ts",
			// Source and docs that merely mention secrets.
			"src/secrets.ts",
			"docs/service-account.md",
			"service-accountant.json",
			"credentials.md",
		];
		for (const path of fine) expect(isSecretPath(path), path).toBe(false);
	});
});

describe("repoRoot", () => {
	it("is git's top level, trimmed; undefined outside a repository", async () => {
		expect(await repoRoot(fakeGit({ "rev-parse": { stdout: "/repo\n" } }).exec, "/repo/sub")).toBe("/repo");
		expect(await repoRoot(fakeGit({ "rev-parse": { code: 128, stderr: "fatal: not a git repository" } }).exec, "/elsewhere")).toBeUndefined();
		expect(await repoRoot(fakeGit({ "rev-parse": { stdout: "\n" } }).exec, "/elsewhere")).toBeUndefined();
	});
});

describe("stagedFiles", () => {
	it("parses --name-status, renames and copies carrying both paths", async () => {
		const git = fakeGit({
			diff: { stdout: ["M\tsrc/a.ts", "A\tsrc/b.ts", "D\tgone.md", "R100\told.ts\tnew.ts", "C75\tx.ts\ty.ts"].join("\n") },
		});
		expect(await stagedFiles(git.exec, ROOT)).toEqual([
			{ status: "M", path: "src/a.ts", paths: ["src/a.ts"] },
			{ status: "A", path: "src/b.ts", paths: ["src/b.ts"] },
			{ status: "D", path: "gone.md", paths: ["gone.md"] },
			{ status: "R", path: "old.ts -> new.ts", paths: ["old.ts", "new.ts"] },
			{ status: "C", path: "x.ts -> y.ts", paths: ["x.ts", "y.ts"] },
		]);
		expect(git.ran()).toEqual([["diff", "--cached", "--name-status"]]);
	});

	it("fails with git's own message when the index cannot be read", async () => {
		const git = fakeGit({ diff: { code: 128, stderr: "fatal: bad index file sha1 signature\n" } });
		await expect(stagedFiles(git.exec, ROOT)).rejects.toThrow("git diff failed: fatal: bad index file sha1 signature");
	});
});

describe("pendingPaths", () => {
	it("merges unstaged and untracked paths, each once", async () => {
		const git = fakeGit({ diff: { stdout: "a.ts\nb.ts\n" }, "ls-files": { stdout: "b.ts\nc.ts\n" } });
		expect(await pendingPaths(git.exec, ROOT)).toEqual(["a.ts", "b.ts", "c.ts"]);
		expect(git.ran()).toEqual([
			["diff", "--name-only", "--no-renames"],
			["ls-files", "--others", "--exclude-standard"],
		]);
	});
});

describe("stageAll", () => {
	it("stages the whole tree, then unstages what was asked to skip", async () => {
		const git = fakeGit({});
		await stageAll(git.exec, ROOT, [".env", "certs/a.pem"]);
		expect(git.ran()).toEqual([
			["add", "--all", "--", "."],
			["reset", "--quiet", "--", ".env", "certs/a.pem"],
		]);
	});

	it("does not touch the index again when there is nothing to skip", async () => {
		const git = fakeGit({});
		await stageAll(git.exec, ROOT, []);
		expect(git.ran()).toEqual([["add", "--all", "--", "."]]);
	});
});

describe("readStagedDiff", () => {
	it("returns the stat and the diff, read from the repository root with a bounded buffer", async () => {
		const git = fakeGit({
			diff: (args) => (args.includes("--stat=200") ? { stdout: " a.ts | 2 +-\n" } : { stdout: "diff --git a/a.ts b/a.ts\n" }),
		});
		const { stat, diff } = await readStagedDiff(git.exec, ROOT);
		expect(stat).toBe(" a.ts | 2 +-\n");
		expect(diff).toBe("diff --git a/a.ts b/a.ts\n");
		expect(git.ran()).toEqual([
			["diff", "--cached", "--stat=200"],
			["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv"],
		]);
		for (const call of git.calls) expect(call.options).toMatchObject({ cwd: ROOT, maxBuffer: 32 * 1024 * 1024 });
	});

	it("says so when the diff hit the size limit", async () => {
		const git = fakeGit({ diff: () => ({ stdout: "(partial)", truncated: true }) });
		expect((await readStagedDiff(git.exec, ROOT)).diff).toBe("(partial)\n[diff truncated: size limit reached]");
	});

	it("fails when git diff fails", async () => {
		const git = fakeGit({ diff: () => ({ code: 129, stderr: "usage: git diff ..." }) });
		await expect(readStagedDiff(git.exec, ROOT)).rejects.toThrow("git diff failed: usage: git diff ...");
	});
});

describe("recentSubjects", () => {
	it("lists the newest subjects, newest first", async () => {
		const git = fakeGit({ log: { stdout: "feat: a\nfix: b\n" } });
		expect(await recentSubjects(git.exec, ROOT, 15)).toEqual(["feat: a", "fix: b"]);
		expect(git.ran()).toEqual([["log", "--max-count", "15", "--format=%s"]]);
	});

	it("is empty in a repository without commits", async () => {
		const git = fakeGit({ log: { code: 128, stderr: "fatal: your current branch 'main' does not have any commits yet" } });
		expect(await recentSubjects(git.exec, ROOT, 15)).toEqual([]);
	});
});

describe("commit", () => {
	it("runs git commit with the message, hooks included, and reports the new hash", async () => {
		const git = fakeGit({
			commit: { stdout: "[main abc1234] feat: x\n 1 file changed, 1 insertion(+)\n" },
			"rev-parse": { stdout: "abc1234\n" },
		});
		expect(await commit(git.exec, ROOT, "feat: x\n\nbody")).toEqual({ ok: true, hash: "abc1234" });
		const [commitCall, hashCall] = git.calls;
		expect(commitCall!.args.slice(2)).toEqual(["commit", "--message", "feat: x\n\nbody"]);
		// Hooks may run for minutes, so the call gets the long timeout; output stays bounded.
		expect(commitCall!.options).toMatchObject({ timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 });
		expect(hashCall!.args.slice(2)).toEqual(["rev-parse", "--short", "HEAD"]);
	});

	it("returns the hook output when a hook rejects the commit", async () => {
		const git = fakeGit({ commit: { code: 1, stdout: "running pre-commit\n", stderr: "pre-commit: lint failed\n" } });
		expect(await commit(git.exec, ROOT, "feat: x")).toEqual({ ok: false, output: "running pre-commit\npre-commit: lint failed" });
	});

	it("says when git commit was terminated at the time limit, keeping whatever git printed before", async () => {
		const git = fakeGit({ commit: { code: null as unknown as number, killed: true, stderr: "" } });
		expect(await commit(git.exec, ROOT, "feat: x")).toEqual({ ok: false, output: "[git commit was terminated after 10 minutes]" });
		const noisy = fakeGit({ commit: { code: null as unknown as number, killed: true, stdout: "running pre-commit…\n" } });
		expect(await commit(noisy.exec, ROOT, "feat: x")).toEqual({
			ok: false,
			output: "running pre-commit…\n[git commit was terminated after 10 minutes]",
		});
	});
});
