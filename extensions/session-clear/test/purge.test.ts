import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionHeader } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DiscardResult, discardSessionFile, keepName, PURGE_FLAG, purgedSessionLines } from "../src/purge.ts";

const HEADER: SessionHeader = {
	type: "session",
	version: 3,
	id: "0199a0b0-0000-7000-8000-000000000000",
	timestamp: "2026-01-01T00:00:00.000Z",
	cwd: "/project",
};

/** A session manager as `setup` hands it out, with a file it has not written to yet. */
function newSession(file: string | undefined) {
	return {
		getSessionFile: () => file,
		getHeader: () => (file ? HEADER : null),
		setSessionFile: vi.fn(),
		appendSessionInfo: vi.fn(),
	};
}

/** The lines of a session file, parsed. */
const linesOf = (content: string) =>
	content
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);

describe("the file a purged session starts from", () => {
	it("is asked for by --purge", () => {
		expect(PURGE_FLAG).toBe("--purge");
	});

	it("is the header alone for a session without a name", () => {
		const content = purgedSessionLines(HEADER);
		expect(content.endsWith("\n")).toBe(true);
		expect(linesOf(content)).toEqual([HEADER]);
	});

	it("is the header and a first entry naming the session", () => {
		const [header, name] = linesOf(purgedSessionLines(HEADER, "A named session"));
		expect(header).toEqual(HEADER);
		expect(name).toMatchObject({ type: "session_info", parentId: null, name: "A named session" });
		expect(name?.id).toMatch(/^[0-9a-f]{8}$/);
		expect(typeof name?.timestamp === "string" && Number.isNaN(Date.parse(name.timestamp))).toBe(false);
	});

	it("cleans the name up as pi does, and goes without one that is blank", () => {
		const [, named] = linesOf(purgedSessionLines(HEADER, "  Two\nlines  "));
		expect(named).toMatchObject({ name: "Two lines" });
		expect(purgedSessionLines(HEADER, " \n ")).toBe(purgedSessionLines(HEADER));
	});
});

describe("keeping the name of a purged session", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "session-clear-purge-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("is written to the file of the new session, which the manager is pointed at afterwards", () => {
		// The folder is pi's to create: a session that never wrote a file has no folder yet.
		const file = join(dir, "sessions", "2026-01-01T00-00-00-000Z_abc.jsonl");
		const sm = newSession(file);

		expect(keepName(sm, "A named session")).toBe("file");

		expect(sm.appendSessionInfo).not.toHaveBeenCalled();
		expect(sm.setSessionFile).toHaveBeenCalledExactlyOnceWith(file);
		const [header, name] = linesOf(readFileSync(file, "utf8"));
		expect(header).toEqual(HEADER);
		expect(name).toMatchObject({ type: "session_info", name: "A named session" });
	});

	it("stays in memory for a session without a file", () => {
		const sm = newSession(undefined);
		expect(keepName(sm, "A named session")).toBe("memory");
		expect(sm.appendSessionInfo).toHaveBeenCalledExactlyOnceWith("A named session");
		expect(sm.setSessionFile).not.toHaveBeenCalled();
	});

	it("leaves a file that is there already alone", () => {
		const file = join(dir, "taken.jsonl");
		writeFileSync(file, "not ours\n");
		const sm = newSession(file);
		expect(() => keepName(sm, "A named session")).toThrow();
		expect(sm.setSessionFile).not.toHaveBeenCalled();
		expect(readFileSync(file, "utf8")).toBe("not ours\n");
	});

	it("is not announced to the manager where the file cannot be written", () => {
		// No folder can be made where a file is: nothing lands, and the manager is told nothing.
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "");
		const sm = newSession(join(blocker, "abc.jsonl"));
		expect(() => keepName(sm, "A named session")).toThrow();
		expect(sm.setSessionFile).not.toHaveBeenCalled();
		expect(readdirSync(dir)).toEqual(["blocker"]);
	});
});

describe("getting rid of the earlier session file", () => {
	let dir: string;
	let file: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "session-clear-discard-"));
		file = join(dir, "old.jsonl");
		writeFileSync(file, "the earlier session\n");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("is the trash's doing where the trash command takes the file", async () => {
		const result = await discardSessionFile(file, async (path) => {
			rmSync(path);
			return 0;
		});
		expect(result).toEqual({ outcome: "trash" });
		expect(existsSync(file)).toBe(false);
	});

	it("is a plain delete where there is no trash command", async () => {
		const result = await discardSessionFile(file, async () => undefined);
		expect(result).toEqual({ outcome: "deleted" });
		expect(existsSync(file)).toBe(false);
	});

	it("is a plain delete too where the trash command refuses", async () => {
		const result = await discardSessionFile(file, async () => 1);
		expect(result).toEqual({ outcome: "deleted" });
		expect(existsSync(file)).toBe(false);
	});

	it("is reported where the file cannot be deleted", async () => {
		// A folder cannot be unlinked: it stands in for a file the process has no right to remove.
		const folder = join(dir, "folder");
		mkdirSync(folder);
		const result: DiscardResult = await discardSessionFile(folder, async () => undefined);
		expect(result.outcome).toBe("kept");
		expect(result.error).toBeTruthy();
		expect(existsSync(folder)).toBe(true);
	});
});
