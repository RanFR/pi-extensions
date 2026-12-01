#!/usr/bin/env node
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
 * The archive holds one folder per extension plus INSTALL.md, THIRD_PARTY_LICENSES.md and
 * manifest.json. Extracting it into ~/.pi/agent/extensions/ is the whole installation:
 * pi discovers every folder by its index.ts or package.json manifest, maps the packages it
 * supplies itself at load time, and the only runtime dependencies travel inside the
 * extension's own node_modules/.
 *
 * Steps: stage -> copy runtime dependencies (transitive closure, runtime files only) ->
 * cross-platform checks -> import check -> verify through pi's real loader -> archive.
 * Anything that would only fail on the offline machine fails here instead.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative } from "node:path";
import { locatePiPackage, repoRoot } from "./lib/pi-package.mjs";

/**
 * Extensions that used to be single files directly under extensions/ (the pi-config
 * layout). INSTALL.md tells the offline machine to remove them, because the folder of the
 * same name registers the same tools and pi would refuse to load one of the two.
 */
const LEGACY_SINGLE_FILES = ["ask-user-question.ts", "shell-timeout.ts", "todo.ts"];

/** Packages pi maps to its own copies at load time; a bundle must never carry them. */
const HOST_PROVIDED = /^(?:@earendil-works|@mariozechner)\/|^typebox(?:\/|$)|^@sinclair\/typebox(?:\/|$)/;

/** Left out when copying an extension: tests and tooling, nothing pi loads. */
const EXTENSION_SKIP_DIRS = /^(?:test|node_modules)$/;
const EXTENSION_SKIP_FILES = /\.test\.ts$|\.tsbuildinfo$|^tsconfig|^eslint\.config|^biome\.json$|^\.prettier|^\.npmignore$|^\.editorconfig$/;

/** Left out when copying a dependency package: types, maps, docs and tests. */
const DEPENDENCY_SKIP_DIRS = /^(?:test|tests?|__tests__|docs?|examples?|benchmarks?|\.github|node_modules)$/;
const DEPENDENCY_SKIP_FILES = /\.d\.[cm]?ts$|\.map$|\.tsbuildinfo$|^tsconfig|\.md$/i;
const DEPENDENCY_KEEP_FILES = /^(?:licen[cs]e|notice|copying)/i;

/** Segments Windows cannot write, whatever the tool that extracts the archive. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_INVALID_CHARS = /[<>:"|?*\u0000-\u001f]/;
const NATIVE_SUFFIXES = /\.(?:node|dll|so|dylib|exe)$/i;

const args = process.argv.slice(2);
const options = { verify: true, pi: undefined, keepStage: false };
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--no-verify") options.verify = false;
	else if (arg === "--keep-stage") options.keepStage = true;
	else if (arg === "--pi") options.pi = args[++i];
	else if (arg === "-h" || arg === "--help") {
		console.log("usage: node scripts/pack.mjs [--no-verify] [--pi <package-dir>] [--keep-stage]");
		process.exit(0);
	} else {
		console.error(`unknown option: ${arg}`);
		process.exit(2);
	}
}

const problems = [];
const fail = (message) => {
	throw new Error(message);
};

try {
	await main();
} catch (error) {
	console.error(`\npack FAILED: ${error instanceof Error ? error.message : String(error)}`);
	for (const problem of problems) console.error(`  - ${problem}`);
	process.exit(1);
}

async function main() {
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

	const packed = [];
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
		for (const name of Object.keys(dependencies)) copyDependency(folder, source, target, name, new Map());

		checkPortable(folder, target);
		checkImports(folder, target);
		for (const name of Object.keys(dependencies).filter((name) => HOST_PROVIDED.test(name))) {
			problems.push(`${folder}: ${name} is provided by pi and must not be in dependencies`);
		}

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

	const manifest = {
		name: rootManifest.name,
		version: rootManifest.version,
		generatedAt: new Date().toISOString(),
		node: rootManifest.engines?.node,
		pi: { version: pi.version, verifiedWith: describePiSource(pi.source), packageDir: displayPath(pi.dir) },
		extensions: packed,
		files: countFiles(stageDir),
	};
	writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	writeFileSync(join(stageDir, "THIRD_PARTY_LICENSES.md"), readFileSync(join(repoRoot, "THIRD_PARTY_LICENSES.md")));
	writeFileSync(join(stageDir, "INSTALL.md"), installInstructions(manifest));

	if (problems.length > 0) fail("cross-platform / dependency checks reported problems");

	if (options.verify) {
		console.log("==> Verifying the staged bundle through pi's extension loader");
		const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "verify-bundle.mjs"), stageDir, "--pi", pi.dir], { stdio: "inherit" });
		if (result.status !== 0) fail("verification failed; fix the problems above before shipping");
	} else {
		console.log("==> Skipping verification (--no-verify)");
	}

	console.log("==> Archiving");
	const base = `pi-extensions-${manifest.version}`;
	const members = [...folders, "INSTALL.md", "THIRD_PARTY_LICENSES.md", "manifest.json"];
	const artifacts = [];
	const tarball = join(distDir, `${base}.tar.gz`);
	run("tar", ["-czf", tarball, "-C", stageDir, ...members], { COPYFILE_DISABLE: "1" });
	artifacts.push(tarball);
	if (spawnSync("zip", ["-v"], { stdio: "ignore" }).status === 0) {
		const zip = join(distDir, `${base}.zip`);
		run("zip", ["-9", "-r", "-X", "-q", zip, ...members], { cwd: stageDir });
		artifacts.push(zip);
	} else {
		console.log("    zip not installed: only the .tar.gz was written (the tar of Windows 11 extracts it)");
	}
	for (const artifact of artifacts) writeFileSync(`${artifact}.sha256`, `${sha256(artifact)}  ${relative(dirname(artifact), artifact)}\n`);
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

/** Copy what pi loads, return the number of files written. */
function copyExtension(source, target) {
	mkdirSync(target, { recursive: true });
	return walkAndCopy(source, target, (relativePath, entry) => {
		if (entry.name.startsWith(".")) return "skip";
		if (relativePath.split("/").length === 1 && entry.isDirectory() && EXTENSION_SKIP_DIRS.test(entry.name)) return "skip";
		if (entry.isFile() && EXTENSION_SKIP_FILES.test(entry.name)) return "skip";
		return "copy";
	});
}

/**
 * Copy a runtime dependency of an extension into its node_modules/, then everything that
 * dependency itself depends on. Resolved from the source tree (npm hoists to the root).
 */
function copyDependency(folder, fromDir, targetExtensionDir, name, seen) {
	const dir = resolvePackageDir(fromDir, name, folder);
	const manifest = readJson(join(dir, "package.json"));
	const previous = seen.get(name);
	if (previous) {
		if (previous !== manifest.version)
			fail(`${folder}: ${name} is needed at ${previous} and at ${manifest.version}; the bundle cannot nest two versions`);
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
	for (const dependency of Object.keys(manifest.dependencies ?? {})) copyDependency(folder, dir, targetExtensionDir, dependency, seen);
}

/** Resolve a package from a directory upwards through node_modules/, like Node does. */
function resolvePackageDir(fromDir, name, forExtension) {
	let dir = fromDir;
	while (true) {
		const candidate = join(dir, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) return candidate;
		const parent = dirname(dir);
		if (parent === dir) fail(`${forExtension}: dependency ${name} is not installed (run npm install)`);
		dir = parent;
	}
}

/** Depth-first copy with a `decide(relativePath, dirent) -> "copy" | "skip"` callback. A symlink stops the build. */
function walkAndCopy(source, target, decide) {
	let written = 0;
	const recurse = (current) => {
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

/** name -> version of the packages under <target>/node_modules. */
function shippedDependencies(target) {
	const dir = join(target, "node_modules");
	if (!existsSync(dir)) return {};
	const shipped = {};
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		if (entry.name.startsWith("@")) {
			for (const inner of readdirSync(join(dir, entry.name)))
				shipped[`${entry.name}/${inner}`] = readJson(join(dir, entry.name, inner, "package.json")).version;
		} else {
			shipped[entry.name] = readJson(join(dir, entry.name, "package.json")).version;
		}
	}
	return Object.fromEntries(Object.entries(shipped).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Everything in the extension folder must survive a case-insensitive filesystem with the
 * Windows naming rules, and nothing may be a native binary: the bundle is built on Linux or
 * macOS perhaps, and must run unchanged on Windows 11 x64.
 */
function checkPortable(folder, target) {
	const lowercased = new Map();
	const visit = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const relativePath = relative(target, join(current, entry.name)).split("\\").join("/");
			if (WINDOWS_INVALID_CHARS.test(entry.name)) problems.push(`${folder}: "${relativePath}" contains a character Windows cannot store`);
			if (/[. ]$/.test(entry.name)) problems.push(`${folder}: "${relativePath}" ends with a dot or space, which Windows drops`);
			if (WINDOWS_RESERVED.test(entry.name)) problems.push(`${folder}: "${relativePath}" is a reserved device name on Windows`);
			const key = relativePath.toLowerCase();
			if (lowercased.has(key) && lowercased.get(key) !== relativePath) {
				problems.push(`${folder}: "${relativePath}" collides with "${lowercased.get(key)}" on a case-insensitive filesystem`);
			}
			lowercased.set(key, relativePath);
			if (NATIVE_SUFFIXES.test(entry.name)) problems.push(`${folder}: native binary "${relativePath}" cannot ship to another platform`);
			if (entry.isDirectory()) visit(join(current, entry.name));
		}
	};
	visit(target);
}

/**
 * Every bare import in the staged sources must resolve offline: a Node built-in, a package
 * pi maps for extensions, or a package inside the extension's own node_modules/. Catches a
 * dependency that works in development only because npm hoisted a neighbour's.
 */
function checkImports(folder, target) {
	const missing = new Set();
	const pattern = /\b(?:import|export)\b[^'"`]*?\bfrom\s*["']([^"']+)["']|\b(?:import|require)\(\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/g;
	const visit = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules") visit(path);
				continue;
			}
			if (!/\.[cm]?[jt]s$/.test(entry.name)) continue;
			for (const match of readFileSync(path, "utf8").matchAll(pattern)) {
				const specifier = match[1] ?? match[2] ?? match[3];
				if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || isBuiltin(specifier)) continue;
				if (HOST_PROVIDED.test(specifier)) continue;
				const packageName = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
				if (!existsSync(join(target, "node_modules", packageName, "package.json"))) missing.add(specifier);
			}
		}
	};
	visit(target);
	for (const specifier of missing) problems.push(`${folder}: import "${specifier}" is neither built in, provided by pi, nor in dependencies`);
}

function installInstructions(manifest) {
	const version = manifest.version;
	const remove = [...manifest.extensions.map((extension) => extension.folder), ...LEGACY_SINGLE_FILES];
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

根目录另有 \`manifest.json\`（版本与验证信息）、\`THIRD_PARTY_LICENSES.md\`（第三方许可声明）和本文件。

## 安装（Windows 11）

1. 确认版本：\`pi --version\` 应为 ${manifest.pi.version}。
2. 清理旧版布局（只删存在的项；旧的散文件与同名目录会注册相同工具，pi 会拒绝加载其中一个）：

\`\`\`powershell
$ext = "$env:USERPROFILE\\.pi\\agent\\extensions"
foreach ($name in @(
${powershellList}
)) { if (Test-Path "$ext\\$name") { Remove-Item -Recurse -Force "$ext\\$name" } }
\`\`\`

3. 解压到扩展目录（任选其一）：

\`\`\`powershell
New-Item -ItemType Directory -Force $ext | Out-Null
tar -xzf pi-extensions-${version}.tar.gz -C $ext          # Windows 11 自带 tar
# 或
Expand-Archive -Path pi-extensions-${version}.zip -DestinationPath $ext
\`\`\`

4. 校验（可选）：\`Get-FileHash pi-extensions-${version}.zip -Algorithm SHA256\` 与同名 \`.sha256\` 文件比对。
5. 重启 pi。启动时不应出现 \`Failed to load extension\` 提示；\`/todos\`、\`/batch\`、\`/commit\`、\`/diff\`、\`/review\`、\`/recap\`、\`/init\`、\`/schedule-prompt\` 可用。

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

function describePiSource(source) {
	if (source === "explicit") return "--pi";
	if (source === "installed-release") return "the installed pi release";
	return "the npm package in node_modules";
}

/** Repo-relative when inside the repository, absolute otherwise. */
function displayPath(path) {
	const rel = relative(repoRoot, path);
	return rel.startsWith("..") ? path : rel;
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function countFiles(dir) {
	let count = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) count += entry.isDirectory() ? countFiles(join(dir, entry.name)) : 1;
	return count;
}

function run(command, commandArgs, options = {}) {
	const result = spawnSync(command, commandArgs, { stdio: "inherit", ...options });
	if (result.error) fail(`${command} is not available: ${result.error.message}`);
	if (result.status !== 0) fail(`${command} exited with ${result.status}`);
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function formatSize(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
