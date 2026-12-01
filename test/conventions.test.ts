/**
 * Repository conventions that no linter covers yet. Each rule exists because
 * the thing it forbids broke this repository once.
 */

import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Every tracked-kind source file below `directories`, node_modules and build output aside. */
function sourceFiles(directories: string[]): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.(?:ts|mjs)$/.test(entry.name)) files.push(path);
		}
	};
	for (const dir of directories) walk(join(repoRoot, dir));
	return files.sort();
}

describe("convention: a filesystem path is never read off a URL", () => {
	// Reading the pathname or the href off a file URL percent-encodes spaces and
	// non-ASCII characters (the integration test could not find the extension
	// under such a checkout path) and yields `/C:/...` on Windows. `fileURLToPath`
	// is the only conversion; handing the URL object itself to `fs` is fine too.
	const pattern = /new URL\([^;]*?\)\s*\.(?:pathname|href)\b/;

	it("holds in the extensions, the scripts and the repository tests", () => {
		const offenders = sourceFiles(["extensions", "scripts", "test"]).filter((file) => pattern.test(readFileSync(file, "utf8")));
		expect(offenders.map((file) => file.slice(repoRoot.length))).toEqual([]);
	});

	it("is exactly what the pattern catches", () => {
		// Assembled at run time: spelled out, the samples would trip this very rule.
		const construct = ["new", "URL"].join(" ");
		expect(pattern.test(`const root = ${construct}("..", import.meta.url).pathname;`)).toBe(true);
		expect(pattern.test(`const root = ${construct}("..", import.meta.url).href;`)).toBe(true);
		expect(pattern.test(`const root = fileURLToPath(${construct}("..", import.meta.url));`)).toBe(false);
		expect(pattern.test(`fs.readFileSync(${construct}("../x.md", import.meta.url), "utf-8")`)).toBe(false);
	});
});

describe("convention: CI runs where the bundle runs", () => {
	// pack.mjs targets Windows 11, Linux and macOS. A matrix without one of them
	// lets platform-specific bugs through to the offline machine.
	it("the workflow matrix lists the three operating systems and runs on them", () => {
		const workflow = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
		for (const os of ["ubuntu-latest", "windows-latest", "macos-latest"]) {
			expect(workflow, `matrix without ${os}`).toMatch(new RegExp(`^\\s*os:\\s*\\[[^\\]]*\\b${os}\\b`, "m"));
		}
		expect(workflow).toMatch(/^\s*runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/m);
	});
});

describe("convention: line endings are the repository's decision, not the clone's", () => {
	// Git for Windows defaults to core.autocrlf=true, and the GitHub Windows runners keep
	// that default. Without attributes a checkout there turns every text file into CRLF,
	// `prettier --check` (endOfLine: lf) fails on all of them, and the hook script no
	// longer starts with `#!/bin/sh`. A Windows development machine sees the same.
	it("every text file is checked out with LF, whatever the clone's core.autocrlf says", () => {
		const result = spawnSync(
			"git",
			["-c", "core.autocrlf=true", "check-attr", "text", "eol", "--", "extensions/todo/index.ts", ".githooks/pre-commit"],
			{
				cwd: repoRoot,
				encoding: "utf8",
			},
		);
		expect(result.stderr).toBe("");
		expect(result.stdout.trim().split("\n")).toEqual([
			"extensions/todo/index.ts: text: auto",
			"extensions/todo/index.ts: eol: lf",
			".githooks/pre-commit: text: auto",
			".githooks/pre-commit: eol: lf",
		]);
	});
});
