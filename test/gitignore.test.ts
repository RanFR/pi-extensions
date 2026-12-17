/**
 * Pins the project-specific .gitignore rules.
 *
 * They were lost once already: replacing a minimal .gitignore with the Node
 * template (312b57a) silently dropped `.DS_Store` & co., which came back as
 * untracked files. `git check-ignore` answers for git itself, so the test needs
 * none of the paths to exist on disk.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Git prints the ignored subset of the given paths and exits 0, or exits 1 when it ignored none. */
function git(args: string[]): { status: number; stdout: string; stderr: string } {
	const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
	if (result.error) throw result.error;
	return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

// An exported tree (no .git) has nothing to check against.
const inRepository = git(["rev-parse", "--is-inside-work-tree"]).status === 0;
const itHere = inRepository ? it : it.skip;

function ignored(paths: string[]): Set<string> {
	const result = git(["check-ignore", "--no-index", "--", ...paths]);
	if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
	return new Set(result.stdout.split("\n").filter(Boolean));
}

const MUST_BE_IGNORED = [
	// OS / editor
	".DS_Store",
	"extensions/commit/.DS_Store",
	"Thumbs.db",
	".vscode/preferences.local",
	// Build output and dependencies
	"dist/pi-extensions-1.2.0.tar.gz",
	"dist/stage/manifest.json",
	"node_modules/croner/package.json",
	"extensions/schedule-prompt/node_modules/nanoid/package.json",
	"coverage/lcov.info",
	"npm-debug.log",
	// The extensions' own state, written when pi runs inside this repository
	".pi/schedule-prompts.json",
	".pi/schedule-prompts-settings.json",
	// What schedule-prompt writes first and renames over either file; a crash in between leaves it.
	".pi/schedule-prompts.json.tmp",
	".pi/schedule-prompts-settings.json.tmp",
	"extensions/batch-runner/examples/tasks.example.md.progress.json",
	"extensions/batch-runner/examples/tasks.example.md.progress.json.done",
	"extensions/batch-runner/examples/tasks.example.md.progress.json.done.2026-12-01T15-00-00-000Z.bak",
	"extensions/batch-runner/examples/tasks.example.md.report.md",
	"batch/tasks.txt.report.md",
	// The manifest can have any name: the parser reads plain text and never looks at the suffix.
	"batch/tasks.yaml.report.md",
	"batch/tasks.report.md",
	"batch/Tasks.MD.report.md",
	// The rule is the suffix alone, so a hand-written document named this way is ignored too
	// and needs `git add -f`. Nothing in this repository is.
	"docs/api.report.md",
];

const MUST_STAY_VISIBLE = [
	"README.md",
	"package.json",
	"package-lock.json",
	".vscode/settings.json",
	".vscode/extensions.json",
	"extensions/batch-runner/examples/tasks.example.md",
	"extensions/batch-runner/test/report.test.ts",
	// The report rule is the suffix `.report.md`, not any file with "report" in its name.
	"docs/report.md",
	"docs/reporting.md",
	"docs/api-report.md",
	"docs/report.txt",
	// Project-level pi configuration is not the schedule-prompt state.
	".pi/settings.json",
];

describe(".gitignore", () => {
	itHere("ignores OS and editor droppings, build output, dependencies and the extensions' own state", () => {
		expect([...ignored(MUST_BE_IGNORED)].sort()).toEqual([...MUST_BE_IGNORED].sort());
	});

	itHere("does not hide project files", () => {
		expect([...ignored(MUST_STAY_VISIBLE)]).toEqual([]);
	});
});
