import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CronJob, CronStore } from "./types.js";

/**
 * Handles persistence of scheduled prompts to .pi/schedule-prompts.json
 *
 * The parsed store is cached in memory. `load()` re-reads the (small) file on every
 * call but only re-parses when its text differs from what the cache was built from.
 * Multi-session correctness follows for free: any external write — another pi in the
 * same cwd, a hand edit — changes the text and invalidates the cache.
 *
 * Why not stat().mtime? This store is written atomically (temp file + rename), so
 * every save produces a *newly created* file. On Linux ≥6.13 (multi-grain timestamps)
 * — and on any filesystem with coarse timestamps — a freshly created file gets a
 * jiffy-granular mtime that a write moments later does not refine. Two saves within
 * the same ~4ms tick are then indistinguishable by mtime, and a second session keeps
 * serving its stale cache. Comparing content costs microseconds for this file size
 * and cannot be fooled by the clock.
 */
export class CronStorage {
	private readonly storePath: string;
	private readonly piDir: string;
	/** Optional UI reporter. Falls back to console.error when absent (tests,
	 *  standalone use) — inside pi, raw console output garbles the TUI. */
	private readonly notify?: (message: string) => void;
	/** Parsed store plus the exact file text it was parsed from. */
	private cache?: { store: CronStore; raw: string };

	constructor(cwd: string, notify?: (message: string) => void) {
		this.notify = notify;
		this.piDir = join(cwd, ".pi");
		this.storePath = join(this.piDir, "schedule-prompts.json");
	}

	private report(message: string): void {
		if (this.notify) {
			this.notify(message);
		} else {
			console.error(message);
		}
	}

	private reportFailure(action: "load" | "save", error: unknown): void {
		const reason = error instanceof Error ? error.message : String(error);
		this.report(`Failed to ${action} scheduled prompts: ${reason}`);
	}

	/**
	 * Load scheduled prompts. Serves from cache unless the file text changed on disk.
	 * A missing file is an empty store; an unreadable or malformed one is reported
	 * and treated as empty. Callers get the internal array — treat it as read-only;
	 * mutations go through the mutating methods below.
	 */
	load(): CronStore {
		try {
			const raw = readFileSync(this.storePath, "utf-8");
			if (this.cache?.raw === raw) {
				return this.cache.store;
			}
			const store = normalizeStore(JSON.parse(raw));
			this.cache = { store, raw };
			return store;
		} catch (error) {
			// Not cached — a future write will create a fresh cache entry.
			this.cache = undefined;
			if (!isMissingFileError(error)) {
				this.reportFailure("load", error);
			}
			return emptyStore();
		}
	}

	/**
	 * Save scheduled prompts to disk (atomic temp-file + rename) and refresh
	 * the cache so our own write doesn't invalidate ourselves.
	 */
	save(store: CronStore): void {
		const raw = JSON.stringify(store, null, 2);
		try {
			mkdirSync(this.piDir, { recursive: true });
			const tempPath = `${this.storePath}.tmp`;
			writeFileSync(tempPath, raw, "utf-8");
			renameSync(tempPath, this.storePath);
			this.cache = { store, raw };
		} catch (error) {
			this.cache = undefined; // cache no longer matches disk intent
			this.reportFailure("save", error);
			throw error;
		}
	}

	/**
	 * Check if a job name already exists
	 */
	hasJobWithName(name: string): boolean {
		const store = this.load();
		return store.jobs.some((j) => j.name === name);
	}

	/**
	 * Add a new job
	 */
	addJob(job: CronJob): void {
		const store = this.load();
		store.jobs.push(job);
		this.save(store);
	}

	/**
	 * Remove a job by ID
	 */
	removeJob(id: string): boolean {
		const store = this.load();
		const remaining = store.jobs.filter((j) => j.id !== id);
		if (remaining.length === store.jobs.length) return false;

		store.jobs = remaining;
		this.save(store);
		return true;
	}

	/**
	 * Update a job by ID
	 */
	updateJob(id: string, partial: Partial<CronJob>): boolean {
		const store = this.load();
		const job = store.jobs.find((j) => j.id === id);
		if (!job) return false;

		Object.assign(job, partial);
		this.save(store);
		return true;
	}

	/**
	 * Get a single job by ID
	 */
	getJob(id: string): CronJob | undefined {
		const store = this.load();
		return store.jobs.find((j) => j.id === id);
	}

	/**
	 * Get all jobs
	 */
	getAllJobs(): CronJob[] {
		const store = this.load();
		return store.jobs;
	}
}

function isMissingFileError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function emptyStore(): CronStore {
	return { jobs: [], version: 1 };
}

/**
 * Tolerate a hand-edited file that is valid JSON but not a full store (e.g. `{}`):
 * every read path assumes `jobs` is an array, so a missing or malformed `jobs` would
 * otherwise throw on each widget render and scheduler tick. Non-object input is
 * treated as corrupted and reported by the caller.
 */
function normalizeStore(raw: unknown): CronStore {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("schedule-prompts.json must contain a JSON object with a `jobs` array");
	}
	const source = raw as Partial<CronStore>;
	const jobs = Array.isArray(source.jobs) ? source.jobs : [];
	// Drop entries that are not objects: they cannot be scheduled or rendered.
	const safeJobs = jobs.filter((job): job is CronJob => !!job && typeof job === "object");
	return { jobs: safeJobs, version: typeof source.version === "number" ? source.version : 1 };
}
