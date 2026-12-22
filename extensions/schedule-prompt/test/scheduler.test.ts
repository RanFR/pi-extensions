import { Cron } from "croner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../src/scheduler.ts";
import type { CronJob } from "../src/types.ts";

// Mock the subagent runner: scheduler tests don't actually want to spin up an
// in-memory AgentSession, just verify the scheduler's wiring around it.
vi.mock("../src/subagent.ts", () => ({
	runSubagentOnce: vi.fn(),
}));

import { runSubagentOnce } from "../src/subagent.ts";

const mockRunSubagentOnce = vi.mocked(runSubagentOnce);

// In-memory CronStorage stand-in.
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

// Minimal ExtensionAPI: the scheduler sends messages, subscribes to extension
// events through `on`, and emits on the event bus.
function makePi() {
	const handlers = new Map<string, (event: unknown) => void>();
	return {
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
		// Handlers the scheduler registers (`agent_settled`), by event name — tests
		// fire them by hand.
		on: vi.fn((event: string, handler: (event: unknown) => void) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		}),
		handlers,
		events: { emit: vi.fn(), on: vi.fn() },
	} as any;
}

// `isIdle`/`signal` are what the scheduler probes before handing a prompt to pi
// (see probeSession). An idle session is the default for the existing suites;
// the "waits for a busy session" suite overrides both.
function makeCtx(sessionId = "test-session", session: { isIdle?: () => boolean; signal?: AbortSignal } = {}) {
	return {
		cwd: "/tmp",
		modelRegistry: { find: () => undefined, getAvailable: () => [] },
		sessionManager: { getSessionId: () => sessionId },
		ui: { notify: vi.fn() },
		isIdle: session.isIdle ?? (() => true),
		// Writable: tests flip it to model an agent run starting.
		signal: session.signal,
	} as any;
}

function exampleJob(overrides: Partial<CronJob> = {}): CronJob {
	return {
		id: "job-1",
		name: "demo",
		schedule: "+10s",
		prompt: "do the thing",
		enabled: true,
		type: "once",
		createdAt: new Date().toISOString(),
		runCount: 0,
		...overrides,
	};
}

describe("CronScheduler — subagent path marker delivery", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("posts a subagent_start marker with brief status text, shown only (triggerTurn: false)", () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "result text" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);

		// First call is the start marker, fired synchronously before the IIFE runs.
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [startMsg, startOpts] = pi.sendMessage.mock.calls[0];
		expect(startMsg.details.mode).toBe("subagent_start");
		expect(startMsg.details.model).toBe("haiku");
		// Non-empty content prevents session poisoning (empty content gets filtered
		// by pi-ai, leaving conversation ending on assistant — Anthropic 400s).
		expect(startMsg.content.length).toBeGreaterThan(0);
		expect(startMsg.content[0].text.length).toBeGreaterThan(0);
		// Display-only whatever the session state: without the flag pi steers a
		// message sent during a run into that run, and the agent answers it.
		expect(startOpts).toEqual({ triggerTurn: false });
	});

	it("posts a subagent_done marker with non-empty content when notify is unset (prevents session poisoning)", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "OK" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const [doneMsg, doneOpts] = pi.sendMessage.mock.calls[1];
		expect(doneMsg.details.mode).toBe("subagent_done");
		expect(doneMsg.details.output).toBe("OK");
		// notify=false: the parent is not woken — `triggerTurn: false` also keeps a
		// marker posted during a run out of that run — but content is non-empty to
		// prevent session poisoning (empty content gets filtered by pi-ai, leaving
		// conversation ending on assistant — Anthropic 400s).
		expect(doneMsg.content.length).toBeGreaterThan(0);
		expect(doneMsg.content[0].text).toBe("OK");
		expect(doneOpts).toEqual({ triggerTurn: false });
	});

	it("posts a wake-up subagent_done marker when notify is true (followUp + triggerTurn, snippet in content)", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "OK" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", notify: true });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const [doneMsg, doneOpts] = pi.sendMessage.mock.calls[1];
		expect(doneMsg.content).toEqual([{ type: "text", text: "OK" }]);
		expect(doneOpts).toEqual({ deliverAs: "followUp", triggerTurn: true });
	});

	it("posts a subagent_error marker with notify-gated wake-up", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: false, error: "model exploded" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", notify: true });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const [errMsg, errOpts] = pi.sendMessage.mock.calls[1];
		expect(errMsg.details.mode).toBe("subagent_error");
		expect(errMsg.details.error).toBe("model exploded");
		expect(errMsg.content).toEqual([{ type: "text", text: "model exploded" }]);
		expect(errOpts).toEqual({ deliverAs: "followUp", triggerTurn: true });
	});

	it("truncates output longer than 500 chars with an ellipsis", async () => {
		const longText = "x".repeat(600);
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: longText });
		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const [doneMsg] = pi.sendMessage.mock.calls[1];
		expect(doneMsg.details.output).toHaveLength(500); // 499 and the ellipsis
		expect(doneMsg.details.output.endsWith("…")).toBe(true);
	});

	it("truncates long error messages the same way as success snippets", async () => {
		const longErr = "boom ".repeat(200); // 1000 chars
		mockRunSubagentOnce.mockResolvedValue({ ok: false, error: longErr });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", notify: true });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const [errMsg] = pi.sendMessage.mock.calls[1];
		// Both `details.error` (renderer) and `content` (LLM, since notify=true)
		// see the truncated form so neither floods the chat with stack traces /
		// verbose API errors.
		expect(errMsg.details.error).toHaveLength(500);
		expect(errMsg.details.error.endsWith("…")).toBe(true);
		expect(errMsg.content[0].text).toEqual(errMsg.details.error);
	});

	it("updates lastStatus and increments runCount on success", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "done" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", runCount: 3 });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(storage.getJob("job-1").lastStatus).toBe("success"));

		const updated = storage.getJob("job-1");
		expect(updated.runCount).toBe(4);
		expect(updated.lastRun).toBeDefined();
	});

	it("updates lastStatus to error and does not advance runCount on failure", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: false, error: "boom" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", runCount: 7 });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(storage.getJob("job-1").lastStatus).toBe("error"));

		expect(storage.getJob("job-1").runCount).toBe(7);
	});
});

it("uses placeholder text when subagent produces no output with notify=true (#10)", async () => {
	mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "" });
	const pi = makePi();
	const job = exampleJob({ model: "haiku", notify: true });
	const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

	(scheduler as any).executeJobInSubagent(job);
	await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

	const [doneMsg] = pi.sendMessage.mock.calls[1];
	expect(doneMsg.content[0].text).toBe("(subagent produced no text output)");
});

it("uses placeholder text when subagent produces no output with notify=false (#10 + #12)", async () => {
	mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "" });
	const pi = makePi();
	const job = exampleJob({ model: "haiku" });
	const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

	(scheduler as any).executeJobInSubagent(job);
	await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

	const [doneMsg] = pi.sendMessage.mock.calls[1];
	// Even with notify=false, content must be non-empty to prevent session poisoning.
	expect(doneMsg.content.length).toBeGreaterThan(0);
	expect(doneMsg.content[0].text).toBe("(subagent produced no text output)");
	expect(doneMsg.details.output).toBe("(subagent produced no text output)");
});

it("uses placeholder text when subagent errors with empty error message (#10)", async () => {
	mockRunSubagentOnce.mockResolvedValue({ ok: false, error: "" });
	const pi = makePi();
	const job = exampleJob({ model: "haiku", notify: true });
	const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

	(scheduler as any).executeJobInSubagent(job);
	await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

	const [errMsg] = pi.sendMessage.mock.calls[1];
	expect(errMsg.content[0].text).toBe("(subagent failed with empty error)");
});

it("uses placeholder text when subagent errors with empty error message and notify=false (#10 + #12)", async () => {
	mockRunSubagentOnce.mockResolvedValue({ ok: false, error: "" });
	const pi = makePi();
	const job = exampleJob({ model: "haiku" });
	const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

	(scheduler as any).executeJobInSubagent(job);
	await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

	const [errMsg] = pi.sendMessage.mock.calls[1];
	expect(errMsg.content.length).toBeGreaterThan(0);
	expect(errMsg.content[0].text).toBe("(subagent failed with empty error)");
	expect(errMsg.details.error).toBe("(subagent failed with empty error)");
});

it("uses placeholder text when subagent produces whitespace-only output (edge case)", async () => {
	mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "   " });
	const pi = makePi();
	const job = exampleJob({ model: "haiku", notify: true });
	const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

	(scheduler as any).executeJobInSubagent(job);
	await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

	const [doneMsg] = pi.sendMessage.mock.calls[1];
	expect(doneMsg.content[0].text).toBe("(subagent produced no text output)");
});

it("uses placeholder text when subagent returns whitespace-only error (edge case)", async () => {
	mockRunSubagentOnce.mockResolvedValue({ ok: false, error: "   " });
	const pi = makePi();
	const job = exampleJob({ model: "haiku", notify: true });
	const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

	(scheduler as any).executeJobInSubagent(job);
	await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

	const [errMsg] = pi.sendMessage.mock.calls[1];
	expect(errMsg.content[0].text).toBe("(subagent failed with empty error)");
});

describe("CronScheduler — start() recovery", () => {
	it("clears stale lastStatus=running on start (interrupted-by-shutdown recovery)", () => {
		// Simulates the previous session crashing/aborting mid-execution: storage
		// ended up with `lastStatus: "running"` because the IIFE bailed out on the
		// abort signal before reaching its terminal-status update. Without the
		// sweep, the widget would render `⟳` for a job that isn't actually running
		// until the cron next fires.
		//
		// Jobs use type=cron with a valid expression so scheduleJob() doesn't
		// overwrite lastStatus during start() (the once-with-past-timestamp path
		// sets lastStatus="error" itself).
		const pi = makePi();
		const cronSchedule = "0 0 * * * *"; // hourly
		const stuckJob = exampleJob({
			id: "stuck",
			type: "cron",
			schedule: cronSchedule,
			lastStatus: "running",
		});
		const cleanJob = exampleJob({
			id: "clean",
			type: "cron",
			schedule: cronSchedule,
			lastStatus: "success",
		});
		const errorJob = exampleJob({
			id: "errored",
			type: "cron",
			schedule: cronSchedule,
			lastStatus: "error",
		});
		const storage = makeStorage([stuckJob, cleanJob, errorJob]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		try {
			scheduler.start();

			expect(storage.getJob("stuck").lastStatus).toBeUndefined();
			// Other lastStatus values are left alone — we only sweep the one that
			// signals an interrupted run.
			expect(storage.getJob("clean").lastStatus).toBe("success");
			expect(storage.getJob("errored").lastStatus).toBe("error");
		} finally {
			scheduler.stop(); // tear down the live croner timers we just started
		}
	});
});

describe("CronScheduler — shutdown abort", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("aborts in-flight subagents when stop() is called", async () => {
		let receivedSignal: AbortSignal | undefined;
		let resolveRun!: (r: { ok: true; text: string }) => void;
		mockRunSubagentOnce.mockImplementation((_ctx, _prompt, _model, options) => {
			const signal = options?.signal;
			receivedSignal = signal;
			return new Promise((resolve) => {
				resolveRun = resolve;
				signal?.addEventListener("abort", () => resolve({ ok: false, error: "aborted" } as any));
			});
		});

		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		// Wait until the IIFE has actually invoked the runner and we have its signal.
		await vi.waitFor(() => expect(receivedSignal).toBeDefined());
		expect(receivedSignal!.aborted).toBe(false);

		scheduler.stop();
		expect(receivedSignal!.aborted).toBe(true);

		// Cleanup the dangling promise so vitest doesn't complain.
		resolveRun({ ok: true, text: "" });
	});

	it("does not post completion markers for runs aborted by stop()", async () => {
		let resolveRun!: (r: { ok: true; text: string }) => void;
		let signalReceived = false;
		mockRunSubagentOnce.mockImplementation((_ctx, _prompt, _model, options) => {
			const signal = options?.signal;
			signalReceived = true;
			return new Promise((resolve) => {
				resolveRun = resolve;
				signal?.addEventListener("abort", () => resolve({ ok: false, error: "aborted" } as any));
			});
		});

		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(signalReceived).toBe(true));
		expect(pi.sendMessage).toHaveBeenCalledTimes(1); // start only

		scheduler.stop();

		// Wait for the IIFE to clean itself up after abort.
		await vi.waitFor(() => expect((scheduler as any).activeSubagents.size).toBe(0));
		// No done/error marker should be posted because the signal was aborted.
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);

		resolveRun({ ok: true, text: "" });
	});

	it("clears activeSubagents after a natural completion", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "done" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect((scheduler as any).activeSubagents.size).toBe(0));
	});

	it("survives a thrown sendMessage and still advances storage to a terminal status", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "done" });
		const pi = makePi();
		let firstCall = true;
		pi.sendMessage = vi.fn(() => {
			if (firstCall) {
				firstCall = false;
				return; // start marker succeeds
			}
			throw new Error("pi is stale (simulated teardown)");
		});
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const job = exampleJob({ model: "haiku" });
		const storage = makeStorage([job]);
		const ctx = makeCtx();
		const scheduler = new CronScheduler(storage, pi, ctx);

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(ctx.ui.notify).toHaveBeenCalled());

		// Storage was advanced before the marker post, so the job is NOT stuck in "running"
		// even though sendMessage threw. This is the regression guard for the "stuck running"
		// failure mode.
		expect(storage.getJob("job-1").lastStatus).toBe("success");
		expect(storage.getJob("job-1").runCount).toBe(1);

		// The marker failure was reported through the TUI (not the outer backstop).
		const loggedMessage = ctx.ui.notify.mock.calls[0][0] as string;
		expect(loggedMessage).toContain(`Failed to post subagent_done marker for job ${job.id}`);
		consoleSpy.mockRestore();
	});
});

describe("CronScheduler — inline path is unaffected by mock", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("does not call runSubagentOnce when job has no model", async () => {
		const pi = makePi();
		const job = exampleJob(); // no model
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		await (scheduler as any).executeJob(job);

		expect(mockRunSubagentOnce).not.toHaveBeenCalled();
		// Inline path: marker + sendUserMessage
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendUserMessage).toHaveBeenCalledWith("do the thing", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
	});

	it("inline marker uses empty content and is shown only (triggerTurn: false)", async () => {
		const pi = makePi();
		const job = exampleJob(); // no model
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		await (scheduler as any).executeJob(job);

		// The marker must NOT carry the prompt in `content` — that would inject
		// the prompt into the LLM context a second time alongside `sendUserMessage`,
		// producing the "PROMPT\n\nPROMPT" / duplicate-turn symptom.
		//
		// `triggerTurn: false` keeps it display-only: sent without options while the
		// agent is streaming, pi steers it into the running turn and the agent loop
		// answers it with a model call whose transcript ends on an assistant message
		// (pi-ai drops the empty user message) — one stray reply per busy fire.
		const [markerMsg, markerOpts] = pi.sendMessage.mock.calls[0];
		expect(markerMsg.content).toEqual([]);
		expect(markerMsg.details).toEqual({
			jobId: job.id,
			jobName: job.name,
			prompt: job.prompt,
		});
		expect(markerOpts).toEqual({ triggerTurn: false });
	});
});

describe("CronScheduler — recursion guard", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	// Session-tree entries as pi persists them (root → leaf), trimmed to the fields
	// the guard reads.
	const marker = (prompt: string, mode?: string) => ({
		type: "custom_message",
		customType: "scheduled_prompt",
		content: [],
		display: true,
		details: { jobId: "job-1", jobName: "demo", prompt, ...(mode ? { mode } : {}) },
	});
	const user = (content: unknown) => ({
		type: "message",
		message: { role: "user", content, timestamp: 0 },
	});
	const assistant = (role: "assistant" | "toolResult" = "assistant") => ({
		type: "message",
		message: { role, content: [{ type: "text", text: "…" }], timestamp: 0 },
	});
	/** A sessionManager whose active branch is `branch`, as the tool hands it to the guard. */
	const withBranch = (branch: unknown[]) => ({ getSessionId: () => "test-session", getBranch: () => branch }) as any;

	/** A started scheduler over an empty store — `agent_settled` is only tracked once running. */
	function startedScheduler(pi: ReturnType<typeof makePi>) {
		const storage = makeStorage();
		const scheduler = new CronScheduler(storage, pi, makeCtx());
		scheduler.start();
		return { storage, scheduler };
	}
	const settle = (pi: ReturnType<typeof makePi>) => pi.handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false });

	it("counts nothing as scheduled before a prompt has been delivered", () => {
		const scheduler = new CronScheduler(makeStorage(), makePi(), makeCtx());
		const branch = [marker("do the thing"), user("do the thing"), assistant()];
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(false);
	});

	it("flags the turn a delivered prompt started, however deep into its run", async () => {
		const pi = makePi();
		const job = exampleJob();
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());
		await (scheduler as any).executeJob(exampleJob());

		// Idle fire: marker, prompt, then the assistant turns and tool results of its run.
		const branch = [marker("do the thing"), user("do the thing"), assistant(), assistant("toolResult"), assistant()];
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(true);
		// pi stores the text as a content array as well.
		expect(scheduler.isInsideScheduledPrompt(withBranch([user([{ type: "text", text: "do the thing" }])]))).toBe(true);
	});

	it("does not lose a prompt that queued behind other turns of a busy session", async () => {
		// Two jobs fire while the agent is streaming. pi appends both markers when the
		// running turn ends and then runs the prompts one after another, so the second
		// prompt's user message sits a whole turn away from its marker — where looking
		// for the marker next to the prompt answered "not scheduled".
		const pi = makePi();
		const first = exampleJob({ id: "a", prompt: "first" });
		const second = exampleJob({ id: "b", prompt: "second" });
		const scheduler = new CronScheduler(makeStorage([first, second]), pi, makeCtx());
		await (scheduler as any).executeJob(first);
		await (scheduler as any).executeJob(second);

		const branch = [
			user("earlier question"),
			assistant(),
			marker("first"),
			marker("second"),
			user("first"),
			assistant(),
			user("second"),
			assistant(),
		];
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(true);
		// The first prompt counts too: until the agent settles, its turn is not over.
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch.slice(0, 6)))).toBe(true);
	});

	it("clears the way once the user's own message is the latest turn", async () => {
		const pi = makePi();
		const scheduler = new CronScheduler(makeStorage(), pi, makeCtx());
		await (scheduler as any).executeJob(exampleJob());

		// A steer typed during the scheduled run, then a new prompt after it.
		for (const branch of [
			[marker("do the thing"), user("do the thing"), assistant(), user("and book a meeting"), assistant()],
			[marker("do the thing"), user("do the thing"), assistant(), user("also schedule a daily report"), assistant()],
		]) {
			expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(false);
		}
	});

	it("sees through the markers that announce a subagent result", async () => {
		const pi = makePi();
		const job = exampleJob();
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());
		await (scheduler as any).executeJob(exampleJob());

		// A notify marker's turn continues the scheduled run it landed in …
		const done = marker("subagent job", "subagent_done");
		const inRun = [marker("do the thing"), user("do the thing"), assistant(), done, assistant()];
		expect(scheduler.isInsideScheduledPrompt(withBranch(inRun))).toBe(true);
		// … but a run the user started is not a scheduled one, marker or no marker.
		const ownTurn = [user("earlier question"), assistant(), done, assistant()];
		expect(scheduler.isInsideScheduledPrompt(withBranch(ownTurn))).toBe(false);
	});

	it("forgets every delivered prompt when the agent settles, then tracks afresh", async () => {
		const pi = makePi();
		const { storage, scheduler } = startedScheduler(pi);
		storage.addJob(exampleJob());
		await (scheduler as any).executeJob(exampleJob());
		const branch = [marker("do the thing"), user("do the thing"), assistant()];
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(true);

		settle(pi);
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(false);

		// The same prompt delivered again is in flight again — a recurring job.
		await (scheduler as any).executeJob(exampleJob());
		expect(scheduler.isInsideScheduledPrompt(withBranch(branch))).toBe(true);
	});

	it("subscribes to agent_settled and before_agent_start once per start() and unsubscribes on stop()", () => {
		const pi = makePi();
		const { scheduler } = startedScheduler(pi);
		expect(pi.on).toHaveBeenCalledTimes(2);
		expect(pi.on).toHaveBeenCalledWith("agent_settled", expect.any(Function));
		expect(pi.on).toHaveBeenCalledWith("before_agent_start", expect.any(Function));

		scheduler.stop();
		expect(pi.handlers.has("agent_settled")).toBe(false);
		expect(pi.handlers.has("before_agent_start")).toBe(false);
	});

	it("keeps nothing in flight once stopped", async () => {
		const pi = makePi();
		const { storage, scheduler } = startedScheduler(pi);
		storage.addJob(exampleJob());
		await (scheduler as any).executeJob(exampleJob());
		expect(scheduler.isInsideScheduledPrompt(withBranch([user("do the thing")]))).toBe(true);

		scheduler.stop();
		expect(scheduler.isInsideScheduledPrompt(withBranch([user("do the thing")]))).toBe(false);
	});

	it("books nothing when pi refuses the prompt", async () => {
		// The marker went out but the prompt was rejected: with no prompt there is no
		// scheduled turn, and a stale entry would block the user's next add.
		const pi = makePi();
		pi.sendUserMessage = vi.fn(() => {
			throw new Error("Cannot submit a prompt while compaction is in progress");
		});
		const scheduler = new CronScheduler(makeStorage([exampleJob()]), pi, makeCtx());

		await (scheduler as any).executeJob(exampleJob());

		expect(scheduler.isInsideScheduledPrompt(withBranch([user("do the thing")]))).toBe(false);
	});

	it("books a deferred prompt only once pi has taken it", async () => {
		vi.useFakeTimers();
		try {
			const pi = makePi();
			let idle = false; // compaction in flight: not idle, no agent run
			const ctx = makeCtx("test-session", { isIdle: () => idle });
			const scheduler = new CronScheduler(makeStorage([exampleJob()]), pi, ctx);

			await (scheduler as any).executeJob(exampleJob());
			expect(scheduler.isInsideScheduledPrompt(withBranch([user("do the thing")]))).toBe(false);

			idle = true;
			vi.advanceTimersByTime(1000);
			expect(scheduler.isInsideScheduledPrompt(withBranch([user("do the thing")]))).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("guards slash prompts that expand into an LLM turn via before_agent_start", async () => {
		const pi = makePi();
		const { storage, scheduler } = startedScheduler(pi);
		const slashJob = { ...exampleJob(), prompt: "/daily-check src" };
		storage.addJob(slashJob);

		// Simulate pi expanding the prompt template and firing before_agent_start
		pi.sendUserMessage = vi.fn(() => {
			pi.handlers.get("before_agent_start")?.({
				type: "before_agent_start",
				messageType: "user",
				prompt: "Expanded daily check for src",
			});
		});

		await (scheduler as any).executeJob(slashJob);

		expect(scheduler.isInsideScheduledPrompt(withBranch([user("Expanded daily check for src")]))).toBe(true);
		pi.handlers.get("agent_settled")?.({});
		expect(scheduler.isInsideScheduledPrompt(withBranch([user("Expanded daily check for src")]))).toBe(false);
	});
});

describe("CronScheduler — session binding filter", () => {
	it("isLoadedFor: unbound job is loaded for any session", () => {
		expect(CronScheduler.isLoadedFor(exampleJob(), "any")).toBe(true);
		expect(CronScheduler.isLoadedFor(exampleJob(), undefined)).toBe(true);
	});

	it("isLoadedFor: bound job loads only for the matching session", () => {
		const j = exampleJob({ session: "A" });
		expect(CronScheduler.isLoadedFor(j, "A")).toBe(true);
		expect(CronScheduler.isLoadedFor(j, "B")).toBe(false);
		expect(CronScheduler.isLoadedFor(j, undefined)).toBe(false);
	});

	it("start() does not schedule foreign-session jobs", () => {
		const pi = makePi();
		const cronSchedule = "0 0 * * * *"; // hourly
		// Mark the foreign job lastStatus=running to also assert the stale-running
		// sweep skips it (we don't touch other sessions' state).
		const mine = exampleJob({
			id: "mine",
			type: "cron",
			schedule: cronSchedule,
			session: "session-A",
		});
		const foreign = exampleJob({
			id: "foreign",
			type: "cron",
			schedule: cronSchedule,
			session: "session-B",
			lastStatus: "running",
		});
		const unbound = exampleJob({
			id: "unbound",
			type: "cron",
			schedule: cronSchedule,
		});
		const storage = makeStorage([mine, foreign, unbound]);
		const scheduler = new CronScheduler(storage, pi, makeCtx("session-A"));

		try {
			scheduler.start();
			const jobsMap = (scheduler as any).jobs as Map<string, unknown>;
			expect(jobsMap.has("mine")).toBe(true);
			expect(jobsMap.has("unbound")).toBe(true);
			expect(jobsMap.has("foreign")).toBe(false);
			// Foreign session's stale-running flag is untouched — it's not ours.
			expect(storage.getJob("foreign").lastStatus).toBe("running");
		} finally {
			scheduler.stop();
		}
	});

	it("executeJob bails when storage now reports the job is bound to another session", async () => {
		const pi = makePi();
		const job = exampleJob({ id: "j", session: "session-A" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx("session-B"));

		await (scheduler as any).executeJob(job);

		// No marker, no user message — the defensive re-read caught the mismatch
		// before the scheduler dispatched.
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("executeJob bails when the job has been removed mid-tick", async () => {
		const pi = makePi();
		const job = exampleJob({ id: "j" });
		const storage = makeStorage([]); // job not in storage anymore
		const scheduler = new CronScheduler(storage, pi, makeCtx("session-A"));

		await (scheduler as any).executeJob(job);

		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("executeJob bails when the job was disabled mid-tick (e.g. hand-edited file)", async () => {
		const pi = makePi();
		const job = exampleJob({ id: "j", enabled: false });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx("session-A"));

		await (scheduler as any).executeJob(job);

		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("executeJob bails before delegating to subagent when session no longer matches", async () => {
		const pi = makePi();
		const job = exampleJob({ id: "j", model: "haiku", session: "session-A" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx("session-B"));

		await (scheduler as any).executeJob(job);

		// Guard fires before the model branch — subagent never runs, no markers.
		expect(mockRunSubagentOnce).not.toHaveBeenCalled();
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("CronScheduler.validateSchedule", () => {
	it("interval: accepts valid duration, returns intervalMs", () => {
		const r = CronScheduler.validateSchedule("interval", "5m");
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.schedule).toBe("5m");
			expect(r.intervalMs).toBe(5 * 60 * 1000);
		}
	});

	it("interval: rejects garbage with a useful hint", () => {
		const r = CronScheduler.validateSchedule("interval", "five minutes");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("'5m', '1h', '30s'");
	});

	it("interval: rejects intervals shorter than 30s to avoid runaway queues", () => {
		for (const short of ["1s", "5s", "29s"]) {
			const r = CronScheduler.validateSchedule("interval", short);
			expect(r.ok, short).toBe(false);
			if (!r.ok) expect(r.error).toContain("30s");
		}
		expect(CronScheduler.validateSchedule("interval", "30s").ok).toBe(true);
	});

	it("interval: rejects a period longer than a timer can hold, and points at cron", () => {
		// Regression: "30d" was accepted and handed to setInterval, which Node clamps
		// to 1 ms above 2^31-1: the prompt went out dozens of times per second.
		const r = CronScheduler.validateSchedule("interval", "30d");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/at most 24 days[\s\S]*cron/);
		// The longest period that does fit is still accepted.
		expect(CronScheduler.validateSchedule("interval", "24d")).toMatchObject({ ok: true, intervalMs: 24 * 86_400_000 });
	});

	it("once: accepts relative time and resolves to ISO", () => {
		const r = CronScheduler.validateSchedule("once", "+5m");
		expect(r.ok).toBe(true);
		if (r.ok) {
			const t = new Date(r.schedule).getTime();
			expect(t - Date.now()).toBeGreaterThan(4 * 60 * 1000);
			expect(t - Date.now()).toBeLessThan(6 * 60 * 1000);
		}
	});

	it("once: rejects past timestamps", () => {
		const r = CronScheduler.validateSchedule("once", "2000-01-01T00:00:00Z");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("in the past");
	});

	it("once: rejects timestamps under 5s away with a relative-time suggestion", () => {
		const soon = new Date(Date.now() + 2000).toISOString();
		const r = CronScheduler.validateSchedule("once", soon);
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.error).toContain("too soon");
			expect(r.error).toMatch(/use relative time like '\+\d+s'/);
		}
	});

	it("once: relative time is measured from now, so it has no minimum distance", () => {
		expect(CronScheduler.validateSchedule("once", "+1s")).toMatchObject({ ok: true });
	});

	it("once: rejects a relative time that is not in the future", () => {
		// Regression: `+0s` passed validation, and the job was then disabled as scheduled in the past.
		const r = CronScheduler.validateSchedule("once", "+0s");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("not in the future");
	});

	it("once: rejects unparseable timestamps", () => {
		const r = CronScheduler.validateSchedule("once", "not-a-date");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("Invalid timestamp");
	});

	it("cron: accepts valid 6-field expression unchanged", () => {
		const r = CronScheduler.validateSchedule("cron", "0 0 9 * * *");
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.schedule).toBe("0 0 9 * * *");
	});

	it("cron: normalizes 5-field unix expression to 6-field with seconds", () => {
		const r = CronScheduler.validateSchedule("cron", "0 9 * * *");
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.schedule).toBe("0 0 9 * * *");
	});

	it("cron: normalizes 5-field */n step expression", () => {
		const r = CronScheduler.validateSchedule("cron", "*/5 * * * *");
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.schedule).toBe("0 */5 * * * *");
	});

	it("cron: rejects wrong field counts with a helpful error", () => {
		const r = CronScheduler.validateSchedule("cron", "9 * * *");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("6 fields");
	});

	it("cron: rejects field values croner cannot parse", () => {
		const r = CronScheduler.validateSchedule("cron", "99 9 * * *");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("Invalid cron expression");
	});

	it("cron: validating leaves no scheduled job behind", () => {
		// Regression: the check was `new Cron(expr, () => {})`. A callback makes croner start
		// scheduling inside its constructor, so every accepted expression left a live timer
		// that nothing ever stopped (it is not in `CronScheduler.jobs`, so stop() misses it).
		// Parsing the pattern alone is enough to validate.
		const schedule = vi.spyOn(Cron.prototype, "schedule");
		try {
			expect(CronScheduler.validateSchedule("cron", "*/5 * * * *")).toEqual({ ok: true, schedule: "0 */5 * * * *" });
			expect(CronScheduler.validateSchedule("cron", "99 9 * * *").ok).toBe(false);
			expect(schedule).not.toHaveBeenCalled();
		} finally {
			schedule.mockRestore();
		}
	});
});

describe("CronScheduler.describeSchedule", () => {
	it("cron: humanizes known patterns", () => {
		expect(CronScheduler.describeSchedule("cron", "0 0 0 * * *")).toBe("daily");
		expect(CronScheduler.describeSchedule("cron", "0 */5 * * * *")).toBe("every 5 min");
	});

	it("cron: returns raw expression untouched for unknown patterns (no guessing)", () => {
		const raw = "15 30 8 1,15 * 1-5";
		expect(CronScheduler.describeSchedule("cron", raw)).toBe(raw);
	});

	it("interval: prefixes with 'every'", () => {
		expect(CronScheduler.describeSchedule("interval", "5m")).toBe("every 5m");
	});

	it("once: renders ISO as 'Mon DD HH:MM'", () => {
		const iso = "2026-02-13T15:30:00.000Z";
		const out = CronScheduler.describeSchedule("once", iso);
		// Format depends on local TZ for the day/hour fields, so just assert shape.
		expect(out).toMatch(/^[A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}$/);
	});
});

describe("CronScheduler — extensions/skills", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("passes extensions=true to runSubagentOnce when job has extensions=true", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "OK" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", extensions: true });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const options = mockRunSubagentOnce.mock.calls[0]![3];
		expect(options).toEqual({ signal: expect.any(AbortSignal), extensions: true, skills: undefined });
	});

	it("passes extensions=false to runSubagentOnce when job has no extensions", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "OK" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku" }); // no extensions
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const options = mockRunSubagentOnce.mock.calls[0]![3];
		expect(options).toEqual({ signal: expect.any(AbortSignal), extensions: undefined, skills: undefined });
	});

	it("passes extensions=false to runSubagentOnce when job has extensions=false", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "OK" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku", extensions: false });
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(2));

		const options = mockRunSubagentOnce.mock.calls[0]![3];
		expect(options).toEqual({ signal: expect.any(AbortSignal), extensions: false, skills: undefined });
	});
});

describe("CronScheduler — stopped guard", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("executeJob is a no-op after stop()", async () => {
		const pi = makePi();
		const job = exampleJob();
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		scheduler.stop();
		await (scheduler as any).executeJob(job);

		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
		// No stats write either — the job looks untouched.
		expect(storage.getJob("job-1").lastStatus).toBeUndefined();
	});

	it("start() re-arms the scheduler after stop()", async () => {
		const pi = makePi();
		const job = exampleJob({ type: "cron", schedule: "0 0 * * * *" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		scheduler.stop();
		scheduler.start();
		await (scheduler as any).executeJob(job);

		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		scheduler.stop();
	});

	it("subagent completion does not touch storage after stop()", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "done" });
		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		// The mock resolves immediately without consulting the abort signal — the
		// stopped flag alone must suppress the completion handler's writes.
		(scheduler as any).executeJobInSubagent(job);
		scheduler.stop();
		await vi.waitFor(() => expect((scheduler as any).activeSubagents.size).toBe(0));
		await new Promise((r) => setTimeout(r, 10));

		// Only the pre-stop "running" write happened; no completion write followed.
		expect(storage.getJob("job-1").lastStatus).toBe("running");
	});
});

describe("CronScheduler — what a tick's rejection does", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("is reported to the user, not left as an unhandled rejection, when the context went stale after start()", async () => {
		// Regression: the interval, cron and one-shot callbacks dropped the promise of
		// executeJob(). A context pi had replaced, or a store that could not be written, made it
		// reject with nobody listening, and pi has no handler for that: the process went down.
		const pi = makePi();
		const ctx = makeCtx();
		let stale = false;
		ctx.sessionManager.getSessionId = () => {
			if (stale) throw new Error("stale context: the session was replaced");
			return "test-session";
		};
		const job = exampleJob({ type: "interval", schedule: "30s", intervalMs: 30_000 });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, ctx);
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);

		scheduler.start();
		stale = true;
		await vi.advanceTimersByTimeAsync(30_000);
		scheduler.stop();
		vi.useRealTimers();
		// Node reports an unhandled rejection on a later turn of the event loop.
		await new Promise((resolve) => setTimeout(resolve, 20));
		process.off("unhandledRejection", unhandled);

		expect(unhandled).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("stale context"), "error");
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
	});
});

describe("CronScheduler — fresh snapshot execution", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("executes the storage-fresh prompt, not the closure-captured one", async () => {
		const pi = makePi();
		// Storage holds an updated prompt; the closure would fire a stale one.
		const stored = exampleJob({ id: "j", prompt: "NEW prompt" });
		const storage = makeStorage([stored]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		const staleClosure = exampleJob({ id: "j", prompt: "OLD prompt" });
		await (scheduler as any).executeJob(staleClosure);

		expect(pi.sendUserMessage).toHaveBeenCalledWith("NEW prompt", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
	});

	it("routes to a subagent using the fresh snapshot's model", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "OK" });
		const pi = makePi();
		const stored = exampleJob({ id: "j", model: "haiku" });
		const storage = makeStorage([stored]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		const staleClosure = exampleJob({ id: "j" }); // no model at capture time
		await (scheduler as any).executeJob(staleClosure);

		expect(mockRunSubagentOnce).toHaveBeenCalledOnce();
		expect(mockRunSubagentOnce.mock.calls[0]![2]).toBe("haiku");
	});
});

describe("CronScheduler — inline running state stays in memory", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("does not persist lastStatus=running for inline jobs (single stats write)", async () => {
		const pi = makePi();
		const job = exampleJob({ runCount: 2 });
		const storage = makeStorage([job]);
		const updateSpy = vi.spyOn(storage, "updateJob");
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		await (scheduler as any).executeJob(job);

		const statuses = updateSpy.mock.calls.map(([, partial]: any[]) => partial?.lastStatus);
		expect(statuses).toEqual(["success"]); // exactly one write, already terminal
		expect(storage.getJob("job-1").runCount).toBe(3);
	});

	it("records the error when the fire fails", async () => {
		const pi = makePi();
		pi.sendUserMessage = vi.fn(() => {
			throw new Error("stale pi");
		});
		const job = exampleJob();
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		await (scheduler as any).executeJob(job);

		expect(storage.getJob("job-1").lastStatus).toBe("error");
	});

	it("stores what happened, not when the next run is: that is read off the live schedule", async () => {
		// Regression: every fire wrote a `nextRun` copy into the job store that nothing
		// ever read back (the widget and the tool ask computeNextRun instead), so it
		// only ever went stale.
		const pi = makePi();
		const job = exampleJob({ type: "cron", schedule: "*/5 * * * * *" });
		const storage = makeStorage([job]);
		const updateSpy = vi.spyOn(storage, "updateJob");
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		await (scheduler as any).executeJob(job);

		expect(updateSpy).toHaveBeenCalledTimes(1);
		expect(updateSpy.mock.calls[0]![1]).toEqual({ lastRun: expect.any(String), lastStatus: "success", runCount: 1 });
		expect(storage.getJob("job-1")).not.toHaveProperty("nextRun");
		scheduler.stop();
	});

	it("subagent jobs still persist lastStatus=running (crash recovery)", async () => {
		let resolveRun!: (r: { ok: true; text: string }) => void;
		mockRunSubagentOnce.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveRun = resolve;
				}),
		);
		const pi = makePi();
		const job = exampleJob({ model: "haiku" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(storage.getJob("job-1").lastStatus).toBe("running"));
		resolveRun({ ok: true, text: "done" });
		await vi.waitFor(() => expect(storage.getJob("job-1").lastStatus).toBe("success"));
	});
});

describe("CronScheduler — stale-pi resilience", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
	});

	it("executeJob completes storage bookkeeping when events.emit throws (stale runtime)", async () => {
		const pi = makePi();
		pi.events.emit = vi.fn(() => {
			throw new Error("This extension ctx is stale after session replacement");
		});
		const job = exampleJob();
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		await expect((scheduler as any).executeJob(job)).resolves.toBeUndefined();

		// Fire succeeded end-to-end; only the (dead) event bus was skipped.
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(storage.getJob("job-1").lastStatus).toBe("success");
	});

	it("subagent completion still persists success when the marker post throws", async () => {
		mockRunSubagentOnce.mockResolvedValue({ ok: true, text: "done" });
		const pi = makePi();
		let firstCall = true;
		pi.sendMessage = vi.fn(() => {
			if (firstCall) {
				firstCall = false;
				return;
			}
			throw new Error("stale");
		});
		const job = exampleJob({ model: "haiku" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		(scheduler as any).executeJobInSubagent(job);
		await vi.waitFor(() => expect(storage.getJob("job-1").lastStatus).toBe("success"));
	});
});

describe("CronScheduler — computeNextRun", () => {
	it("cron: reflects the live croner handle", () => {
		const pi = makePi();
		const job = exampleJob({ type: "cron", schedule: "0 0 * * * *" }); // hourly
		const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx());
		try {
			scheduler.start();
			const next = scheduler.computeNextRun(job)!;
			expect(next).toBeInstanceOf(Date);
			expect(next.getTime()).toBeGreaterThan(Date.now());
		} finally {
			scheduler.stop();
		}
	});

	it("once: returns the future target timestamp", () => {
		const scheduler = new CronScheduler(makeStorage(), makePi(), makeCtx());
		const target = new Date(Date.now() + 60000);
		const next = scheduler.computeNextRun(exampleJob({ type: "once", schedule: target.toISOString() }));
		expect(next?.toISOString()).toBe(target.toISOString());
	});

	it("once: past or disabled targets yield null", () => {
		const scheduler = new CronScheduler(makeStorage(), makePi(), makeCtx());
		const past = new Date(Date.now() - 60000).toISOString();
		expect(scheduler.computeNextRun(exampleJob({ type: "once", schedule: past }))).toBeNull();
		expect(
			scheduler.computeNextRun(exampleJob({ type: "once", schedule: new Date(Date.now() + 60000).toISOString(), enabled: false })),
		).toBeNull();
	});

	it("interval: lastRun + intervalMs", () => {
		const scheduler = new CronScheduler(makeStorage(), makePi(), makeCtx());
		const lastRun = new Date(Date.now() - 30000).toISOString();
		const next = scheduler.computeNextRun(exampleJob({ type: "interval", schedule: "1m", intervalMs: 60000, lastRun }));
		expect(next).toBeInstanceOf(Date);
		// ~30s from now (lastRun + 60s), clamped to now at minimum.
		const inMs = next!.getTime() - Date.now();
		expect(inMs).toBeGreaterThan(20000);
		expect(inMs).toBeLessThan(40000);
	});

	it("interval: null before the first run", () => {
		const scheduler = new CronScheduler(makeStorage(), makePi(), makeCtx());
		expect(scheduler.computeNextRun(exampleJob({ type: "interval", schedule: "1m", intervalMs: 60000 }))).toBeNull();
	});
});

describe("CronScheduler — cleanupDisabledJobs", () => {
	it("removes own + unbound disabled jobs, preserves foreign and enabled", () => {
		const pi = makePi();
		const mine = exampleJob({ id: "mine", enabled: false, session: "session-A" });
		const foreign = exampleJob({ id: "foreign", enabled: false, session: "session-B" });
		const unbound = exampleJob({ id: "unbound", enabled: false });
		const enabled = exampleJob({ id: "live", enabled: true, session: "session-A" });
		const storage = makeStorage([mine, foreign, unbound, enabled]);
		const scheduler = new CronScheduler(storage, pi, makeCtx("session-A"));

		const removed = scheduler.cleanupDisabledJobs("session-A");

		expect(removed.map((j: CronJob) => j.id).sort()).toEqual(["mine", "unbound"]);
		expect(storage.getJob("mine")).toBeUndefined();
		expect(storage.getJob("unbound")).toBeUndefined();
		expect(storage.getJob("foreign")).toBeDefined();
		expect(storage.getJob("live")).toBeDefined();
	});
});

describe("CronScheduler — cleanupSpentOnceJobs (what session exit does on its own)", () => {
	it("removes the one-shots that already fired, disabled or not yet fired ones and recurring ones stay", () => {
		// Regression: session exit removed every disabled job, so a recurring job that
		// the user had switched off to pause it was gone for good after a restart.
		const ran = new Date().toISOString();
		const spent = exampleJob({ id: "spent", type: "once", enabled: false, lastRun: ran, runCount: 1, session: "session-A" });
		const spentUnbound = exampleJob({ id: "spent-unbound", type: "once", enabled: false, lastRun: ran, runCount: 1 });
		const spentForeign = exampleJob({ id: "spent-foreign", type: "once", enabled: false, lastRun: ran, runCount: 1, session: "session-B" });
		const postponed = exampleJob({ id: "postponed", type: "once", enabled: false, session: "session-A" });
		const pausedRecurring = exampleJob({
			id: "paused",
			type: "cron",
			schedule: "0 0 9 * * 1",
			enabled: false,
			lastRun: ran,
			runCount: 7,
			session: "session-A",
		});
		const live = exampleJob({ id: "live", type: "once", lastRun: ran, runCount: 1, session: "session-A" });
		const storage = makeStorage([spent, spentUnbound, spentForeign, postponed, pausedRecurring, live]);
		const scheduler = new CronScheduler(storage, makePi(), makeCtx("session-A"));

		const removed = scheduler.cleanupSpentOnceJobs("session-A");

		expect(removed.map((j: CronJob) => j.id).sort()).toEqual(["spent", "spent-unbound"]);
		expect(
			storage
				.getAllJobs()
				.map((j: CronJob) => j.id)
				.sort(),
		).toEqual(["live", "paused", "postponed", "spent-foreign"]);
	});
});

describe("CronScheduler — inline delivery waits for a busy session", () => {
	beforeEach(() => {
		mockRunSubagentOnce.mockReset();
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("delivers immediately when the session is idle", async () => {
		const pi = makePi();
		const scheduler = new CronScheduler(makeStorage([exampleJob()]), pi, makeCtx());

		await (scheduler as any).executeJob(exampleJob());

		expect(pi.sendMessage).toHaveBeenCalledOnce();
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("queues the prompt as a follow-up while an agent run is active (no waiting)", async () => {
		const pi = makePi();
		const ctx = makeCtx("test-session", { isIdle: () => false, signal: new AbortController().signal });
		const scheduler = new CronScheduler(makeStorage([exampleJob()]), pi, ctx);

		await (scheduler as any).executeJob(exampleJob());

		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(pi.sendUserMessage).toHaveBeenCalledWith("do the thing", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it("defers slash commands while an agent run is active, then delivers once idle", async () => {
		const pi = makePi();
		let idle = false;
		const ctx = makeCtx("test-session", { isIdle: () => idle, signal: new AbortController().signal });
		const job = exampleJob({ prompt: "/batch test.md --dry-run" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(job);
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(pi.sendUserMessage).not.toHaveBeenCalled();

		idle = true;
		ctx.signal = undefined;
		vi.advanceTimersByTime(1000);
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(pi.sendUserMessage).toHaveBeenCalledWith("/batch test.md --dry-run", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
		// Slash commands handled by extensions do not emit `agent_settled`, so they are not tracked in `inFlight`.
		expect(
			scheduler.isInsideScheduledPrompt({
				getBranch: () => [
					{
						type: "message",
						id: "m1",
						parentId: null,
						timestamp: "",
						message: { role: "user", content: "/batch test.md --dry-run", timestamp: 0 },
					},
				],
			}),
		).toBe(false);
	});

	it("defers while pi is busy with a non-agent operation, then delivers once idle", async () => {
		const pi = makePi();
		let idle = false; // compaction / branch summary in flight: not idle, no agent run
		const ctx = makeCtx("test-session", { isIdle: () => idle });
		const job = exampleJob();
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(job);
		// Nothing was sent into the rejecting window and nothing was booked as run.
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
		expect(storage.getJob("job-1").lastStatus).toBeUndefined();

		vi.advanceTimersByTime(999);
		expect(pi.sendUserMessage).not.toHaveBeenCalled();

		idle = true;
		vi.advanceTimersByTime(1);
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(pi.sendUserMessage).toHaveBeenCalledWith("do the thing", {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
		// Marker lands right before the prompt, as in the immediate path.
		expect(pi.sendMessage.mock.calls[0][0].details.prompt).toBe("do the thing");
		expect(storage.getJob("job-1")).toMatchObject({ lastStatus: "success", runCount: 1 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps polling until the session accepts the prompt", async () => {
		const pi = makePi();
		const idle = false;
		const ctx = makeCtx("test-session", { isIdle: () => idle });
		const scheduler = new CronScheduler(makeStorage([exampleJob()]), pi, ctx);

		await (scheduler as any).executeJob(exampleJob());
		vi.advanceTimersByTime(5000);
		expect(pi.sendUserMessage).not.toHaveBeenCalled();

		// An agent run starts: pi can now take the prompt as a follow-up.
		ctx.signal = new AbortController().signal;
		vi.advanceTimersByTime(1000);
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
	});

	it("coalesces repeated fires of the same job while the prompt is waiting", async () => {
		const pi = makePi();
		let idle = false;
		const ctx = makeCtx("test-session", { isIdle: () => idle });
		const job = exampleJob({ type: "interval", schedule: "1s", intervalMs: 1000 });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(job);
		await (scheduler as any).executeJob(job);
		await (scheduler as any).executeJob(job);
		expect(vi.getTimerCount()).toBe(1); // one waiter per job

		idle = true;
		vi.advanceTimersByTime(1000);
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(storage.getJob("job-1").runCount).toBe(1);
	});

	it("still delivers a one-shot prompt that was deferred past its auto-disable", async () => {
		const pi = makePi();
		let idle = false;
		const ctx = makeCtx("test-session", { isIdle: () => idle });
		const job = exampleJob({ type: "once", schedule: "2099-01-01T00:00:00.000Z" });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(job);
		// What the one-shot timer does right after executeJob() returns.
		storage.updateJob("job-1", { enabled: false });

		idle = true;
		vi.advanceTimersByTime(1000);
		expect(pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(storage.getJob("job-1")).toMatchObject({ enabled: false, lastStatus: "success", runCount: 1 });
	});

	it("stop() drops prompts that are still waiting", async () => {
		const pi = makePi();
		const ctx = makeCtx("test-session", { isIdle: () => false });
		const storage = makeStorage([exampleJob()]);
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(exampleJob());
		scheduler.stop();
		await vi.advanceTimersByTimeAsync(5000);

		expect(pi.sendUserMessage).not.toHaveBeenCalled();
		expect(storage.getJob("job-1").lastStatus).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("removeJob() and updateJob() cancel a waiting prompt", async () => {
		const pi = makePi();
		const ctx = makeCtx("test-session", { isIdle: () => false });
		const storage = makeStorage([exampleJob({ id: "a" }), exampleJob({ id: "b" })]);
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(exampleJob({ id: "a" }));
		await (scheduler as any).executeJob(exampleJob({ id: "b" }));
		expect(vi.getTimerCount()).toBe(2);

		scheduler.removeJob("a");
		scheduler.updateJob("b", { ...exampleJob({ id: "b", enabled: false }), enabled: false });
		expect(vi.getTimerCount()).toBe(0);

		await vi.advanceTimersByTimeAsync(5000);
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("does not lose run counts when two fires of one job complete back-to-back", async () => {
		const pi = makePi();
		const job = exampleJob({ type: "interval", schedule: "1s", intervalMs: 1000 });
		const storage = makeStorage([job]);
		const scheduler = new CronScheduler(storage, pi, makeCtx());

		// Both fires read the same snapshot (runCount 0) before either write lands.
		await Promise.all([(scheduler as any).executeJob(job), (scheduler as any).executeJob(job)]);

		expect(storage.getJob("job-1").runCount).toBe(2);
	});

	it("records an error and no run when the delivery itself throws", async () => {
		const pi = makePi();
		pi.sendUserMessage = vi.fn(() => {
			throw new Error("stale pi");
		});
		const job = exampleJob();
		const storage = makeStorage([job]);
		const ctx = makeCtx();
		const scheduler = new CronScheduler(storage, pi, ctx);

		await (scheduler as any).executeJob(job);

		expect(storage.getJob("job-1")).toMatchObject({ lastStatus: "error", runCount: 0 });
		expect(ctx.ui.notify).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("CronScheduler — long waits", () => {
	const DAY = 86_400_000;
	/** The longest delay Node's timers hold; anything above is clamped to 1 ms. */
	const MAX_TIMER_MS = 2 ** 31 - 1;
	const farAhead = (days: number) => new Date(Date.now() + days * DAY).toISOString();

	it("never arms a timer longer than a timer can hold", () => {
		vi.useFakeTimers();
		try {
			// Recorded around the fake timers the scheduler will go through.
			const delays: number[] = [];
			for (const name of ["setTimeout", "setInterval"] as const) {
				const fake = globalThis[name] as (fn: () => void, ms?: number, ...rest: unknown[]) => unknown;
				vi.spyOn(globalThis, name).mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
					delays.push(ms ?? 0);
					return fake(fn, ms, ...rest);
				}) as (typeof globalThis)[typeof name]);
			}
			const jobs = [
				exampleJob({ id: "far", type: "once", schedule: farAhead(400) }),
				exampleJob({ id: "monthly", type: "interval", schedule: "24d", intervalMs: 24 * DAY }),
			];
			const scheduler = new CronScheduler(makeStorage(jobs), makePi(), makeCtx());
			scheduler.start();
			scheduler.stop();

			// Regression: a one-shot 30 days out was handed to setTimeout as 2_592_000_000 ms.
			expect(delays.length).toBeGreaterThanOrEqual(2);
			for (const delay of delays) expect(delay).toBeLessThanOrEqual(MAX_TIMER_MS);
		} finally {
			vi.restoreAllMocks();
			vi.useRealTimers();
		}
	});

	it("a one-shot a month out waits in stretches, then fires exactly once and is spent", () => {
		vi.useFakeTimers();
		try {
			const job = exampleJob({ type: "once", schedule: farAhead(30) });
			const storage = makeStorage([job]);
			const pi = makePi();
			const scheduler = new CronScheduler(storage, pi, makeCtx());
			scheduler.start();

			vi.advanceTimersByTime(29 * DAY);
			expect(pi.sendUserMessage).not.toHaveBeenCalled();
			expect(storage.getJob("job-1")?.enabled).toBe(true);

			vi.advanceTimersByTime(1 * DAY + 1000);
			expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
			expect(pi.sendUserMessage).toHaveBeenCalledWith("do the thing", {
				deliverAs: "followUp",
				expandPromptTemplates: true,
			});
			// Ran once, so it is disabled, and nothing is left to fire a second time.
			expect(storage.getJob("job-1")?.enabled).toBe(false);
			vi.advanceTimersByTime(30 * DAY);
			expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

			scheduler.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("stop() cancels a long wait in the middle of its stretches", () => {
		vi.useFakeTimers();
		try {
			const pi = makePi();
			const scheduler = new CronScheduler(makeStorage([exampleJob({ type: "once", schedule: farAhead(60) })]), pi, makeCtx());
			scheduler.start();
			vi.advanceTimersByTime(25 * DAY);
			scheduler.stop();
			vi.advanceTimersByTime(60 * DAY);
			expect(pi.sendUserMessage).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});
