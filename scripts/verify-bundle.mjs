#!/usr/bin/env node
// @ts-check
/**
 * Load a staged bundle the way the offline machine will: through pi's real extension loader.
 *
 *   node scripts/verify-bundle.mjs <bundle-dir> [--pi <package-dir>] [--keep]
 *   npm run verify            (dist/stage left by `npm run pack -- --keep-stage`)
 *
 * <bundle-dir> holds one folder per extension (dist/stage, or an extracted archive).
 *
 * 1. Every folder is copied into <scratch>/agent/extensions/ under the OS temp dir, so a
 *    dependency missing from the bundle cannot be found by walking up into this repository.
 * 2. pi is imported from --pi, else from the installed release, else from node_modules
 *    (see scripts/lib/pi-package.mjs). DefaultResourceLoader then discovers and loads
 *    everything exactly as pi does at startup.
 * 3. Asserts: no load errors, no warnings, the bundle's folders are exactly the ones in
 *    EXPECTED, each extension registers exactly the tools and commands listed for it, and
 *    no extension command shadows a pi built-in. A new extension therefore fails
 *    verification until it is added here.
 *
 * Nothing touches the real ~/.pi/agent. No model, no network.
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isExtensionEntry, locatePiPackage, repoRoot } from "./lib/pi-package.mjs";

/**
 * Tools and commands each extension must register. Keep in sync when an extension changes
 * its surface; the point of the list is that a rename does not ship unnoticed.
 */
const EXPECTED = {
	"ask-user-question": { tools: ["ask_user_question"], commands: [] },
	"codex-tools": { tools: [], commands: ["diff", "init", "recap", "review"] },
	commit: { tools: [], commands: ["commit"] },
	"compaction-progress": { tools: [], commands: ["compact-progress"] },
	"batch-runner": { tools: [], commands: ["batch"] },
	handoff: { tools: [], commands: ["handoff"] },
	"plan-mode": { tools: [], commands: ["plan", "steps"] },
	"prompt-loop": { tools: [], commands: ["loop"] },
	"session-clear": { tools: [], commands: ["clear"] },
	"session-name": { tools: [], commands: ["session-name"] },
	"schedule-prompt": { tools: ["schedule_prompt"], commands: ["schedule-prompt"] },
	"shell-timeout": { tools: [], commands: [] },
	todo: { tools: ["todo"], commands: ["todos"] },
};

/**
 * Slash commands pi itself answers, from BUILTIN_SLASH_COMMANDS in
 * packages/coding-agent/src/core/slash-commands.ts (pi 1.10.0; refresh when bumping the
 * devDependency). An extension command with one of these names is never reached.
 */
const PI_BUILT_IN_COMMANDS = [
	"settings",
	"model",
	"tree",
	"thinking",
	"scoped-models",
	"export",
	"import",
	"share",
	"bug",
	"copy",
	"name",
	"session",
	"changelog",
	"hotkeys",
	"fork",
	"clone",
	"trust",
	"login",
	"logout",
	"new",
	"compact",
	"resume",
	"reload",
	"quit",
];

const args = process.argv.slice(2);
/** @type {string[]} */
const positional = [];
/** @type {{ keep: boolean, pi?: string }} */
const options = { keep: false, pi: undefined };
for (let i = 0; i < args.length; i++) {
	const arg = /** @type {string} */ (args[i]);
	if (arg === "--keep") options.keep = true;
	else if (arg === "--pi") options.pi = args[++i];
	else if (arg === "-h" || arg === "--help") {
		console.log("usage: node scripts/verify-bundle.mjs <bundle-dir> [--pi <package-dir>] [--keep]");
		process.exit(0);
	} else if (arg.startsWith("-")) {
		console.error(`unknown option: ${arg}`);
		process.exit(2);
	} else positional.push(arg);
}
if (positional.length > 1 || (args.includes("--pi") && !options.pi)) {
	console.error("usage: node scripts/verify-bundle.mjs <bundle-dir> [--pi <package-dir>] [--keep]");
	process.exit(2);
}
const bundleDir = positional[0] ?? join(repoRoot, "dist", "stage");

/** @type {string[]} */
const failures = [];
/** @param {unknown} condition @param {string} message */
const check = (condition, message) => {
	if (!condition) failures.push(message);
};
/** @param {string[]} actual @param {string[]} expected */
const sameSet = (actual, expected) => [...actual].sort().join(" ") === [...expected].sort().join(" ");
/** @param {string[]} values */
const quote = (values) => `[${[...values].sort().join(", ")}]`;
/** @param {string} path */
const realpath = (path) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const scratch = mkdtempSync(join(tmpdir(), "pi-extensions-verify-"));
let piVersion = "?";
try {
	// Resolved first: the agent directory is redirected to the scratch tree below, and the
	// installed release is looked up through the real one.
	const pi = locatePiPackage(options.pi);
	piVersion = pi.version;

	// 1. Install like the offline user does: every folder goes under <agent>/extensions/.
	const folders = readdirSync(bundleDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
	if (folders.length === 0) {
		throw new Error(`nothing staged in ${bundleDir}; run \`npm run pack -- --keep-stage\` first`);
	}
	const agentDir = join(scratch, "agent");
	const cwd = join(scratch, "project");
	const extensionsDir = join(agentDir, "extensions");
	mkdirSync(extensionsDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	for (const folder of folders) cpSync(join(bundleDir, folder), join(extensionsDir, folder), { recursive: true });

	const unexpected = folders.filter((name) => !(name in EXPECTED));
	const missing = Object.keys(EXPECTED).filter((name) => !folders.includes(name));
	check(unexpected.length === 0, `bundle folders without an EXPECTED entry (add them in scripts/verify-bundle.mjs): ${unexpected.join(", ")}`);
	check(missing.length === 0, `extensions missing from the bundle: ${missing.join(", ")}`);

	// 2. Load through pi's real loader. The agent directory must be set before pi is imported.
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const mod = await import(pathToFileURL(join(pi.dir, pi.entry)).href);
	const settingsManager = mod.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const loader = new mod.DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	console.log(`pi ${pi.version} (${pi.source}: ${pi.dir})`);
	console.log(
		`bundle ${bundleDir}: ${folders.length} folders, ${loaded.extensions.length} loaded, ${loaded.errors.length} errors, ${loaded.warnings.length} warnings`,
	);
	for (const error of loaded.errors) check(false, `load error for ${error.path}: ${error.error}`);
	for (const warning of loaded.warnings) check(false, `warning for ${warning.path}: ${warning.warning}`);

	// 3. Every expected extension is discovered and registers exactly its surface.
	for (const [name, expected] of Object.entries(EXPECTED)) {
		const manifest = JSON.parse(readFileSync(join(extensionsDir, name, "package.json"), "utf8"));
		const entry = manifest.pi?.extensions?.[0];
		check(typeof entry === "string", `${name}: package.json has no pi.extensions entry`);
		if (typeof entry !== "string") continue;
		// The suffix carries a `/` on every platform; isExtensionEntry compares segments.
		const extension = loaded.extensions.find(
			(/** @type {{ resolvedPath?: unknown }} */ candidate) =>
				typeof candidate.resolvedPath === "string" && isExtensionEntry(realpath(candidate.resolvedPath), name, entry),
		);
		check(extension, `${name}: not discovered (expected the entry ${entry} under its folder)`);
		if (!extension) continue;
		const tools = [...extension.tools.keys()];
		const commands = [...extension.commands.keys()];
		check(sameSet(tools, expected.tools), `${name}: tools ${quote(tools)} != expected ${quote(expected.tools)}`);
		check(sameSet(commands, expected.commands), `${name}: commands ${quote(commands)} != expected ${quote(expected.commands)}`);
		for (const command of commands) {
			check(!PI_BUILT_IN_COMMANDS.includes(command), `${name}: command /${command} shadows a pi built-in`);
		}
		console.log(`  ${name.padEnd(20)} tools=${quote(tools)} commands=${quote(commands)}`);
	}
} catch (error) {
	check(false, error instanceof Error ? (error.stack ?? error.message) : String(error));
}

if (failures.length > 0) {
	console.error(`\nFAILED (${failures.length}):`);
	for (const failure of failures) console.error(`  - ${failure}`);
	if (options.keep) console.error(`scratch kept: ${scratch}`);
	else rmSync(scratch, { recursive: true, force: true });
	process.exit(1);
}
console.log(`\nOK: the bundle loads cleanly in pi ${piVersion}.`);
if (options.keep) console.log(`scratch kept: ${scratch}`);
else rmSync(scratch, { recursive: true, force: true });
