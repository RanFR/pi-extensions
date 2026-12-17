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
 * commands as the <name>/ folder, and pi then refuses to load one of the two. The same goes
 * for an entry under a folder's former name (pi-batch-runner, pi-schedule-prompt) when it is
 * a link into this repository; anything else under a former name cannot be told from
 * somebody else's extension and is reported instead.
 *
 * --unlink removes the symlinks that point into this repository, under the current names
 * and the former ones. Backups made by an earlier link stay in <agentDir>/extensions-backup/
 * until you delete them.
 *
 * The agent directory defaults to PI_CODING_AGENT_DIR or ~/.pi/agent, the same rule pi uses.
 */
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { defaultAgentDir, repoRoot } from "./lib/pi-package.mjs";

const args = process.argv.slice(2);
const options = { agentDir: defaultAgentDir(), dryRun: false, unlink: false };
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--agent-dir") options.agentDir = /** @type {string} */ (args[++i]);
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

/**
 * Folders that were renamed, new name -> former name. Whatever an agent directory holds
 * under the former name registers the same tools and commands as the renamed folder.
 */
const FORMER_NAMES = new Map([
	["batch-runner", "pi-batch-runner"],
	["schedule-prompt", "pi-schedule-prompt"],
]);

/** Where an agent directory holds `extension` under its former name, when it had one. @param {string} extension */
function formerLink(extension) {
	const former = FORMER_NAMES.get(extension);
	return former === undefined ? undefined : join(extensionsDir, former);
}

/**
 * Whether `path` is a symlink, a dangling one included, whose target lies inside this
 * repository's extensions/. The link itself is read, not its target: one made before a
 * folder was renamed still points at a path under extensions/, and is still ours.
 * @param {string} path
 */
function isLinkIntoRepository(path) {
	try {
		if (!lstatSync(path).isSymbolicLink()) return false;
		let target = readlinkSync(path);
		// The target of a junction can come back with the verbatim prefix (`\\?\C:\...`).
		if (target.startsWith("\\\\?\\")) target = target.slice(4);
		const resolved = resolve(dirname(path), target);
		return process.platform === "win32"
			? resolved.toLowerCase().startsWith(`${sourceRoot}${sep}`.toLowerCase())
			: resolved.startsWith(`${sourceRoot}${sep}`);
	} catch {
		return false;
	}
}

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
		const former = formerLink(name);
		if (former && isLinkIntoRepository(former)) run(`unlink  ${former}`, () => unlinkSync(former));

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

		// The folder under its former name does the same. Ours is a link into this repository.
		const former = formerLink(name);
		if (former && lstatSync(former, { throwIfNoEntry: false })) {
			if (isLinkIntoRepository(former)) backup(former);
			else
				actions.push(
					`notice  ${former}  (not a link into this repository, but it registers the same tools and commands as ${name}/ — remove it by hand)`,
				);
		}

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
