/**
 * scripts/link.mjs, run for real against throwaway agent directories: `npm run link` is
 * how the extensions reach ~/.pi/agent/extensions/, and a folder that was renamed must
 * not leave its old link behind — under the old name it registers the same tools and
 * commands as the new one, and pi then refuses to load one of the two.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = join(repoRoot, "extensions");
/** The extensions link.mjs links, in the order it lists them. */
const extensions = readdirSync(sourceRoot)
	.filter((name) => existsSync(join(sourceRoot, name, "package.json")))
	.sort();

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** An agent directory with an empty extensions/. */
function agentDirectory(): string {
	const root = mkdtempSync(join(tmpdir(), "link-test-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	return agentDir;
}

/** A directory link every platform this repository builds on lets a plain user create. */
function linkDirectory(target: string, path: string) {
	symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

/** What `node scripts/link.mjs --agent-dir <agentDir> <args>` said. */
function link(agentDir: string, ...args: string[]): { status: number | null; output: string } {
	const run = spawnSync(process.execPath, [join(repoRoot, "scripts", "link.mjs"), "--agent-dir", agentDir, ...args], {
		encoding: "utf8",
	});
	return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("npm run link", () => {
	it("links every extension, and moves a link into this repository under a former folder name out of the way", () => {
		const agentDir = agentDirectory();
		const extensionsDir = join(agentDir, "extensions");
		linkDirectory(join(sourceRoot, "batch-runner"), join(extensionsDir, "pi-batch-runner"));

		const run = link(agentDir);
		expect(run.status).toBe(0);
		expect(run.output).toContain(`backup  ${join(extensionsDir, "pi-batch-runner")} -> `);

		expect(existsSync(join(extensionsDir, "pi-batch-runner"))).toBe(false);
		for (const name of extensions) {
			expect(realpathSync(join(extensionsDir, name)), name).toBe(realpathSync(join(sourceRoot, name)));
		}
		// Nothing was deleted: the old link sits in the backup.
		const backups = join(agentDir, "extensions-backup");
		const stamps = readdirSync(backups);
		expect(stamps).toHaveLength(1);
		expect(readdirSync(join(backups, stamps[0]!))).toEqual(["pi-batch-runner"]);
	});

	it("leaves alone what sits under a former name without being a link into this repository, and says so", () => {
		const agentDir = agentDirectory();
		const extensionsDir = join(agentDir, "extensions");
		// Somebody else's extension of that name, installed as a copy.
		mkdirSync(join(extensionsDir, "pi-schedule-prompt"));
		writeFileSync(join(extensionsDir, "pi-schedule-prompt", "package.json"), '{"name":"somebody-elses"}');

		const run = link(agentDir);
		expect(run.status).toBe(0);
		expect(run.output).toContain(`notice  ${join(extensionsDir, "pi-schedule-prompt")}`);
		expect(existsSync(join(extensionsDir, "pi-schedule-prompt", "package.json"))).toBe(true);
		expect(existsSync(join(agentDir, "extensions-backup"))).toBe(false);
	});

	it("--unlink removes the links into this repository under the former names as well", () => {
		const agentDir = agentDirectory();
		const extensionsDir = join(agentDir, "extensions");
		expect(link(agentDir).status).toBe(0);
		linkDirectory(join(sourceRoot, "schedule-prompt"), join(extensionsDir, "pi-schedule-prompt"));

		expect(link(agentDir, "--unlink").status).toBe(0);
		expect(readdirSync(extensionsDir)).toEqual([]);
	});
});
