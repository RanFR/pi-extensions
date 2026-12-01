#!/usr/bin/env node
// @ts-check
/**
 * Link the extensions of this repository into a pi agent directory for development.
 *
 *   npm run link     [--agent-dir <dir>] [--dry-run]
 *   npm run unlink   [--agent-dir <dir>]
 *
 * link (default): for every folder under extensions/ that has a package.json, make
 * <agentDir>/extensions/<name> a symlink to that folder. pi follows symlinks when it
 * discovers extensions, so edits show up on /reload without copying anything.
 *
 * Nothing is deleted. An older copy or a symlink to somewhere else that already sits at
 * the target path is moved to <agentDir>/extensions-backup/<stamp>/. A top-level
 * extensions/<name>.ts file is moved there as well: it would register the same tools and
 * commands as the <name>/ folder, and pi then refuses to load one of the two.
 *
 * --unlink removes the symlinks that point into this repository. Backups made by an earlier
 * link stay in <agentDir>/extensions-backup/ until you delete them.
 *
 * The agent directory defaults to PI_CODING_AGENT_DIR or ~/.pi/agent, the same rule pi uses.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultAgentDir, repoRoot } from "./lib/pi-package.mjs";

const args = process.argv.slice(2);
const options = { agentDir: defaultAgentDir(), dryRun: false, unlink: false };
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--agent-dir") options.agentDir = args[++i];
	else if (arg === "--dry-run") options.dryRun = true;
	else if (arg === "--unlink") options.unlink = true;
	else if (arg === "-h" || arg === "--help") {
		console.log("usage: node scripts/link.mjs [--agent-dir <dir>] [--dry-run] [--unlink]");
		process.exit(0);
	} else {
		console.error(`unknown option: ${arg}`);
		process.exit(2);
	}
}
if (!options.agentDir) {
	console.error("--agent-dir needs a value");
	process.exit(2);
}

const agentDir = resolve(options.agentDir);
const extensionsDir = join(agentDir, "extensions");
const sourceRoot = join(repoRoot, "extensions");

/** Extension folders of this repository, in discovery order. */
const extensions = readdirSync(sourceRoot, { withFileTypes: true })
	.filter((entry) => entry.isDirectory() && existsSync(join(sourceRoot, entry.name, "package.json")))
	.map((entry) => entry.name)
	.sort();
if (extensions.length === 0) {
	console.error(`no extension folders with a package.json under ${sourceRoot}`);
	process.exit(1);
}

/** @type {string[]} */
const actions = [];
/** @param {string} label @param {() => void} action */
const run = (label, action) => {
	actions.push(label);
	if (!options.dryRun) action();
};

if (options.unlink) {
	for (const name of extensions) {
		const link = join(extensionsDir, name);
		if (!existsSync(link)) continue;
		if (lstatSync(link).isSymbolicLink() && resolveTarget(link) === join(sourceRoot, name)) {
			run(`unlink  ${link}`, () => unlinkSync(link));
		} else {
			actions.push(`keep    ${link}  (not a symlink into this repository)`);
		}
	}
} else {
	run(`mkdir   ${extensionsDir}`, () => mkdirSync(extensionsDir, { recursive: true }));
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupDir = join(agentDir, "extensions-backup", stamp);
	/** @param {string} path */
	const backup = (path) => {
		const target = join(backupDir, path.slice(extensionsDir.length + 1).replaceAll("/", "__"));
		run(`backup  ${path} -> ${target}`, () => {
			mkdirSync(backupDir, { recursive: true });
			try {
				renameSync(path, target);
			} catch (error) {
				if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EXDEV") throw error;
				// Different filesystem: copy, then remove the original.
				mkdirSync(dirname(target), { recursive: true });
				cpSync(path, target, { recursive: true });
				rmSync(path, { recursive: true, force: true });
			}
		});
	};

	for (const name of extensions) {
		const source = join(sourceRoot, name);
		const link = join(extensionsDir, name);
		// The former single-file layout of the same extension double-registers its tools.
		const legacyFile = `${link}.ts`;
		if (existsSync(legacyFile)) backup(legacyFile);

		if (existsSync(link)) {
			const stat = lstatSync(link);
			if (stat.isSymbolicLink() && resolveTarget(link) === source) {
				actions.push(`ok      ${link} -> ${source}`);
				continue;
			}
			backup(link);
		}
		const type = process.platform === "win32" ? "junction" : "dir";
		run(`link    ${link} -> ${source}`, () => symlinkSync(source, link, type));
	}
}

for (const line of actions) console.log(line);
const dry = options.dryRun ? " (dry run, nothing changed)" : "";
console.log(`\n${actions.length} action(s)${dry}. ${extensions.length} extension(s): ${extensions.join(", ")}`);
if (!options.dryRun && !options.unlink) {
	const backups = join(agentDir, "extensions-backup");
	if (actions.some((line) => line.startsWith("backup"))) console.log(`Previous copies were moved to ${backups}`);
	console.log("Restart pi or run /reload to load the linked extensions.");
}

/** realpath of a symlink target, or "" when it cannot be read. @param {string} link */
function resolveTarget(link) {
	try {
		return realpathSync(link);
	} catch {
		return "";
	}
}
