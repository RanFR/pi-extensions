/**
 * The pre-commit hook, run for real in a throwaway repository: it must check what is
 * being committed, not what happens to lie in the working tree.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const FORMATTED = "export const answer = 42;\n";
const UNFORMATTED = "export const answer=42;\n";

/** What `git commit` said, with the hooks enabled. */
function commit(root: string): { status: number | null; output: string } {
	const result = spawnSync("git", ["commit", "-m", "work"], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
	});
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository with this repository's hook, its tooling one directory up, and nothing staged. */
function repository(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-hook-test-"));
	roots.push(root);
	const git = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
	git(["init", "--quiet"]);
	git(["config", "user.email", "test@example.com"]);
	git(["config", "user.name", "test"]);
	// The hook runs `npx --no-install prettier` / `biome lint` from the repository root.
	symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
	cpSync(join(repoRoot, ".prettierrc.json"), join(root, ".prettierrc.json"));
	cpSync(join(repoRoot, "biome.json"), join(root, "biome.json"));
	// biome.json's `files.includes` names the extensions/ and test/ trees; mirror the layout.
	mkdirSync(join(root, "extensions", "todo"), { recursive: true });
	mkdirSync(join(root, ".githooks"), { recursive: true });
	cpSync(join(repoRoot, ".githooks", "pre-commit"), join(root, ".githooks", "pre-commit"));
	git(["config", "core.hooksPath", ".githooks"]);
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "hook-test", private: true }));
	git(["add", "."]);
	git(["commit", "--quiet", "-m", "setup", "--no-verify"]);
	return join(root, "extensions", "todo");
}

describe("pre-commit hook", () => {
	beforeAll(() => {
		// Skipped rather than failed where git cannot run a hook (no sh): this is about the hook's logic.
		const probe = spawnSync("git", ["--version"]);
		if (probe.status !== 0) throw new Error("git is required for this test");
	});

	it("passes a commit whose staged files are formatted and identical to the working copy", () => {
		const dir = repository();
		const file = join(dir, "a.ts");
		writeFileSync(file, FORMATTED);
		spawnSync("git", ["add", "a.ts"], { cwd: dir });
		expect(commit(dir)).toMatchObject({ status: 0 });
	});

	it("refuses a commit that would carry an unformatted file, however clean the working copy looks", () => {
		// Regression: the hook ran prettier on the working tree, so formatting the file after
		// staging it — without adding it again — let the unformatted staged version through.
		const dir = repository();
		const file = join(dir, "b.ts");
		writeFileSync(file, UNFORMATTED);
		spawnSync("git", ["add", "b.ts"], { cwd: dir });
		writeFileSync(file, FORMATTED);
		const result = commit(dir);
		expect(result.status).toBe(1);
		expect(result.output).toContain("differ from their working copy");
		expect(spawnSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" }).stdout.trim()).toBe("setup");
	});

	it("refuses, with the reason, instead of blaming the staged content when only the working copy drifted", () => {
		const dir = repository();
		const file = join(dir, "c.ts");
		writeFileSync(file, FORMATTED);
		spawnSync("git", ["add", "c.ts"], { cwd: dir });
		writeFileSync(file, UNFORMATTED);
		const result = commit(dir);
		expect(result.status).toBe(1);
		expect(result.output).toContain("extensions/todo/c.ts");
		expect(result.output).toContain("git add");
	});

	it("refuses a staged file that no longer exists in the working tree", () => {
		const dir = repository();
		const file = join(dir, "d.ts");
		writeFileSync(file, FORMATTED);
		spawnSync("git", ["add", "d.ts"], { cwd: dir });
		rmSync(file);
		expect(commit(dir).status).toBe(1);
	});
});
