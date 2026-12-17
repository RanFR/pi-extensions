import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { files } from "../src/files.ts";

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "command-kit-files-"));
	writeFileSync(join(dir, "tasks.md"), "");
	writeFileSync(join(dir, "my tasks.md"), "");
	writeFileSync(join(dir, "notes.txt"), "");
	writeFileSync(join(dir, "README.MD"), "");
	mkdirSync(join(dir, "sub"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("files", () => {
	it("suggests the files of the directory, sorted, and no folder", async () => {
		expect(await files(() => dir)({ prefix: "" })).toEqual([
			{ value: '"my tasks.md"', label: "my tasks.md" },
			{ value: "notes.txt", label: "notes.txt" },
			{ value: "README.MD", label: "README.MD" },
			{ value: "tasks.md", label: "tasks.md" },
		]);
	});

	it("leaves out what does not start with the prefix, or does not have one of the endings", async () => {
		const manifests = files(() => dir, { extensions: [".md"] });
		expect(await manifests({ prefix: "" })).toEqual([
			{ value: '"my tasks.md"', label: "my tasks.md" },
			{ value: "README.MD", label: "README.MD" },
			{ value: "tasks.md", label: "tasks.md" },
		]);
		expect(await manifests({ prefix: "ta" })).toEqual([{ value: "tasks.md", label: "tasks.md" }]);
		expect(await manifests({ prefix: "no" })).toEqual([]);
	});

	it("suggests nothing for a directory that cannot be read", async () => {
		expect(await files(() => join(dir, "missing"))({ prefix: "" })).toEqual([]);
	});

	it("asks for the directory every time, since it may have changed", async () => {
		let current = dir;
		const completer = files(() => current);
		expect(await completer({ prefix: "ta" })).toHaveLength(1);
		current = join(dir, "sub");
		expect(await completer({ prefix: "ta" })).toEqual([]);
	});
});
