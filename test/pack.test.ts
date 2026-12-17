/**
 * scripts/pack.mjs.
 *
 * The staging and check helpers run against small fixtures here, and the pack
 * command as a whole runs against a copy of this repository, because every bug
 * these tests pin was in what the manifest and the archive said about the bundle:
 *
 * - per-extension file counts counted nested folders twice (14 for 9 files);
 * - the top-level count was taken before the three root documents were written;
 * - a batch run inside this repository left its progress/report files in the bundle;
 * - a dependency that resolved to another version than the declared one shipped anyway.
 *
 * The copy gets the runtime dependencies it needs with plain `cpSync` (no
 * symlink to the real node_modules: creating one needs privileges on Windows).
 */

import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
	checkImports,
	checkPortable,
	copyExtension,
	countFiles,
	isMainModule,
	portableProblems,
	resolvePackageDir,
	walkAndCopy,
} from "../scripts/pack.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const piPackage = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent");

const openDirs: string[] = [];

/** A fresh directory below the OS temp dir, removed after the suite. */
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	openDirs.push(dir);
	return dir;
}

function write(root: string, relativePath: string, content = ""): string {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

/** Every file below `dir`, `/`-separated and relative to it, sorted. */
function tree(dir: string): string[] {
	const files: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else files.push(relative(dir, path).split("\\").join("/"));
		}
	};
	walk(dir);
	return files.sort();
}

const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"));

afterAll(() => {
	for (const dir of openDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ============================================================================
// Staging helpers
// ============================================================================

describe("walkAndCopy", () => {
	it("writes every file once, however deep, and returns their number", () => {
		const root = tempDir("pi-ext-walk-");
		const source = join(root, "src");
		write(source, "a.txt");
		write(source, "b/c.txt");
		write(source, "b/d/e.txt");
		write(source, "b/d/skip-me.txt");
		const target = join(root, "out");
		const written = walkAndCopy(source, target, (_relativePath, entry) => (entry.name.startsWith("skip") ? "skip" : "copy"));
		expect(written).toBe(3);
		expect(tree(target)).toEqual(["a.txt", "b/c.txt", "b/d/e.txt"]);
	});

	it("stops at a link instead of bundling whatever it points at", () => {
		const root = tempDir("pi-ext-link-");
		const outside = write(root, "outside/secret.txt", "not part of any extension");
		const source = join(root, "src");
		write(source, "a.txt");
		// A junction is the one kind of directory link Windows lets a plain user create.
		symlinkSync(dirname(outside), join(source, "linked"), process.platform === "win32" ? "junction" : "dir");
		expect(() => walkAndCopy(source, join(root, "out"), () => "copy")).toThrow(/symlinks cannot be bundled/);
	});
});

describe("copyExtension", () => {
	it("stages sources, manifest, docs and examples; not tests, tooling, or the output of the extensions' own tools", () => {
		const root = tempDir("pi-ext-extension-");
		const source = join(root, "ext");
		const shipped = ["package.json", "index.ts", "README.md", "src/deep.ts", "examples/tasks.example.md"];
		const leftOut = [
			"test/a.test.ts",
			"test/helper.ts",
			"node_modules/leftover/index.js",
			".pi/schedule-prompts.json",
			"tsconfig.json",
			".editorconfig",
			// batch-runner's leftovers next to a manifest
			"examples/tasks.example.md.progress.json",
			"examples/tasks.example.md.progress.json.done",
			"examples/tasks.example.md.progress.json.done.2026-12-01T15-00-00-000Z.bak",
			"examples/tasks.example.md.report.md",
		];
		for (const file of [...shipped, ...leftOut]) write(source, file);
		const target = join(root, "stage", "ext");
		expect(copyExtension(source, target)).toBe(shipped.length);
		expect(tree(target)).toEqual(shipped.sort());
	});
});

describe("resolvePackageDir", () => {
	it("prefers the extension's own node_modules over the repository root, and names the extension when nothing is installed", () => {
		const root = tempDir("pi-ext-resolve-");
		write(root, "node_modules/both/package.json");
		write(root, "node_modules/root-only/package.json");
		const from = join(root, "extensions", "ext");
		write(from, "node_modules/both/package.json");
		expect(resolvePackageDir(from, "both", "ext")).toBe(join(from, "node_modules", "both"));
		expect(resolvePackageDir(from, "root-only", "ext")).toBe(join(root, "node_modules", "root-only"));
		expect(() => resolvePackageDir(from, "missing", "ext")).toThrow("ext: dependency missing is not installed");
	});
});

// ============================================================================
// Checks
// ============================================================================

describe("portableProblems / checkPortable", () => {
	it("names what Windows cannot store, case collisions and native binaries", () => {
		const problems = portableProblems("ext", [
			"index.ts",
			"src/deep.ts",
			"CON",
			"docs/aux.txt",
			"trailing.",
			"less<than.txt",
			`control\u001fchar.txt`,
			"bin/addon.node",
			"Readme.md",
			"readme.md",
			"Lib",
			"lib",
		]);
		expect(problems).toHaveLength(8);
		expect(problems.join("\n")).toContain('ext: "CON" is a reserved device name on Windows');
		expect(problems.join("\n")).toContain('ext: "docs/aux.txt" is a reserved device name on Windows');
		expect(problems.join("\n")).toContain('ext: "trailing." ends with a dot or space, which Windows drops');
		expect(problems.join("\n")).toContain('ext: "less<than.txt" contains a character Windows cannot store');
		expect(problems.join("\n")).toContain('ext: "control\u001fchar.txt" contains a character Windows cannot store');
		expect(problems.join("\n")).toContain('ext: native binary "bin/addon.node" cannot ship to another platform');
		expect(problems.join("\n")).toContain('ext: "readme.md" collides with "Readme.md"');
		expect(problems.join("\n")).toContain('ext: "lib" collides with "Lib"'); // directories count too
	});

	it("reports nothing for a clean staged extension", () => {
		const root = tempDir("pi-ext-portable-");
		const target = join(root, "ext");
		write(target, "index.ts");
		write(target, "src/deep.ts");
		write(target, "node_modules/croner/dist/croner.js");
		expect(checkPortable("ext", target)).toEqual([]);
	});

	it("finds the problems in a staged tree, however deep", () => {
		// A `.node` file is the one offending name every platform lets a test create.
		const root = tempDir("pi-ext-portable-");
		const target = join(root, "ext");
		write(target, "index.ts");
		write(target, "node_modules/vendor/bin/win32/addon.node");
		expect(checkPortable("ext", target)).toEqual([
			'ext: native binary "node_modules/vendor/bin/win32/addon.node" cannot ship to another platform',
		]);
	});
});

describe("checkImports", () => {
	it("accepts built-ins, host-provided packages and relative imports; flags a bare import that only a neighbour installed", () => {
		const root = tempDir("pi-ext-imports-");
		const target = join(root, "ext");
		write(target, "node_modules/croner/package.json");
		write(target, "lib/helper.ts", "export const helper = 1;");
		write(
			target,
			"index.ts",
			[
				'import { readFileSync } from "node:fs";',
				'import os from "os";',
				'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
				'import { Type } from "typebox";',
				'import { helper } from "./lib/helper.ts";',
				'import { Cron } from "croner";',
				'import { nanoid } from "nanoid";',
				'const dynamic = await import("left-pad");',
				'// import { ghost } from "ghost";',
				'/** import { phantom } from "phantom"; */',
			].join("\n"),
		);
		expect(checkImports("ext", target)).toEqual([
			'ext: import "nanoid" is neither built in, provided by pi, nor in dependencies',
			'ext: import "left-pad" is neither built in, provided by pi, nor in dependencies',
		]);
	});
});

// ============================================================================
// The whole command, on a copy of this repository
// ============================================================================

describe("isMainModule", () => {
	it("recognises the entry through a directory link or a short name, on either side, and nothing else", () => {
		const root = tempDir("pi-ext-main-");
		const script = write(root, "scripts/pack.mjs", "");
		const link = join(root, "link");
		symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
		const throughLink = join(link, "scripts", "pack.mjs");
		const url = pathToFileURL(script).href;

		expect(isMainModule(throughLink, url)).toBe(true);
		expect(isMainModule(script, pathToFileURL(throughLink).href)).toBe(true);
		expect(isMainModule(script, url)).toBe(true);
		expect(isMainModule(join(root, "no-such.mjs"), url)).toBe(false);
		expect(isMainModule(undefined, url)).toBe(false);
	});
});

describe("npm run pack, end to end on a copy of this repository", () => {
	let copy: string;
	let stage: string;

	/** Copy what pack reads: extensions/ (with a nested node_modules), scripts/, the root manifest and both license files. */
	function copyRepository(): string {
		const root = tempDir("pi-ext-pack-test-");
		cpSync(join(repoRoot, "extensions"), join(root, "extensions"), { recursive: true });
		cpSync(join(repoRoot, "scripts"), join(root, "scripts"), { recursive: true });
		for (const file of ["package.json", "LICENSE", "THIRD_PARTY_LICENSES.md"]) cpSync(join(repoRoot, file), join(root, file));
		// Runtime dependencies, placed wherever they resolve from in this checkout.
		for (const folder of readdirSync(join(root, "extensions"))) {
			const declared = readJson(join(root, "extensions", folder, "package.json")).dependencies ?? {};
			for (const name of Object.keys(declared)) {
				const installed = dirname(require.resolve(`${name}/package.json`, { paths: [join(repoRoot, "extensions", folder)] }));
				const inside = relative(join(repoRoot, "extensions", folder), installed);
				const target = inside.startsWith("..") ? join(root, "node_modules", name) : join(root, "extensions", folder, inside);
				// A package this repository develops itself (packages/) is a link in node_modules:
				// its files are copied, since the copy has no packages/ for a link to point at.
				cpSync(realpathSync(installed), target, { recursive: true, dereference: true });
			}
		}
		return root;
	}

	/** @param entry - The script to run: the copy's own, or a path to it through a directory link. */
	function pack(entry = join(copy, "scripts", "pack.mjs")): SpawnSyncReturns<string> {
		return spawnSync(process.execPath, [entry, "--no-verify", "--keep-stage", "--pi", piPackage], {
			cwd: copy,
			encoding: "utf8",
			env: { ...process.env, COPYFILE_DISABLE: "1" },
		});
	}

	beforeEach(() => {
		copy = copyRepository();
		stage = join(copy, "dist", "stage");
	});

	it("the manifest describes the bundle exactly: one count per extension, dependencies at their declared versions, and a total that is what the archive holds", () => {
		const run = pack();
		expect(run.stderr).toBe("");
		expect(run.status).toBe(0);

		const manifest = readJson(join(stage, "manifest.json"));
		expect(manifest.extensions.map((extension: { folder: string }) => extension.folder)).toEqual([
			"ask-user-question",
			"batch-runner",
			"codex-tools",
			"commit",
			"compaction-progress",
			"handoff",
			"plan-mode",
			"prompt-loop",
			"schedule-prompt",
			"session-clear",
			"session-name",
			"shell-timeout",
			"todo",
		]);

		// Per extension: its own files, and every shipped dependency at the version package.json declares.
		let ownFiles = 0;
		let filesWithDependencies = 0;
		for (const extension of manifest.extensions) {
			const dir = join(stage, extension.folder);
			expect(extension.files, extension.folder).toBe(countFiles(dir, { withoutDependencies: true }));
			ownFiles += extension.files;
			filesWithDependencies += countFiles(dir);
			const declared = readJson(join(repoRoot, "extensions", extension.folder, "package.json")).dependencies ?? {};
			expect(extension.dependencies).toEqual(declared);
		}

		// Top level: the extensions plus the four root documents, nothing else.
		expect(filesWithDependencies + 4).toBe(manifest.files);
		expect(manifest.files).toBe(countFiles(stage));
		expect(ownFiles).toBeLessThan(countFiles(stage));
		const install = readFileSync(join(stage, "INSTALL.md"), "utf8");
		expect(install).toContain(`共 ${manifest.files} 个文件`);
		// A folder an earlier bundle left under a former name registers the same tools and
		// commands as the renamed one, so INSTALL.md has it removed with the old layout.
		for (const former of ["pi-batch-runner", "pi-schedule-prompt"]) {
			expect(install).toContain(`"${former}"`);
			expect(install).toContain(` ${former} `);
		}
		expect(
			tree(stage)
				.filter((file) => !file.includes("/"))
				.sort(),
		).toEqual(["INSTALL.md", "LICENSE", "THIRD_PARTY_LICENSES.md", "manifest.json"]);
		// The repository's own license travels with the bundle: THIRD_PARTY_LICENSES.md links
		// to it, and five of the seven extensions ship no LICENSE of their own.
		expect(readFileSync(join(stage, "LICENSE"), "utf8")).toBe(readFileSync(join(repoRoot, "LICENSE"), "utf8"));

		// The archive holds exactly the stage.
		const tarball = join(copy, "dist", `pi-extensions-${manifest.version}.tar.gz`);
		const listing = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
		expect(listing.status, listing.stderr).toBe(0);
		const archived = listing.stdout
			.split(/\r?\n/)
			.filter((entry) => entry && !entry.endsWith("/"))
			.sort();
		expect(archived).toEqual(tree(stage));
	});

	it("runs, instead of exiting silently, when the path it is invoked through crosses a directory link", () => {
		// Regression: the entry guard compared process.argv[1] as typed with import.meta.url, which
		// Node resolves through symbolic links. An absolute path that crosses one — macOS temp
		// dirs (/var -> /private/var), Windows short names (RUNNER~1) — therefore did not match, and
		// the script exited 0 before doing anything: no output, no dist/.
		const link = join(dirname(copy), `${basename(copy)}-link`);
		// A junction is the one kind of directory link Windows lets a plain user create.
		symlinkSync(copy, link, process.platform === "win32" ? "junction" : "dir");
		const run = pack(join(link, "scripts", "pack.mjs"));
		rmSync(link, { force: true });

		expect(run.status, `${run.stdout}${run.stderr}`.trim()).toBe(0);
		expect(run.stdout).not.toBe("");
		expect(existsSync(join(stage, "manifest.json"))).toBe(true);
	});

	it("keeps the leftovers of a batch run and of the scheduler out of the bundle", () => {
		const examples = join(copy, "extensions", "batch-runner", "examples");
		const leftovers = [
			"tasks.example.md.progress.json",
			"tasks.example.md.progress.json.done",
			"tasks.example.md.progress.json.done.2026-12-01T15-00-00-000Z.bak",
			"tasks.example.md.report.md",
		];
		for (const leftover of leftovers) write(examples, leftover, "{}");
		write(join(copy, "extensions", "schedule-prompt"), ".pi/schedule-prompts.json", "{}");

		const run = pack();
		expect(run.status, run.stderr).toBe(0);

		expect(tree(join(stage, "batch-runner", "examples"))).toEqual(["tasks.example.md"]);
		expect(existsSync(join(stage, "schedule-prompt", ".pi"))).toBe(false);
		const tarball = join(copy, "dist", `pi-extensions-${readJson(join(repoRoot, "package.json")).version}.tar.gz`);
		const listing = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" });
		expect(listing.status, listing.stderr).toBe(0);
		expect(listing.stdout).not.toMatch(/progress\.json|report\.md|schedule-prompts\.json/);
	});

	it("refuses to ship a dependency that resolved to another version than the one declared", () => {
		const nanoid = join(copy, "extensions", "schedule-prompt", "node_modules", "nanoid", "package.json");
		const manifest = readJson(nanoid);
		manifest.version = "3.3.20";
		writeFileSync(nanoid, JSON.stringify(manifest));

		const run = pack();
		expect(run.status).toBe(1);
		expect(run.stderr).toContain("schedule-prompt: dependency nanoid resolved to 3.3.20");
		const declared = readJson(join(repoRoot, "extensions", "schedule-prompt", "package.json")).dependencies.nanoid;
		expect(run.stderr).toContain(`package.json declares ${declared}`);
		// Nothing half-built is left behind for the offline machine.
		expect(existsSync(join(copy, "dist", "manifest.json"))).toBe(false);
	});
});
