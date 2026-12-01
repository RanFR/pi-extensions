// @ts-check
/**
 * Where to import @earendil-works/pi-coding-agent from when verifying a bundle.
 *
 * Preference order:
 * 1. An explicit package directory (--pi).
 * 2. The managed release pi itself runs on this machine:
 *    <agentDir>/install/releases/<current-version>/node_modules/@earendil-works/pi-coding-agent.
 *    This is the runtime the extensions will actually meet, including its bundled module
 *    mapping, so it is the best local check before shipping.
 * 3. The copy in this repository's node_modules (same version as the devDependency).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Default agent directory, by the same rule pi uses (PI_CODING_AGENT_DIR or ~/.pi/agent). */
export function defaultAgentDir() {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/**
 * Whether `resolvedPath` is the entry file pi discovered for the extension installed as
 * `<extensionsDir>/<name>/`. Compared on `/`-separated segments: pi builds the path with
 * path.resolve, so on Windows it comes with backslashes.
 * @param {string} resolvedPath
 * @param {string} name Extension folder name.
 * @param {string} entry The `pi.extensions` entry of the extension's package.json.
 */
export function isExtensionEntry(resolvedPath, name, entry) {
	const suffix = `/${name}/${entry.replace(/^\.\//, "")}`;
	return resolvedPath.split("\\").join("/").endsWith(suffix);
}

/**
 * Locate the pi package directory.
 * @param {string | undefined} explicit A directory given with `--pi`, if any.
 * @returns {{ dir: string, version: string, source: "explicit" | "installed-release" | "node_modules", entry: string }}
 */
export function locatePiPackage(explicit) {
	if (explicit) {
		const dir = resolve(explicit);
		if (!existsSync(join(dir, "package.json"))) {
			throw new Error(`--pi: no package.json in ${dir}`);
		}
		return describe(dir, "explicit");
	}

	const agentDir = resolve(defaultAgentDir());
	const currentVersionFile = join(agentDir, "install", "current-version");
	if (existsSync(currentVersionFile)) {
		const version = readFileSync(currentVersionFile, "utf8").trim();
		const dir = join(agentDir, "install", "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
		if (existsSync(join(dir, "package.json"))) {
			return describe(dir, "installed-release");
		}
	}

	const dir = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent");
	if (!existsSync(join(dir, "package.json"))) {
		throw new Error("pi package not found: run npm install, or pass --pi <package-dir>");
	}
	return describe(dir, "node_modules");
}

/** @param {string} dir @param {"explicit" | "installed-release" | "node_modules"} source */
function describe(dir, source) {
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	const exported = manifest.exports?.["."];
	const entry = typeof exported === "string" ? exported : (exported?.import ?? exported?.default ?? manifest.main);
	if (typeof entry !== "string") {
		throw new Error(`cannot determine the entry file of the pi package in ${dir}`);
	}
	return { dir, version: manifest.version, source, entry };
}
