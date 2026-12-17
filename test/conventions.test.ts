/**
 * Repository conventions that no linter covers yet. Most rules exist because
 * the thing they forbids broke this repository once.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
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
			["-c", "core.autocrlf=true", "check-attr", "text", "eol", "--", "extensions/todo/src/index.ts", ".githooks/pre-commit"],
			{
				cwd: repoRoot,
				encoding: "utf8",
			},
		);
		expect(result.stderr).toBe("");
		expect(result.stdout.trim().split("\n")).toEqual([
			"extensions/todo/src/index.ts: text: auto",
			"extensions/todo/src/index.ts: eol: lf",
			".githooks/pre-commit: text: auto",
			".githooks/pre-commit: eol: lf",
		]);
	});
});

describe("convention: an extension and a shared package are src/ and test/ below a package.json", () => {
	// The layout every extension shares: pi loads src/ (the entry package.json declares),
	// test/ never ships, and nothing sits loose next to package.json. Six extensions were
	// flat while schedule-prompt was not, so each README described a different tree.
	// pi finds an index.ts at the top of an extension folder by itself but never looks
	// into src/: the declaration in package.json is what makes this layout load.
	// The packages/ the extensions share follow the same layout, and ship the same way.
	const extensionsDir = join(repoRoot, "extensions");
	const extensions = readdirSync(extensionsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(extensionsDir, entry.name, "package.json")))
		.map((entry) => entry.name);

	it("every extension declares ./src/index.ts, and the file is there", () => {
		for (const name of extensions) {
			const manifest = JSON.parse(readFileSync(join(extensionsDir, name, "package.json"), "utf8"));
			expect(manifest.pi?.extensions, name).toEqual(["./src/index.ts"]);
			expect(existsSync(join(extensionsDir, name, "src", "index.ts")), `${name}: src/index.ts`).toBe(true);
		}
	});

	it("describes itself as every other one does: a private ES module with a name, a version, a description and a license, and no field npm would publish", () => {
		// keywords, engines and the like were spread over four manifests and told nobody anything:
		// the repository is private, and the Node version is the root's.
		const manifests = [
			...extensions.map((name) => join(extensionsDir, name, "package.json")),
			...readdirSync(join(repoRoot, "packages")).map((name) => join(repoRoot, "packages", name, "package.json")),
		];
		const required = ["name", "version", "private", "type", "description", "license"];
		const allowed = new Set([...required, "dependencies", "peerDependencies", "pi", "exports", "author", "contributors"]);
		for (const file of manifests) {
			const manifest = JSON.parse(readFileSync(file, "utf8"));
			const name = relative(repoRoot, file);
			expect(
				Object.keys(manifest).filter((key) => !allowed.has(key)),
				name,
			).toEqual([]);
			for (const key of required) expect(manifest, `${name}: ${key}`).toHaveProperty(key);
			expect(manifest.private, name).toBe(true);
			expect(manifest.type, name).toBe("module");
		}
	});

	it("keeps its TypeScript under src/ and test/, nowhere else, in extensions/ and in packages/ alike", () => {
		const elsewhere = sourceFiles(["extensions", "packages"])
			.map((file) => relative(repoRoot, file).split(sep))
			// extensions/<name>/src|test/… and packages/<name>/src|test/…: the third segment says which.
			.filter((segments) => segments.length < 4 || (segments[2] !== "src" && segments[2] !== "test"))
			.map((segments) => segments.join("/"));
		expect(elsewhere).toEqual([]);
	});
});
