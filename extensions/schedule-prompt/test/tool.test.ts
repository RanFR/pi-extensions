import { describe, expect, it } from "vitest";
import { createCronTool } from "../src/tool.ts";
import type { CronJob } from "../src/types.ts";

// Minimal in-memory CronStorage stand-in: implements just the surface the tool calls.
function makeStorage(seedJobs: CronJob[] = []) {
	const jobs = new Map<string, CronJob>(seedJobs.map((j) => [j.id, j]));
	return {
		hasJobWithName: (name: string) => Array.from(jobs.values()).some((j) => j.name === name),
		addJob: (job: CronJob) => jobs.set(job.id, job),
		removeJob: (id: string) => jobs.delete(id),
		updateJob: (id: string, partial: Partial<CronJob>) => {
			const job = jobs.get(id);
			if (!job) return false;
			Object.assign(job, partial);
			return true;
		},
		getJob: (id: string) => jobs.get(id),
		getAllJobs: () => Array.from(jobs.values()),
	} as any;
}

// Scheduler stub: mirrors the real CronScheduler surface the tool touches,
// backed by the same in-memory storage so cleanup semantics stay honest.
// `insideScheduled` is what the real scheduler answers from the prompts it has
// in flight (see CronScheduler.isInsideScheduledPrompt).
function makeScheduler(storage: ReturnType<typeof makeStorage>, insideScheduled = false) {
	return {
		addJob: () => {},
		removeJob: () => {},
		updateJob: () => {},
		computeNextRun: () => null,
		isInsideScheduledPrompt: () => insideScheduled,
		cleanupDisabledJobs: (sessionId: string | undefined) => {
			const disabled = storage.getAllJobs().filter((j: any) => !j.enabled && (!j.session || j.session === sessionId));
			for (const job of disabled) storage.removeJob(job.id);
			return disabled;
		},
	} as any;
}

// The tool reads ctx.sessionManager.getSessionId() (session binding on add) and
// hands the sessionManager to the scheduler for the recursion guard. A stable mock
// id lets tests assert what gets persisted.
function makeCtx(sessionId = "test-session") {
	return {
		sessionManager: {
			getSessionId: () => sessionId,
		},
	} as any;
}

function buildTool(
	seedJobs: CronJob[] = [],
	getDefaultScope: () => "session" | "workdir" = () => "session",
	isActive: () => boolean = () => true,
	insideScheduled = false,
) {
	const storage = makeStorage(seedJobs);
	const scheduler = makeScheduler(storage, insideScheduled);
	const tool = createCronTool(
		() => storage,
		() => scheduler,
		getDefaultScope,
		isActive,
	);
	return { tool, storage };
}

function exampleJob(overrides: Partial<CronJob> = {}): CronJob {
	return {
		id: "abc1234567",
		name: "demo",
		schedule: "+10s",
		prompt: "test",
		enabled: true,
		type: "once",
		createdAt: new Date().toISOString(),
		runCount: 0,
		...overrides,
	};
}

describe("schedule_prompt — notify behavior", () => {
	describe("add", () => {
		it("accepts notify=true without model (no-op for inline jobs)", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					notify: true,
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.notify).toBe(true);
			expect(result.details?.jobs?.[0]?.model).toBeUndefined();
		});

		it("accepts notify=true with model", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					notify: true,
					model: "haiku",
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.model).toBe("haiku");
			expect(result.details?.jobs?.[0]?.notify).toBe(true);
		});

		it("accepts notify=false without model", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					notify: false,
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
		});

		it("accepts model without notify (defaults to silent)", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					model: "haiku",
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.notify).toBeUndefined();
		});
	});

	describe("update", () => {
		it("accepts setting notify=true on an existing inline (no-model) job (no-op)", async () => {
			const { tool } = buildTool([exampleJob({ id: "j1" })]);
			const result = await tool.execute("call", { action: "update", jobId: "j1", notify: true } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toBeUndefined();
		});

		it("accepts setting notify=true alongside model in the same call", async () => {
			const { tool } = buildTool([exampleJob({ id: "j2" })]);
			const result = await tool.execute(
				"call",
				{ action: "update", jobId: "j2", notify: true, model: "haiku" } as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
		});

		it("accepts setting notify=true on a job that already has model", async () => {
			const { tool } = buildTool([exampleJob({ id: "j3", model: "haiku" })]);
			const result = await tool.execute("call", { action: "update", jobId: "j3", notify: true } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toBeUndefined();
		});

		it("rejects empty-string model on update (must remove + re-add to clear)", async () => {
			const { tool } = buildTool([exampleJob({ id: "j4", model: "haiku", notify: true })]);
			const result = await tool.execute("call", { action: "update", jobId: "j4", model: "" } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toContain("'model' must be a non-empty string");
		});
	});

	describe("add — empty model rejection", () => {
		it("rejects empty-string model on add", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					model: "",
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toContain("'model' must be a non-empty string");
		});
	});
});

describe("schedule_prompt — update resolves relative time on schedule (T17)", () => {
	it("accepts schedule='+5m' on update for a once job (resolves to ISO)", async () => {
		const { tool, storage } = buildTool([exampleJob({ id: "j6", type: "once", schedule: "2099-01-01T00:00:00.000Z" })]);
		const result = await tool.execute("call", { action: "update", jobId: "j6", schedule: "+5m" } as any, undefined, undefined, makeCtx());
		expect(result.details?.error).toBeUndefined();
		// The stored schedule should now be an ISO timestamp ~5min from now,
		// not the literal "+5m" string.
		const updated = storage.getJob("j6") as any;
		expect(updated.schedule).not.toBe("+5m");
		const parsed = new Date(updated.schedule);
		expect(Number.isNaN(parsed.getTime())).toBe(false);
		const delta = parsed.getTime() - Date.now();
		expect(delta).toBeGreaterThan(4 * 60 * 1000);
		expect(delta).toBeLessThan(6 * 60 * 1000);
	});

	it("rejects schedule='+5m' on update for a cron job (relative time only valid for once)", async () => {
		const { tool } = buildTool([exampleJob({ id: "j7", type: "cron", schedule: "0 * * * * *" })]);
		const result = await tool.execute("call", { action: "update", jobId: "j7", schedule: "+5m" } as any, undefined, undefined, makeCtx());
		// For cron type the schedule must be a valid cron expression — `+5m` isn't.
		expect(result.details?.error).toBeDefined();
	});
});

describe("schedule_prompt — session binding", () => {
	it("add with default scope ('session') stamps session = current sessionId", async () => {
		const { tool, storage } = buildTool([], () => "session");
		const result = await tool.execute(
			"call",
			{ action: "add", schedule: "+10s", type: "once", prompt: "hi" } as any,
			undefined,
			undefined,
			makeCtx("session-A"),
		);
		expect(result.details?.error).toBeUndefined();
		const id = result.details?.jobs?.[0]?.id as string;
		expect(storage.getJob(id).session).toBe("session-A");
	});

	it("add with scope='workdir' omits the session field", async () => {
		const { tool, storage } = buildTool([], () => "workdir");
		const result = await tool.execute(
			"call",
			{ action: "add", schedule: "+10s", type: "once", prompt: "hi" } as any,
			undefined,
			undefined,
			makeCtx("session-A"),
		);
		expect(result.details?.error).toBeUndefined();
		const id = result.details?.jobs?.[0]?.id as string;
		// Persisted job has no session — every pi will load it.
		expect(storage.getJob(id).session).toBeUndefined();
	});

	it("list filters out foreign-session jobs but keeps unbound jobs", async () => {
		const mine = exampleJob({ id: "mine", name: "mine", session: "session-A" });
		const foreign = exampleJob({ id: "foreign", name: "foreign", session: "session-B" });
		const unbound = exampleJob({ id: "unbound", name: "unbound" }); // no session
		const { tool } = buildTool([mine, foreign, unbound]);
		const result = await tool.execute("call", { action: "list" } as any, undefined, undefined, makeCtx("session-A"));
		const ids = (result.details?.jobs ?? []).map((j) => j.id).sort();
		expect(ids).toEqual(["mine", "unbound"]);
	});

	it("cleanup removes only this session's disabled jobs (foreign disabled jobs preserved)", async () => {
		const mine = exampleJob({ id: "mine", name: "mine", enabled: false, session: "session-A" });
		const foreign = exampleJob({ id: "foreign", name: "foreign", enabled: false, session: "session-B" });
		const unbound = exampleJob({ id: "unbound", name: "unbound", enabled: false }); // no session
		const stillEnabled = exampleJob({ id: "live", name: "live", enabled: true, session: "session-A" });
		const { tool, storage } = buildTool([mine, foreign, unbound, stillEnabled]);
		const result = await tool.execute("call", { action: "cleanup" } as any, undefined, undefined, makeCtx("session-A"));
		expect(result.details?.error).toBeUndefined();
		// Mine + unbound disabled were removed; foreign disabled was left for its owner.
		expect(storage.getJob("mine")).toBeUndefined();
		expect(storage.getJob("unbound")).toBeUndefined();
		expect(storage.getJob("foreign")).toBeDefined();
		expect(storage.getJob("live")).toBeDefined();
	});
});

describe("schedule_prompt — extensions/skills", () => {
	describe("add", () => {
		it("accepts extensions=true and stores it on the job", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					model: "haiku",
					extensions: true,
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.extensions).toBe(true);
		});

		it("accepts skills=true and stores it on the job", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					model: "haiku",
					skills: true,
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.skills).toBe(true);
		});

		it("defaults extensions to undefined when not provided", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					model: "haiku",
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.extensions).toBeUndefined();
		});

		it("defaults skills to undefined when not provided", async () => {
			const { tool } = buildTool();
			const result = await tool.execute(
				"call",
				{
					action: "add",
					schedule: "+10s",
					type: "once",
					prompt: "test",
					model: "haiku",
				} as any,
				undefined,
				undefined,
				makeCtx(),
			);
			expect(result.details?.error).toBeUndefined();
			expect(result.details?.jobs?.[0]?.skills).toBeUndefined();
		});
	});

	describe("update", () => {
		it("accepts setting extensions=true on an existing subagent job", async () => {
			const { tool, storage } = buildTool([exampleJob({ id: "j1", model: "haiku" })]);
			const result = await tool.execute("call", { action: "update", jobId: "j1", extensions: true } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toBeUndefined();
			expect(storage.getJob("j1").extensions).toBe(true);
		});

		it("accepts setting extensions=false on an existing subagent job", async () => {
			const { tool, storage } = buildTool([exampleJob({ id: "j1", model: "haiku", extensions: true })]);
			const result = await tool.execute("call", { action: "update", jobId: "j1", extensions: false } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toBeUndefined();
			expect(storage.getJob("j1").extensions).toBe(false);
		});

		it("accepts setting skills=true on an existing subagent job", async () => {
			const { tool, storage } = buildTool([exampleJob({ id: "j2", model: "haiku" })]);
			const result = await tool.execute("call", { action: "update", jobId: "j2", skills: true } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toBeUndefined();
			expect(storage.getJob("j2").skills).toBe(true);
		});

		it("accepts setting skills=false on an existing subagent job", async () => {
			const { tool, storage } = buildTool([exampleJob({ id: "j2", model: "haiku", skills: true })]);
			const result = await tool.execute("call", { action: "update", jobId: "j2", skills: false } as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toBeUndefined();
			expect(storage.getJob("j2").skills).toBe(false);
		});
	});
});

describe("schedule_prompt — recursion guard", () => {
	const add = (tool: ReturnType<typeof buildTool>["tool"], ctx: any) =>
		tool.execute("call", { action: "add", schedule: "+10s", type: "once", prompt: "new job" } as any, undefined, undefined, ctx);

	// Which turns count as scheduled is the scheduler's call (it knows what it
	// delivered — see the CronScheduler suites); the tool only acts on the answer.
	it("blocks add when the scheduler reports a turn that a scheduled prompt started", async () => {
		const { tool, storage } = buildTool(
			[],
			() => "session",
			() => true,
			true,
		);
		// The guard throws, like every other failed `add`; pi turns that into an error result.
		await expect(add(tool, makeCtx("s"))).rejects.toThrow("from within a scheduled prompt");
		expect(storage.getAllJobs()).toEqual([]);
	});

	it("allows add when no delivered prompt is in flight", async () => {
		const { tool } = buildTool();
		const result = await add(tool, makeCtx("s"));
		expect(result.details?.error).toBeUndefined();
	});

	it("never blocks non-add actions inside a scheduled run", async () => {
		const { tool } = buildTool(
			[exampleJob({ id: "j1", name: "demo", session: "s" })],
			() => "session",
			() => true,
			true,
		);
		const ctx = makeCtx("s");
		for (const params of [
			{ action: "list" },
			{ action: "disable", jobId: "j1" },
			{ action: "enable", jobId: "j1" },
			{ action: "update", jobId: "j1", prompt: "changed" },
			{ action: "remove", jobId: "j1" },
			{ action: "cleanup" },
		]) {
			const result = await tool.execute("call", params as any, undefined, undefined, ctx);
			expect(result.details?.error).toBeUndefined();
		}
	});
});

describe("schedule_prompt — inactive extension instance", () => {
	it("refuses every action instead of touching a scheduler that does not exist", async () => {
		let touched = false;
		const storage = makeStorage();
		const original = storage.getAllJobs;
		storage.getAllJobs = () => {
			touched = true;
			return original();
		};
		const tool = createCronTool(
			() => storage,
			() => undefined as any,
			() => "session",
			() => false,
		);

		for (const params of [
			{ action: "add", schedule: "+10s", type: "once", prompt: "x" },
			{ action: "list" },
			{ action: "remove", jobId: "nope" },
			{ action: "cleanup" },
		]) {
			const result = await tool.execute("call", params as any, undefined, undefined, makeCtx());
			expect(result.details?.error).toContain("not available in this session");
			expect(result.content[0]).toEqual({
				type: "text",
				text: `✗ Error: ${result.details?.error}`,
			});
		}
		expect(touched).toBe(false);
		expect(storage.getAllJobs()).toEqual([]);
	});

	it("is fully functional again once the instance is active", async () => {
		const { tool } = buildTool();
		let active = false;
		const gated = createCronTool(
			() => makeStorage(),
			() => makeScheduler(makeStorage()),
			() => "session",
			() => active,
		);
		active = false;
		const refused = await gated.execute(
			"call",
			{ action: "add", schedule: "+10s", type: "once", prompt: "x" } as any,
			undefined,
			undefined,
			makeCtx(),
		);
		expect(refused.details?.error).toContain("not available in this session");
		expect((refused as { isError?: boolean }).isError).toBe(true);

		active = true;
		const allowed = await tool.execute(
			"call",
			{ action: "add", schedule: "+10s", type: "once", prompt: "x" } as any,
			undefined,
			undefined,
			makeCtx(),
		);
		expect(allowed.details?.error).toBeUndefined();
	});

	it("marks error results with isError: true", async () => {
		const { tool } = buildTool();
		const res = await tool.execute("call", { action: "remove", jobId: "missing" } as any, undefined, undefined, makeCtx());
		expect(res.details?.error).toBeDefined();
		expect((res as { isError?: boolean }).isError).toBe(true);
	});
});
