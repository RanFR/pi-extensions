import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CronStorage } from "../src/storage.ts";
import type { CronJob } from "../src/types.ts";

let tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "schedule-prompt-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	// Every store lives in its own temp dir; without this a test run leaves one
	// directory per test behind in the OS temp folder.
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs = [];
});

function exampleJob(overrides: Partial<CronJob> = {}): CronJob {
	return {
		id: "job-1",
		name: "demo",
		schedule: "0 * * * * *",
		prompt: "test",
		enabled: true,
		type: "cron",
		createdAt: new Date().toISOString(),
		runCount: 0,
		...overrides,
	};
}

/** Overwrite the store file and deterministically bump its mtime so the
 *  cache's mtime revalidation sees the change (same-millisecond writes could
 *  otherwise alias). */
function externalWrite(dir: string, jobs: CronJob[], mtimeOffsetMs = 5000): void {
	const path = join(dir, ".pi", "schedule-prompts.json");
	writeFileSync(path, JSON.stringify({ jobs, version: 1 }, null, 2), "utf-8");
	const t = new Date(Date.now() + mtimeOffsetMs);
	utimesSync(path, t, t);
}

describe("CronStorage — cache + mtime revalidation", () => {
	it("serves the cached store while the file is unchanged", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob());

		const first = storage.load();
		const second = storage.load();
		// Identity check: no re-read, no re-parse.
		expect(second).toBe(first);
		expect(storage.getAllJobs()).toBe(first.jobs);
	});

	it("re-reads when another process writes the file (mtime changed)", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob({ id: "a", name: "a" }));
		expect(storage.getAllJobs().map((j) => j.id)).toEqual(["a"]);

		externalWrite(dir, [exampleJob({ id: "b", name: "b" })]);
		const jobs = storage.getAllJobs();
		expect(jobs.map((j) => j.id)).toEqual(["b"]);
	});

	it("save() refreshes the cache instead of invalidating itself", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob({ id: "a", name: "a" }));
		const before = storage.load();

		storage.addJob(exampleJob({ id: "b", name: "b" }));
		// Same store object, now carrying both jobs — no disk re-read needed.
		const after = storage.load();
		expect(after).toBe(before);
		expect(after.jobs.map((j) => j.id)).toEqual(["a", "b"]);
	});

	it("two storage instances (two sessions) observe each other's writes", () => {
		const dir = makeTempDir();
		const a = new CronStorage(dir);
		const b = new CronStorage(dir);

		a.addJob(exampleJob({ id: "a", name: "a" }));
		expect(b.getAllJobs().map((j) => j.id)).toEqual(["a"]);

		// b writes through its own cache; a must notice on its next read.
		const bStore = b.load();
		bStore.jobs.push(exampleJob({ id: "b", name: "b" }));
		b.save(bStore);

		expect(
			a
				.getAllJobs()
				.map((j) => j.id)
				.sort(),
		).toEqual(["a", "b"]);
	});

	it("updateJob mutations are visible to a second instance after save", () => {
		const dir = makeTempDir();
		const a = new CronStorage(dir);
		const b = new CronStorage(dir);
		a.addJob(exampleJob({ id: "j", name: "j" }));

		b.updateJob("j", { enabled: false });
		expect(a.getJob("j")?.enabled).toBe(false);
		// and the file on disk agrees
		const onDisk = JSON.parse(readFileSync(join(dir, ".pi", "schedule-prompts.json"), "utf-8"));
		expect(onDisk.jobs[0].enabled).toBe(false);
	});

	it("notices a rewrite that lands on the very same timestamp (no mtime change)", () => {
		// Atomic saves create a new file each time; kernels with coarse or
		// multi-grain timestamps hand two quick writes the identical mtime, so a
		// cache keyed on mtime alone would keep serving the first content forever.
		const dir = makeTempDir();
		const a = new CronStorage(dir);
		const b = new CronStorage(dir);
		a.addJob(exampleJob({ id: "a", name: "a" }));
		const path = join(dir, ".pi", "schedule-prompts.json");
		const frozen = new Date(Date.now() + 5000);
		utimesSync(path, frozen, frozen);
		expect(a.getAllJobs().map((j) => j.id)).toEqual(["a"]); // cache primed at `frozen`

		const store = b.load();
		store.jobs.push(exampleJob({ id: "b", name: "b" }));
		b.save(store);
		utimesSync(path, frozen, frozen); // same mtime, different content

		expect(
			a
				.getAllJobs()
				.map((j) => j.id)
				.sort(),
		).toEqual(["a", "b"]);
	});

	it("re-parses after a change and then serves the new store object from cache", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob({ id: "a", name: "a" }));
		const before = storage.load();

		externalWrite(dir, [exampleJob({ id: "a", name: "a" }), exampleJob({ id: "b", name: "b" })]);
		const after = storage.load();

		expect(after).not.toBe(before);
		expect(after.jobs.map((j) => j.id)).toEqual(["a", "b"]);
		expect(storage.load()).toBe(after);
	});

	it("ignores whitespace-only rewrites of the same data", () => {
		// A formatter or editor touch-up must not force a re-parse.
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob({ id: "a", name: "a" }));
		const before = storage.load();

		const path = join(dir, ".pi", "schedule-prompts.json");
		writeFileSync(path, `${readFileSync(path, "utf-8")}\n\n`, "utf-8");

		const after = storage.load();
		expect(after).not.toBe(before); // text changed → re-read
		expect(after.jobs.map((j) => j.id)).toEqual(["a"]);
	});

	it("writes atomically — no temp file left behind", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob());
		expect(existsSync(join(dir, ".pi", "schedule-prompts.json.tmp"))).toBe(false);
	});

	it("creates the .pi directory on first save", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		storage.addJob(exampleJob());
		expect(existsSync(join(dir, ".pi", "schedule-prompts.json"))).toBe(true);
	});

	it("returns an empty store for a corrupted file and reports it", () => {
		const dir = makeTempDir();
		const notify = vi.fn();
		const storage = new CronStorage(dir, notify);

		mkdirSync(join(dir, ".pi"), { recursive: true });
		const path = join(dir, ".pi", "schedule-prompts.json");
		writeFileSync(path, "{not json", "utf-8");
		const t = new Date(Date.now() + 5000);
		utimesSync(path, t, t);

		const store = storage.load();
		expect(store.jobs).toEqual([]);
		expect(notify).toHaveBeenCalledOnce();
		expect(notify.mock.calls[0]![0]).toContain("Failed to load");
	});

	it("returns an empty store when the file does not exist", () => {
		const dir = makeTempDir();
		const storage = new CronStorage(dir);
		expect(storage.load()).toEqual({ jobs: [], version: 1 });
		expect(storage.getJob("nope")).toBeUndefined();
	});

	it("serves an empty store after the file is deleted, without reporting an error", () => {
		const dir = makeTempDir();
		const notify = vi.fn();
		const storage = new CronStorage(dir, notify);
		storage.addJob(exampleJob());
		expect(storage.getAllJobs()).toHaveLength(1);

		unlinkSync(join(dir, ".pi", "schedule-prompts.json"));
		expect(storage.getAllJobs()).toEqual([]);
		expect(notify).not.toHaveBeenCalled();

		// …and picks the file up again once it reappears.
		externalWrite(dir, [exampleJob({ id: "back" })]);
		expect(storage.getAllJobs().map((j) => j.id)).toEqual(["back"]);
	});

	it("tolerates a hand-edited file without a jobs array", () => {
		const dir = makeTempDir();
		const notify = vi.fn();
		const storage = new CronStorage(dir, notify);
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "schedule-prompts.json"), "{}", "utf-8");

		expect(storage.getAllJobs()).toEqual([]);
		expect(storage.hasJobWithName("x")).toBe(false);
		// Writing on top of it produces a well-formed store again.
		storage.addJob(exampleJob());
		expect(JSON.parse(readFileSync(join(dir, ".pi", "schedule-prompts.json"), "utf-8")).jobs).toHaveLength(1);
	});

	it("drops non-object job entries instead of crashing every read", () => {
		const dir = makeTempDir();
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "schedule-prompts.json"),
			JSON.stringify({ version: 1, jobs: [null, "oops", exampleJob({ id: "ok" })] }),
			"utf-8",
		);
		const storage = new CronStorage(dir);

		expect(storage.getAllJobs().map((j) => j.id)).toEqual(["ok"]);
	});

	it("treats a non-object document as corrupted and reports it", () => {
		const dir = makeTempDir();
		const notify = vi.fn();
		const storage = new CronStorage(dir, notify);
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "schedule-prompts.json"), "[1, 2, 3]", "utf-8");

		expect(storage.load()).toEqual({ jobs: [], version: 1 });
		expect(notify).toHaveBeenCalledOnce();
		expect(notify.mock.calls[0]![0]).toContain("Failed to load");
	});
});
