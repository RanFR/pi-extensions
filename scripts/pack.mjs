#!/usr/bin/env node
// @ts-check
/**
 * Build the offline distribution of every extension in this repository.
 *
 *   npm run pack [-- --no-verify] [--pi <package-dir>] [--keep-stage]
 *
 * Output in dist/:
 *   pi-extensions-<version>.tar.gz   the bundle (Windows 11, Linux and macOS can extract it)
 *   pi-extensions-<version>.zip      same contents, when `zip` is installed
 *   <archive>.sha256                 checksum of each archive
 *   manifest.json                    what was packed, and against which pi it was verified
 *
 * The archive holds one folder per extension plus INSTALL.md, LICENSE,
 * THIRD_PARTY_LICENSES.md and manifest.json. Extracting it into ~/.pi/agent/extensions/ is the whole installation:
 * pi discovers every folder by its index.ts or package.json manifest, maps the packages it
 * supplies itself at load time, and the only runtime dependencies travel inside the
 * extension's own node_modules/.
 *
 * Steps: stage -> copy runtime dependencies (transitive closure, runtime files only, at
 * the declared versions) -> cross-platform checks -> import check -> verify through pi's
 * real loader -> archive. Anything that would only fail on the offline machine fails here
 * instead.
 *
 * The staging and check helpers are exported for test/pack.test.ts. The command line
 * runs only when this file is the program entry (`node scripts/pack.mjs`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { allCommands } from "./lib/bundle-surface.mjs";
import { locatePiPackage, repoRoot } from "./lib/pi-package.mjs";

/**
 * What one extension contributes to the bundle, as `manifest.json` records it.
 * @typedef {object} PackedExtension
 * @property {string} folder
 * @property {string} name
 * @property {string} version
 * @property {string} description
 * @property {string[]} entry
 * @property {Record<string, string>} dependencies Package name -> shipped version.
 * @property {number} files Files of the extension itself, its dependencies aside.
 */

/** @typedef {{ version: string, verifiedWith: string, packageDir: string }} BundlePi */

/** @typedef {{ name: string, version: string, generatedAt: string, node?: string, pi: BundlePi, extensions: PackedExtension[], files: number }} BundleManifest */

/** @typedef {{ verify: boolean, pi?: string, keepStage: boolean }} Options */

/**
 * The package.json an extension ships with: identity, license, runtime dependencies
 * and the pi entry points, and nothing of the development tooling.
 * @typedef {{ name: string, version: string, description?: string, author?: unknown, license?: string, engines?: { node?: string }, dependencies?: Record<string, string>, pi?: { extensions: unknown[] } }} ShippedManifest
 */

/**
 * Decides for one directory entry of a copied tree.
 * @callback CopyDecision
 * @param {string} relativePath `/`-separated, relative to the copied root.
 * @param {import("node:fs").Dirent<string>} entry
 * @returns {"copy" | "skip"}
 */

/**
 * Extensions that used to be single files directly under extensions/ (the pi-config
 * layout). INSTALL.md tells the offline machine to remove them, because the folder of the
 * same name registers the same tools and pi would refuse to load one of the two.
 */
const LEGACY_SINGLE_FILES = ["ask-user-question.ts", "shell-timeout.ts", "todo.ts"];

/**
 * Extension folders that were renamed, under the names they had before. A folder an earlier
 * bundle left under the old name registers the same tools and commands as the new one, so
 * INSTALL.md has it removed with the rest of the old layout.
 */
const FORMER_FOLDER_NAMES = ["pi-batch-runner", "pi-schedule-prompt"];

/** Packages pi maps to its own copies at load time; a bundle must never carry them. */
const HOST_PROVIDED = /^(?:@earendil-works|@mariozechner)\/|^typebox(?:\/|$)|^@sinclair\/typebox(?:\/|$)/;

/** Top-level folders of an extension that hold tests and installed packages: nothing pi loads. */
const EXTENSION_SKIP_DIRS = /^(?:test|node_modules)$/;
/** Tooling configuration of an extension. */
// Dot files never reach this test: copyExtension skips them first.
const EXTENSION_SKIP_FILES = /\.test\.ts$|\.tsbuildinfo$|^tsconfig|^eslint\.config|^biome\.json$/;
/**
 * Output batch-runner leaves next to a manifest: `tasks.md.progress.json`, then
 * `.progress.json.done`, then `.progress.json.done.<stamp>.bak`, and `tasks.md.report.md`.
 * Staging copies everything it does not exclude, so a batch run inside this repository
 * would otherwise ship its leftovers.
 */
const EXTENSION_ARTIFACTS = /\.progress\.json(?:\.done(?:\..*)?)?$|\.report\.md$/;

/** Left out when copying a dependency package: types, maps, docs and tests. */
const DEPENDENCY_SKIP_DIRS = /^(?:test|tests?|__tests__|docs?|examples?|benchmarks?|\.github|node_modules)$/;
const DEPENDENCY_SKIP_FILES = /\.d\.[cm]?ts$|\.map$|\.tsbuildinfo$|^tsconfig|\.md$/i;
const DEPENDENCY_KEEP_FILES = /^(?:licen[cs]e|notice|copying)/i;

/** A version without a range operator. Only then can the resolved package be compared with it. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** Segments Windows cannot write, whatever the tool that extracts the archive. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_INVALID_CHARS = /[<>:"|?*]/;
/** Control characters (U+0000 to U+001F) cannot be stored either; tested by code point. */
const hasControlChar = (/** @type {string} */ name) => [...name].some((character) => character.charCodeAt(0) < 0x20);
const NATIVE_SUFFIXES = /\.(?:node|dll|so|dylib|exe)$/i;

/** Bare `import` / `export … from` / `import()` specifiers, in any file type pi may load. */
const IMPORT_PATTERN =
	/\b(?:import|export)\b[^'"`]*?\bfrom\s*["']([^"']+)["']|\b(?:import|require)\(\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/g;
/** A line that is a comment by its first characters: `// …`, `/* …`, or a continuation ` * …`. */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/**
 * Whether this file is the program entry (`node scripts/pack.mjs`).
 *
 * Both sides are resolved to their real path first. Node loads the main module through
 * symbolic links, so `import.meta.url` is the real path while `process.argv[1]` stays as
 * typed: an absolute path that crosses a link (macOS temp dirs, /var -> /private/var) or
 * uses a short name (Windows, RUNNER~1) did not compare equal, and the script exited 0
 * without doing anything.
 *
 * @param {string | undefined} argv1 - `process.argv[1]`, the script path as it was given.
 * @param {string} moduleUrl - `import.meta.url` of the module that asks.
 * @returns {boolean}
 */
export function isMainModule(argv1, moduleUrl) {
	if (!argv1) return false;
	let entry;
	try {
		entry = realpathSync(resolve(argv1));
	} catch {
		return false;
	}
	return pathToFileURL(entry).href === pathToFileURL(realpathSync(fileURLToPath(moduleUrl))).href;
}

if (isMainModule(process.argv[1], import.meta.url)) {
	const options = parseOptions(process.argv.slice(2));
	/** @type {string[]} */
	const problems = [];
	/** @type {PackedExtension[]} */
	const packed = [];
	try {
		await main(options, problems, packed);
	} catch (error) {
		console.error(`\npack FAILED: ${error instanceof Error ? error.message : String(error)}`);
		for (const problem of problems) console.error(`  - ${problem}`);
		process.exit(1);
	}
}

/**
 * @param {string[]} argv Arguments after the script path.
 * @returns {Options}
 */
function parseOptions(argv) {
	/** @type {Options} */
	const options = { verify: true, pi: undefined, keepStage: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--no-verify") options.verify = false;
		else if (arg === "--keep-stage") options.keepStage = true;
		else if (arg === "--pi") {
			const value = argv[++i];
			if (value === undefined || value.startsWith("-")) usage("--pi needs a package directory");
			options.pi = value;
		} else if (arg === "-h" || arg === "--help") {
			usage();
		} else {
			usage(`unknown option: ${arg}`);
		}
	}
	return options;
}

/** Prints the usage line, with `problem` first when given, and exits with status 2 on a problem. @param {string} [problem] */
function usage(problem) {
	if (problem) console.error(problem);
	console.log("usage: node scripts/pack.mjs [--no-verify] [--pi <package-dir>] [--keep-stage]");
	process.exit(problem ? 2 : 0);
}

/** @param {string} message @returns {never} */
function fail(message) {
	throw new Error(message);
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------

/**
 * Stage, check, verify and archive every extension.
 * @param {Options} options
 * @param {string[]} problems Collects the cross-platform and import findings.
 * @param {PackedExtension[]} packed Collects what goes into the manifest.
 */
function main(options, problems, packed) {
	const rootManifest = readJson(join(repoRoot, "package.json"));
	const sourceRoot = join(repoRoot, "extensions");
	const distDir = join(repoRoot, "dist");
	const stageDir = join(distDir, "stage");
	const pi = locatePiPackage(options.pi);

	const folders = readdirSync(sourceRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(sourceRoot, entry.name, "package.json")))
		.map((entry) => entry.name)
		.sort();
	if (folders.length === 0) fail(`no extension folders with a package.json under ${sourceRoot}`);

	console.log(`==> pi-extensions ${rootManifest.version}: staging ${folders.length} extensions`);
	rmSync(distDir, { recursive: true, force: true });
	mkdirSync(stageDir, { recursive: true });

	for (const folder of folders) {
		const source = join(sourceRoot, folder);
		const manifest = readJson(join(source, "package.json"));
		const entries = manifest.pi?.extensions;
		if (!Array.isArray(entries) || entries.length === 0) fail(`${folder}: package.json must list its entry points under pi.extensions`);
		for (const entry of entries) {
			if (typeof entry !== "string" || !existsSync(join(source, entry))) fail(`${folder}: pi.extensions entry does not exist: ${entry}`);
		}
		if (typeof manifest.version !== "string") fail(`${folder}: package.json needs a version`);

		const target = join(stageDir, folder);
		const files = copyExtension(source, target);
		const dependencies = Object.fromEntries(Object.entries(manifest.dependencies ?? {}).map(([name, version]) => [name, String(version)]));
		for (const [name, declared] of Object.entries(dependencies)) {
			copyDependency(folder, source, target, name, new Map(), { expectedVersion: EXACT_VERSION.test(declared) ? declared : undefined });
		}

		problems.push(...checkPortable(folder, target), ...checkImports(folder, target));
		for (const name of Object.keys(dependencies).filter((name) => HOST_PROVIDED.test(name))) {
			problems.push(`${folder}: ${name} is provided by pi and must not be in dependencies`);
		}

		/** @type {ShippedManifest} */
		const shippedManifest = {
			name: manifest.name,
			version: manifest.version,
			description: manifest.description,
			author: manifest.author,
			license: manifest.license,
			engines: manifest.engines,
		};
		if (Object.keys(dependencies).length > 0) shippedManifest.dependencies = dependencies;
		shippedManifest.pi = { extensions: entries };
		writeFileSync(join(target, "package.json"), `${JSON.stringify(shippedManifest, null, 2)}\n`);

		packed.push({
			folder,
			name: manifest.name,
			version: manifest.version,
			description: manifest.description ?? "",
			entry: entries,
			dependencies: shippedDependencies(target),
			files,
		});
	}

	/** @type {BundleManifest} */
	const manifest = {
		name: rootManifest.name,
		version: rootManifest.version,
		generatedAt: new Date().toISOString(),
		node: rootManifest.engines?.node,
		pi: { version: pi.version, verifiedWith: describePiSource(pi.source), packageDir: displayPath(pi.dir) },
		extensions: packed,
		files: 0,
	};
	// The root documents belong to the bundle, so they exist before anything is counted;
	// INSTALL.md quotes the count, so it and the manifest are written a second time once
	// the count is known.
	writeFileSync(join(stageDir, "THIRD_PARTY_LICENSES.md"), readFileSync(join(repoRoot, "THIRD_PARTY_LICENSES.md")));
	// The license of this repository's own code: THIRD_PARTY_LICENSES.md refers to it by
	// name, and most extensions carry no LICENSE file of their own.
	writeFileSync(join(stageDir, "LICENSE"), readFileSync(join(repoRoot, "LICENSE")));
	writeFileSync(join(stageDir, "INSTALL.md"), installInstructions(manifest));
	writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	manifest.files = countFiles(stageDir);
	writeFileSync(join(stageDir, "INSTALL.md"), installInstructions(manifest));
	writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

	if (problems.length > 0) fail("cross-platform / dependency checks reported problems");

	if (options.verify) {
		console.log("==> Verifying the staged bundle through pi's extension loader");
		const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "verify-bundle.mjs"), stageDir, "--pi", pi.dir], {
			stdio: "inherit",
		});
		if (result.status !== 0) fail("verification failed; fix the problems above before shipping");
	} else {
		console.log("==> Skipping verification (--no-verify)");
	}

	console.log("==> Archiving");
	const base = `pi-extensions-${manifest.version}`;
	const members = [...folders, "INSTALL.md", "LICENSE", "THIRD_PARTY_LICENSES.md", "manifest.json"];
	/** @type {string[]} */
	const artifacts = [];
	const tarball = join(distDir, `${base}.tar.gz`);
	// COPYFILE_DISABLE keeps the tar of macOS from adding `._*` resource-fork entries; it
	// is an environment variable, so it has to travel in `env`.
	run("tar", ["-czf", tarball, "-C", stageDir, ...members], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
	artifacts.push(tarball);
	if (spawnSync("zip", ["-v"], { stdio: "ignore" }).status === 0) {
		const zip = join(distDir, `${base}.zip`);
		run("zip", ["-9", "-r", "-X", "-q", zip, ...members], { cwd: stageDir });
		artifacts.push(zip);
	} else {
		console.log("    zip not installed: only the .tar.gz was written (the tar of Windows 11 extracts it)");
	}
	for (const artifact of artifacts) {
		writeFileSync(`${artifact}.sha256`, `${sha256(artifact)}  ${relative(dirname(artifact), artifact)}\n`);
	}
	writeFileSync(join(distDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	if (!options.keepStage) rmSync(stageDir, { recursive: true, force: true });

	console.log(`\n==> ${manifest.files} files, verified with pi ${pi.version} (${describePiSource(pi.source)})`);
	for (const artifact of artifacts) {
		console.log(`${formatSize(lstatSync(artifact).size).padStart(9)}  ${displayPath(artifact)}  ${sha256(artifact)}`);
	}
	console.log(`${" ".repeat(9)}  ${displayPath(join(distDir, "manifest.json"))}`);
	if (options.keepStage) console.log(`${" ".repeat(9)}  ${displayPath(stageDir)}  (stage kept)`);
	console.log("\nOffline machine: extract into the pi extensions directory (INSTALL.md inside the archive).");
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

/**
 * Copy what pi loads into the stage: tests, tooling and the output of the extension's
 * own tools stay behind.
 * @param {string} source The extension folder in the repository.
 * @param {string} target Its folder in the stage.
 * @returns {number} Files written.
 */
export function copyExtension(source, target) {
	mkdirSync(target, { recursive: true });
	return walkAndCopy(source, target, (relativePath, entry) => {
		if (entry.name.startsWith(".")) return "skip";
		if (relativePath.split("/").length === 1 && entry.isDirectory() && EXTENSION_SKIP_DIRS.test(entry.name)) return "skip";
		if (entry.isFile() && (EXTENSION_SKIP_FILES.test(entry.name) || EXTENSION_ARTIFACTS.test(entry.name))) return "skip";
		return "copy";
	});
}

/**
 * Copy a runtime dependency of an extension into its node_modules/, then everything that
 * dependency itself depends on. Resolved from the source tree (npm hoists to the root).
 * @param {string} folder Extension folder name, for messages.
 * @param {string} fromDir Directory the Node resolution starts from.
 * @param {string} targetExtensionDir The extension's folder in the stage.
 * @param {string} name Package name.
 * @param {Map<string, string>} seen Package name -> version, across the whole closure.
 * @param {{ expectedVersion?: string }} [closure] `expectedVersion`: the exact version the
 *   extension declares for this package, when it declares an exact one.
 */
export function copyDependency(folder, fromDir, targetExtensionDir, name, seen, closure = {}) {
	const dir = resolvePackageDir(fromDir, name, folder);
	const manifest = readJson(join(dir, "package.json"));
	if (closure.expectedVersion !== undefined && manifest.version !== closure.expectedVersion) {
		// npm installed something else than package.json asks for (a stale or missing
		// nested node_modules): shipping it would put an untested version offline.
		fail(
			`${folder}: dependency ${name} resolved to ${manifest.version} in ${displayPath(dir)}, but package.json declares ${closure.expectedVersion}; run npm install`,
		);
	}
	const previous = seen.get(name);
	if (previous) {
		if (previous !== manifest.version) {
			fail(`${folder}: ${name} is needed at ${previous} and at ${manifest.version}; the bundle cannot nest two versions`);
		}
		return;
	}
	seen.set(name, manifest.version);

	const os = manifest.os ?? ["win32"];
	if (!os.includes("win32")) fail(`${folder}: dependency ${name}@${manifest.version} does not run on Windows (os: ${os.join(", ")})`);
	const cpu = manifest.cpu ?? ["x64"];
	if (!cpu.includes("x64")) fail(`${folder}: dependency ${name}@${manifest.version} has no x64 build (cpu: ${cpu.join(", ")})`);

	walkAndCopy(dir, join(targetExtensionDir, "node_modules", name), (_relativePath, entry) => {
		if (entry.name.startsWith(".")) return "skip";
		if (entry.isDirectory() && DEPENDENCY_SKIP_DIRS.test(entry.name)) return "skip";
		if (entry.isFile() && DEPENDENCY_SKIP_FILES.test(entry.name) && !DEPENDENCY_KEEP_FILES.test(entry.name)) return "skip";
		return "copy";
	});
	for (const dependency of Object.keys(manifest.dependencies ?? {})) {
		copyDependency(folder, dir, targetExtensionDir, dependency, seen);
	}
}

/**
 * Resolve a package from a directory upwards through node_modules/, like Node does.
 * @param {string} fromDir
 * @param {string} name
 * @param {string} forExtension Extension folder name, for messages.
 */
export function resolvePackageDir(fromDir, name, forExtension) {
	let dir = fromDir;
	for (;;) {
		const candidate = join(dir, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) return candidate;
		const parent = dirname(dir);
		if (parent === dir) fail(`${forExtension}: dependency ${name} is not installed (run npm install)`);
		dir = parent;
	}
}

/**
 * Depth-first copy with a `decide` callback. A link stops the build: its target may be
 * anywhere, and the archive could not carry it to another machine.
 * @param {string} source
 * @param {string} target
 * @param {CopyDecision} decide
 * @returns {number} Files written, each counted once.
 */
export function walkAndCopy(source, target, decide) {
	/** @param {string} current @returns {number} Files written below `current`. */
	const recurse = (current) => {
		let written = 0;
		const parentRelative = relative(source, current);
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const relativePath = parentRelative ? `${parentRelative}/${entry.name}` : entry.name;
			if (entry.isSymbolicLink()) fail(`symlinks cannot be bundled: ${join(current, entry.name)}`);
			if (decide(relativePath, entry) === "skip") continue;
			const destination = join(target, relativePath);
			if (entry.isDirectory()) {
				mkdirSync(destination, { recursive: true });
				written += recurse(join(current, entry.name));
			} else if (entry.isFile()) {
				mkdirSync(dirname(destination), { recursive: true });
				cpSync(join(current, entry.name), destination);
				written++;
			}
		}
		return written;
	};
	return recurse(source);
}

/**
 * name -> version of the packages under `<target>/node_modules`.
 * @param {string} target
 * @returns {Record<string, string>}
 */
export function shippedDependencies(target) {
	const dir = join(target, "node_modules");
	if (!existsSync(dir)) return {};
	/** @type {Record<string, string>} */
	const shipped = {};
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		if (entry.name.startsWith("@")) {
			for (const inner of readdirSync(join(dir, entry.name))) {
				shipped[`${entry.name}/${inner}`] = readJson(join(dir, entry.name, inner, "package.json")).version;
			}
		} else {
			shipped[entry.name] = readJson(join(dir, entry.name, "package.json")).version;
		}
	}
	return Object.fromEntries(Object.entries(shipped).sort(([a], [b]) => a.localeCompare(b)));
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/**
 * Everything in an extension folder must survive a case-insensitive filesystem with the
 * Windows naming rules, and nothing may be a native binary: the bundle is built on Linux or
 * macOS perhaps, and must run unchanged on Windows 11 x64.
 * @param {string} folder Extension folder name, for messages.
 * @param {string} target The extension's folder in the stage.
 * @returns {string[]} Problems found.
 */
export function checkPortable(folder, target) {
	return portableProblems(folder, listEntries(target));
}

/**
 * The cross-platform rules applied to a list of paths.
 * @param {string} folder Extension folder name, for messages.
 * @param {string[]} paths `/`-separated, relative to the extension folder: files and directories.
 * @returns {string[]} Problems found.
 */
export function portableProblems(folder, paths) {
	/** @type {string[]} */
	const problems = [];
	/** @type {Map<string, string>} */
	const lowercased = new Map();
	for (const relativePath of paths) {
		const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
		if (WINDOWS_INVALID_CHARS.test(name) || hasControlChar(name)) {
			problems.push(`${folder}: "${relativePath}" contains a character Windows cannot store`);
		}
		if (/[. ]$/.test(name)) problems.push(`${folder}: "${relativePath}" ends with a dot or space, which Windows drops`);
		if (WINDOWS_RESERVED.test(name)) problems.push(`${folder}: "${relativePath}" is a reserved device name on Windows`);
		const key = relativePath.toLowerCase();
		if (lowercased.has(key) && lowercased.get(key) !== relativePath) {
			problems.push(`${folder}: "${relativePath}" collides with "${lowercased.get(key)}" on a case-insensitive filesystem`);
		}
		lowercased.set(key, relativePath);
		if (NATIVE_SUFFIXES.test(name)) problems.push(`${folder}: native binary "${relativePath}" cannot ship to another platform`);
	}
	return problems;
}

/** Every file and directory below `dir`, `/`-separated and relative to it. @param {string} dir */
function listEntries(dir) {
	/** @type {string[]} */
	const entries = [];
	const visit = (/** @type {string} */ current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			entries.push(relative(dir, path).split("\\").join("/"));
			if (entry.isDirectory()) visit(path);
		}
	};
	visit(dir);
	return entries;
}

/**
 * Every bare import in the staged sources must resolve offline: a Node built-in, a package
 * pi maps for extensions, or a package inside the extension's own node_modules/. Catches a
 * dependency that works in development only because npm hoisted a neighbour's.
 * @param {string} folder Extension folder name, for messages.
 * @param {string} target The extension's folder in the stage.
 * @returns {string[]} Problems found.
 */
export function checkImports(folder, target) {
	/** @type {string[]} */
	const missing = [];
	const visit = (/** @type {string} */ current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules") visit(path);
				continue;
			}
			if (!/\.[cm]?[jt]s$/.test(entry.name)) continue;
			for (const specifier of bareImports(path)) {
				if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || isBuiltin(specifier)) continue;
				if (HOST_PROVIDED.test(specifier)) continue;
				const packageName = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
				if (!existsSync(join(target, "node_modules", /** @type {string} */ (packageName), "package.json")) && !missing.includes(specifier)) {
					missing.push(specifier);
				}
			}
		}
	};
	visit(target);
	return missing.map((specifier) => `${folder}: import "${specifier}" is neither built in, provided by pi, nor in dependencies`);
}

/** The bare specifiers imported by a source file, commented-out lines aside. @param {string} path */
function bareImports(path) {
	const code = readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => !COMMENT_LINE.test(line))
		.join("\n");
	/** @type {string[]} */
	const specifiers = [];
	for (const match of code.matchAll(IMPORT_PATTERN)) {
		const specifier = match[1] ?? match[2] ?? match[3];
		if (specifier) specifiers.push(specifier);
	}
	return specifiers;
}

/**
 * Number of files below `dir`.
 * @param {string} dir
 * @param {{ withoutDependencies?: boolean }} [options] Leave out `dir/node_modules`.
 */
export function countFiles(dir, options = {}) {
	let count = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (options.withoutDependencies && entry.name === "node_modules") continue;
		count += entry.isDirectory() ? countFiles(join(dir, entry.name)) : 1;
	}
	return count;
}

// ---------------------------------------------------------------------------
// Root documents
// ---------------------------------------------------------------------------

/** @param {BundleManifest} manifest */
function installInstructions(manifest) {
	const version = manifest.version;
	const remove = [...manifest.extensions.map((extension) => extension.folder), ...FORMER_FOLDER_NAMES, ...LEGACY_SINGLE_FILES];
	const powershellList = remove.map((name) => `    "${name}"`).join(",\n");
	const rows = manifest.extensions.map(
		(extension) => `| ${extension.folder} | ${extension.name}@${extension.version} | ${extension.description} |`,
	);
	const verifiedWith =
		{
			"--pi": "--pi 指定的 pi 包",
			"the installed pi release": "本机已安装的 pi release",
			"the npm package in node_modules": "node_modules 里的 npm 包",
		}[manifest.pi.verifiedWith] ?? manifest.pi.verifiedWith;
	return `# pi-extensions ${version} 离线安装

本包由 \`npm run pack\` 生成，已在 pi **${manifest.pi.version}** 上通过真实加载器验证（${verifiedWith}），共 ${manifest.files} 个文件。目标机需要同一版本的 pi 和 Node.js ${manifest.node ?? ">=22.19"}。

## 内容

| 目录 | 包 | 说明 |
|---|---|---|
${rows.join("\n")}

根目录另有 \`LICENSE\`（本仓库自身的许可）、\`manifest.json\`（版本与验证信息）、\`THIRD_PARTY_LICENSES.md\`（第三方许可声明）和本文件。

## 安装（Windows 11）

1. 确认版本：\`pi --version\` 应为 ${manifest.pi.version}。
2. 先删扩展目录里本包的旧副本，连同旧布局的残留（改名前的旧目录、旧的散文件——它们会与新目录注册相同的工具 / 命令，pi 会拒绝加载其中一个）。解压只覆盖同名文件，不会带走包里已经没有的文件，所以每次升级都先删：

\`\`\`powershell
$ext = "$env:USERPROFILE\\.pi\\agent\\extensions"
foreach ($name in @(
${powershellList}
)) {
  $item = Join-Path $ext $name
  if (-not (Test-Path $item)) { continue }
  # A link (a junction, as \`npm run link\` makes on a developer machine) goes with rmdir, which removes the link alone;
  # Remove-Item -Recurse would follow it and empty the repository it points to.
  if ((Get-Item $item).Attributes -band [IO.FileAttributes]::ReparsePoint) { cmd /c rmdir "$item" }
  else { Remove-Item -Recurse -Force $item }
}
\`\`\`

3. 解压到扩展目录（任选其一）：

\`\`\`powershell
New-Item -ItemType Directory -Force $ext | Out-Null
tar -xzf pi-extensions-${version}.tar.gz -C $ext          # Windows 11 自带 tar
# 或
Expand-Archive -Path pi-extensions-${version}.zip -DestinationPath $ext
\`\`\`

4. 校验（可选）：\`Get-FileHash pi-extensions-${version}.zip -Algorithm SHA256\` 与同名 \`.sha256\` 文件比对。
5. 重启 pi。启动时不应出现 \`Failed to load extension\` 提示；${allCommands()
		.map((command) => `/${command}`)
		.join("、")} 可用。

## 安装（Linux / macOS）

\`\`\`bash
ext=~/.pi/agent/extensions
for name in ${remove.join(" ")}; do rm -rf "$ext/$name"; done
mkdir -p "$ext" && tar -xzf pi-extensions-${version}.tar.gz -C "$ext"
\`\`\`

## 排错

- **\`Failed to load extension: Cannot find package ...\`**：解压不完整，或 \`pi --version\` 与上面验证的版本不一致。
- **\`Tool "x" conflicts with ...\`**：旧布局未清理，重复注册；按第 2 步删除旧项后重启。
- **每次启动都提示安装某个 package 失败**：\`~/.pi/agent/settings.json\` 的 \`packages\` 里还有 \`git:\` / \`npm:\` 来源，离线机无法安装；删掉该字段，改用本包的目录。
- 不要在离线机运行 \`pi update\` / \`pi install\`；更新方式是用新版本的本包覆盖解压。
`;
}

/** @param {string} source */
function describePiSource(source) {
	if (source === "explicit") return "--pi";
	if (source === "installed-release") return "the installed pi release";
	return "the npm package in node_modules";
}

/** Repo-relative when inside the repository, absolute otherwise. @param {string} path */
function displayPath(path) {
	const rel = relative(repoRoot, path);
	return rel.startsWith("..") ? path : rel;
}

/** @param {string} path @returns {any} */
function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * @param {string} command
 * @param {string[]} commandArgs
 * @param {import("node:child_process").SpawnSyncOptions} [options]
 */
function run(command, commandArgs, options = {}) {
	const result = spawnSync(command, commandArgs, { stdio: "inherit", ...options });
	if (result.error) fail(`${command} is not available: ${result.error.message}`);
	if (result.status !== 0) fail(`${command} exited with ${result.status}`);
}

/** @param {string} path */
function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** @param {number} bytes */
function formatSize(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
