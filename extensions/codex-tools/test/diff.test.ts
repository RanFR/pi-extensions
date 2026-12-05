/**
 * /diff: the three ways the diff leaves the command — the TUI viewer, stdout in
 * print mode, a patch file elsewhere — against a git that answers from a script,
 * so that the size of the diff is the test's decision.
 */

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost, lastNotice, notARespository, type GitScript, type HostOptions } from "./fake-host.ts";
import { registerDiffCommand } from "../src/commands/diff.ts";

/** The viewer's limit in diff.ts: the one place a diff may be cut. */
const VIEWER_CAP = 2_000_000;

/** A repository whose working-tree diff is `diff`, with no untracked files. */
function workingTree(diff: string): GitScript {
	return (args) => {
		if (args.includes("--is-inside-work-tree")) return { stdout: "true\n" };
		if (args[0] === "diff") return { stdout: diff };
		if (args[0] === "ls-files") return { stdout: "" };
		return { code: 128, stderr: `unexpected git call: ${args.join(" ")}` };
	};
}

async function setup(git: GitScript, mode: HostOptions["mode"] = "tui") {
	const { pi, host } = createHost({ git, mode });
	registerDiffCommand(pi);
	return host;
}

/** Runs the command until the viewer is open; the caller closes it with `finish()`. */
async function openViewer(host: Awaited<ReturnType<typeof setup>>) {
	const run = host.command.handler("", host.ctx);
	await vi.waitFor(() => expect(host.overlays).toHaveLength(1));
	return { viewer: host.overlays[0]!, finish: () => host.closeOverlay(), run };
}

const openDirs: string[] = [];
afterEach(() => {
	for (const dir of openDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("/diff", () => {
	it("shows the working-tree diff in the viewer and clears its status afterwards", async () => {
		const diff = "diff --git a/a.txt b/a.txt\n+++ b/a.txt\n+hello\n";
		const host = await setup(workingTree(diff));
		const { viewer, finish, run } = await openViewer(host);
		expect(host.statuses).toEqual([
			["diff", "Computing diff..."],
			["diff", undefined],
		]);
		expect(viewer.render(80).join("\n")).toContain("+hello");
		finish();
		await run;
		expect(host.overlays).toHaveLength(0);
	});

	it("cuts an oversized diff for the viewer only, and says so at the end of the text", async () => {
		const diff = `diff --git a/big.txt b/big.txt\n+++ b/big.txt\n+${"x".repeat(VIEWER_CAP + 10_000)}`;
		const host = await setup(workingTree(diff));
		const { viewer, run } = await openViewer(host);
		// Shift+G jumps to the end, where the notice sits.
		viewer.handleInput!("G");
		const rendered = viewer.render(80).join("\n");
		expect(rendered).toContain("... diff truncated at 2000000 characters");
		expect(rendered).not.toContain("x".repeat(VIEWER_CAP));
		viewer.handleInput!("q");
		await run;
	});

	it("print mode writes the complete diff to stdout, however large", async () => {
		// Regression: the viewer's limit used to be applied before the mode was
		// known, so a script piping `pi -p "/diff"` got a shortened diff.
		const diff = `+++ b/big.txt\n+${"x".repeat(VIEWER_CAP + 10_000)}`;
		const host = await setup(workingTree(diff), "print");
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		/** mockRestore() also clears the call log, so take it first. */
		let calls: unknown[][] = [];
		try {
			await host.command.handler("", host.ctx);
			calls = [...write.mock.calls];
		} finally {
			write.mockRestore();
		}
		expect(calls).toEqual([[`${diff}\n`]]);
	});

	it("outside the TUI and print mode, the complete diff goes to a patch file and its path is reported", async () => {
		// Regression: the patch file was cut too, with a line of prose in it that
		// made it unusable as a patch.
		const dir = fs.mkdtempSync(join(tmpdir(), "pi-diff-test-"));
		/** Directories /diff created under the redirected temp dir. */
		const patchDirs = () =>
			fs
				.readdirSync(dir)
				.filter((name) => name.startsWith("pi-diff-"))
				.map((name) => join(dir, name));
		openDirs.push(dir);
		const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
		process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
		try {
			const diff = `+++ b/big.txt\n+${"x".repeat(VIEWER_CAP + 10_000)}`;
			const host = await setup(workingTree(diff), "rpc");
			await host.command.handler("", host.ctx);

			expect(patchDirs()).toHaveLength(1);
			const path = join(patchDirs()[0]!, "diff.patch");
			expect(fs.readFileSync(path, "utf8")).toBe(diff);
			expect(lastNotice(host)).toEqual({ message: `Diff written to ${path}`, type: "info" });
			expect(host.overlays).toHaveLength(0);
			if (process.platform !== "win32") {
				// The diff holds whatever the working tree holds, untracked secrets included:
				// a directory of its own, open to the user only.
				expect(fs.statSync(patchDirs()[0]!).mode & 0o077).toBe(0);
				expect(fs.statSync(path).mode & 0o077).toBe(0);
			}
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	it("names an untracked file that could not be shown, instead of dropping it", async () => {
		const git: GitScript = (args) => {
			if (args.includes("--is-inside-work-tree")) return { stdout: "true\n" };
			if (args[0] === "diff" && args[1] === "HEAD") return { stdout: "diff --git a/a.txt b/a.txt\n+hello\n" };
			if (args[0] === "ls-files") return { stdout: "unreadable.bin\n" };
			return { code: 2, stderr: "error: cannot read unreadable.bin" };
		};
		const host = await setup(git);
		const { viewer, finish, run } = await openViewer(host);
		expect(viewer.render(80).join("\n")).toContain("+hello");
		finish();
		await run;
		expect(host.notices.at(-1)).toEqual({
			message: "/diff — could not show the untracked file unreadable.bin: error: cannot read unreadable.bin",
			type: "warning",
		});
	});

	it("print mode keeps the warning off stdout, which stays the exact diff", async () => {
		const git: GitScript = (args) => {
			if (args.includes("--is-inside-work-tree")) return { stdout: "true\n" };
			if (args[0] === "diff" && args[1] === "HEAD") return { stdout: "+hello" };
			if (args[0] === "ls-files") return { stdout: "unreadable.bin\n" };
			return { code: 2, stderr: "error: cannot read unreadable.bin" };
		};
		const host = await setup(git, "print");
		const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		// vitest routes console.* through its own logger, so the call is what proves "not on stdout".
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await host.command.handler("", host.ctx);
			expect(out.mock.calls).toEqual([["+hello\n"]]);
			expect(err.mock.calls.flat().join("")).toContain("could not show the untracked file unreadable.bin");
		} finally {
			out.mockRestore();
			err.mockRestore();
		}
	});

	it("keeps one patch file per process: the next /diff removes the previous one", async () => {
		const dir = fs.mkdtempSync(join(tmpdir(), "pi-diff-test-"));
		openDirs.push(dir);
		const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
		process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
		const notices: string[] = [];
		try {
			for (const text of ["first", "second"]) {
				const host = await setup(workingTree(`+${text}\n`), "rpc");
				await host.command.handler("", host.ctx);
				notices.push(lastNotice(host).message);
			}
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
		const first = notices[0]!.replace(/^Diff written to /, "");
		const second = notices[1]!.replace(/^Diff written to /, "");
		expect(fs.existsSync(first)).toBe(false);
		expect(fs.readFileSync(second, "utf8")).toBe("+second\n");
		expect(fs.readdirSync(dir)).toHaveLength(1);
	});

	it("no changes: says so and opens nothing", async () => {
		const host = await setup(workingTree(""));
		await host.command.handler("", host.ctx);
		expect(lastNotice(host)).toEqual({ message: "No changes detected", type: "info" });
		expect(host.overlays).toHaveLength(0);
		expect(host.statuses.at(-1)).toEqual(["diff", undefined]);
	});

	it("outside a repository: reports it and opens nothing", async () => {
		const host = await setup(notARespository);
		await host.command.handler("", host.ctx);
		expect(lastNotice(host)).toEqual({ message: "/diff — not inside a git repository", type: "error" });
		expect(host.overlays).toHaveLength(0);
	});
});
