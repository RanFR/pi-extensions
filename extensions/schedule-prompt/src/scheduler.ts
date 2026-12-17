import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import type { CronStorage } from "./storage.ts";
import { runSubagentOnce, type SubagentResult } from "./subagent.ts";
import type { CronChangeEvent, CronJob, CronJobStatus, CronJobType, ScheduledPromptDetails } from "./types.ts";

/** Result of `CronScheduler.validateSchedule`. On success, `schedule` is the
 *  resolved form to persist (ISO for `once`, original for `cron`/`interval`). */
type ValidateScheduleResult = { ok: true; schedule: string; intervalMs?: number } | { ok: false; error: string };

/** Result of cron expression validation. On success, `normalized` is the
 *  canonical 6-field form to persist (5-field unix input gets an explicit `0`
 *  seconds field prepended). */
type CronExpressionValidation = { valid: true; normalized: string } | { valid: false; error: string };

const SUBAGENT_OUTPUT_SNIPPET_LENGTH = 500;

/** How often a scheduled prompt that pi could not accept yet is retried. */
const DELIVERY_RETRY_MS = 1000;

/** Minimum allowed interval for repeating interval jobs (prevents runaway queues). */
const MIN_INTERVAL_MS = 30 * 1000;

/** Milliseconds per unit accepted by relative-time and interval strings. */
const UNIT_MS: Record<string, number> = {
	s: 1000,
	m: 60 * 1000,
	h: 60 * 60 * 1000,
	d: 24 * 60 * 60 * 1000,
};

/**
 * The longest delay Node's timers hold. Anything above it is clamped to 1 ms with a
 * TimeoutOverflowWarning, so a one-shot a month out would fire at once and a month-long
 * interval would send its prompt thousands of times a second.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Truncate `text` to `SUBAGENT_OUTPUT_SNIPPET_LENGTH`, appending an ellipsis if cut. */
function snippet(text: string): string {
	return text.length > SUBAGENT_OUTPUT_SNIPPET_LENGTH ? `${text.slice(0, SUBAGENT_OUTPUT_SNIPPET_LENGTH)}…` : text;
}

/** Human-readable message for an unknown error value. */
function errMsg(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Text of a user turn: pi stores it as a string or as an array of content parts. */
function userMessageText(content: UserMessage["content"]): string {
	return typeof content === "string"
		? content
		: content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("");
}

/**
 * Manages cron job scheduling and execution
 */
export class CronScheduler {
	private jobs = new Map<string, Cron>();
	/** Both `setInterval` handles and one-shot `setTimeout` handles. */
	private timers = new Map<string, ReturnType<typeof setInterval>>();
	/** Inline prompts waiting for pi to accept them (see `deliverInline`), by job id. */
	private pendingDeliveries = new Map<string, ReturnType<typeof setTimeout>>();
	private activeSubagents = new Set<AbortController>();
	/** Texts of the prompts handed to pi whose turns have not ended yet. This is the
	 *  state behind the recursion guard — see `isInsideScheduledPrompt`. */
	private inFlight = new Set<string>();
	/** True briefly while a slash-prefixed prompt is being handed to pi, so if it
	 *  expands as a prompt template into an LLM turn (`before_agent_start`), we track
	 *  the expanded text in `inFlight` without leaking entries for extension commands. */
	private awaitingSlashTurn = false;
	private slashDispatchTimer?: ReturnType<typeof setTimeout>;
	/** Cancels the `agent_settled` subscription; held only between start() and stop(). */
	private unsubscribeAgentSettled?: () => void;
	private unsubscribeBeforeAgentStart?: () => void;
	/** True between stop() and the next start(). Guards against croner ticks
	 *  that were already dispatched into the event loop when stop() ran — after
	 *  stop() the owning pi runtime may be stale (session switch/reload) and
	 *  firing would throw or write state on behalf of a dead session. */
	private stopped = false;
	private readonly storage: CronStorage;
	private readonly pi: ExtensionAPI;
	private readonly ctx: ExtensionContext;

	constructor(storage: CronStorage, pi: ExtensionAPI, ctx: ExtensionContext) {
		this.storage = storage;
		this.pi = pi;
		this.ctx = ctx;
	}

	/**
	 * Schedule all enabled jobs loaded for this session — see `isLoadedFor`.
	 * Foreign-session jobs are skipped so two pis in the same cwd don't double-fire.
	 *
	 * Also clears stale `lastStatus: "running"` from an interrupted prior run of
	 * *this* session (process kill, abort) — otherwise the widget sticks on `⟳`
	 * until the cron next fires. Other sessions' flags are theirs to manage.
	 */
	start(): void {
		this.stopped = false;
		// `agent_settled` is pi's final-idle signal. Once it fires, every prompt this
		// scheduler has handed over has run — follow-ups included, they continue the
		// same run — so none is in flight any more.
		this.unsubscribeAgentSettled ??= this.pi.on("agent_settled", () => {
			this.inFlight.clear();
		});
		this.unsubscribeBeforeAgentStart ??= this.pi.on("before_agent_start", (event) => {
			if (this.awaitingSlashTurn && event.messageType === "user" && event.prompt) {
				this.inFlight.add(event.prompt);
				this.clearSlashDispatch();
			}
		});
		const mySessionId = this.ctx.sessionManager.getSessionId();
		for (const job of this.storage.getAllJobs()) {
			if (!CronScheduler.isLoadedFor(job, mySessionId)) continue;
			if (job.lastStatus === "running") {
				this.storage.updateJob(job.id, { lastStatus: undefined });
			}
			if (job.enabled) {
				this.scheduleJob(job);
			}
		}
	}

	/** Unbound jobs (no `session` field) load for everyone. */
	static isLoadedFor(job: CronJob, sessionId: string | undefined): boolean {
		return !job.session || job.session === sessionId;
	}

	/**
	 * Stop all scheduled jobs
	 */
	stop(): void {
		this.stopped = true;

		// Stop all cron jobs
		for (const cron of this.jobs.values()) {
			cron.stop();
		}
		this.jobs.clear();

		// Clear all timers (intervals and one-shot timeouts alike)
		for (const timer of this.timers.values()) {
			clearInterval(timer);
		}
		this.timers.clear();

		// Prompts still waiting for pi to accept them die with the session — nothing is
		// queued across sessions, same as a job whose time never came.
		for (const timer of this.pendingDeliveries.values()) {
			clearTimeout(timer);
		}
		this.pendingDeliveries.clear();

		// Abort any in-flight subagent runs so they don't keep streaming or post
		// markers against a stale pi reference after session shutdown.
		for (const controller of this.activeSubagents) {
			controller.abort();
		}
		this.activeSubagents.clear();

		// Whatever was in flight died with the session; a stopped scheduler must not
		// keep a handler on the runtime it no longer serves.
		this.inFlight.clear();
		this.clearSlashDispatch();
		this.unsubscribeAgentSettled?.();
		this.unsubscribeAgentSettled = undefined;
		this.unsubscribeBeforeAgentStart?.();
		this.unsubscribeBeforeAgentStart = undefined;
	}

	/**
	 * Add and schedule a new job
	 */
	addJob(job: CronJob): void {
		if (job.enabled) {
			this.scheduleJob(job);
		}
		this.emitChange({ type: "add", job });
	}

	/**
	 * Remove and unschedule a job
	 */
	removeJob(id: string): void {
		this.cancelPendingDelivery(id);
		this.unscheduleJob(id);
		this.emitChange({ type: "remove", jobId: id });
	}

	/**
	 * Update a job (reschedule if needed)
	 */
	updateJob(id: string, updated: CronJob): void {
		// The job definition changed by an explicit action: a prompt still waiting to be
		// delivered belongs to the old definition and must not surface later.
		this.cancelPendingDelivery(id);
		this.unscheduleJob(id);
		if (updated.enabled) {
			this.scheduleJob(updated);
		}
		this.emitChange({ type: "update", job: updated });
	}

	/** Remove every disabled job this session loads (own + unbound). Foreign
	 *  sessions' disabled jobs are theirs to clean up. Returns the removed jobs.
	 *  The explicit cleanup: the tool's `cleanup` action and the Jobs view. */
	cleanupDisabledJobs(sessionId: string | undefined): CronJob[] {
		return this.removeJobs(this.storage.getAllJobs().filter((job) => !job.enabled && CronScheduler.isLoadedFor(job, sessionId)));
	}

	/** Remove the one-shots that already fired and are disabled now. This is what a
	 *  session does on its own when it ends or is replaced: such a job can never be
	 *  worth keeping, while a recurring job that a person switched off to pause it,
	 *  or a one-shot switched off before it fired, is theirs to remove. */
	cleanupSpentOnceJobs(sessionId: string | undefined): CronJob[] {
		return this.removeJobs(
			this.storage
				.getAllJobs()
				.filter((job) => !job.enabled && job.type === "once" && job.lastRun !== undefined && CronScheduler.isLoadedFor(job, sessionId)),
		);
	}

	/** Removes each job from the store and from the schedule. */
	private removeJobs(jobs: CronJob[]): CronJob[] {
		for (const job of jobs) {
			this.storage.removeJob(job.id);
			this.removeJob(job.id);
		}
		return jobs;
	}

	/**
	 * Whether the turn in progress was started by a prompt this scheduler delivered —
	 * the recursion guard behind the tool's refusal of `add`.
	 *
	 * Walks back on the active branch to the latest user message and asks whether its
	 * text is still in flight. A prompt delivered into a busy session runs as a
	 * follow-up, long after its marker was appended and with whole turns in between —
	 * other scheduled prompts queued ahead of it, the user's steering — so looking
	 * for the marker next to the prompt loses exactly the prompts that piled up. The
	 * text cannot get separated that way: a delivered prompt stays in the set until
	 * the agent settles, and no turn outlives that.
	 */
	isInsideScheduledPrompt(sessionManager: { getBranch(): SessionEntry[] }): boolean {
		if (this.inFlight.size === 0) return false;
		const branch = sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			return this.inFlight.has(userMessageText(entry.message.content));
		}
		return false;
	}

	/** Best-effort next-run time for any job type:
	 *  - cron: the live croner handle
	 *  - once: the (future) target timestamp itself
	 *  - interval: lastRun + intervalMs (null until the first run) */
	computeNextRun(job: CronJob): Date | null {
		const live = this.cronNextRun(job.id);
		if (live) return live;

		if (!job.enabled) return null;
		if (job.type === "once") {
			const date = new Date(job.schedule);
			return Number.isNaN(date.getTime()) || date.getTime() <= Date.now() ? null : date;
		}
		if (job.type === "interval" && job.intervalMs && job.lastRun) {
			const base = new Date(job.lastRun).getTime();
			if (Number.isNaN(base)) return null;
			return new Date(Math.max(base + job.intervalMs, Date.now()));
		}
		return null;
	}

	/**
	 * Schedule a single job
	 */
	private scheduleJob(job: CronJob): void {
		try {
			if (job.type === "interval" && job.intervalMs) {
				// Interval-based scheduling
				const interval = setInterval(() => {
					this.fire(job);
				}, job.intervalMs);
				this.timers.set(job.id, interval);
			} else if (job.type === "once") {
				// One-shot execution at a specific time
				const delay = new Date(job.schedule).getTime() - Date.now();

				if (delay > 0) {
					this.armLater(job.id, delay, () => {
						this.fire(job);
						// Auto-disable one-shot jobs after execution
						this.storage.updateJob(job.id, { enabled: false });
						this.emitChange({ type: "update", job: { ...job, enabled: false } });
					});
				} else {
					// Job is in the past — disable it and tell the user via the TUI.
					this.notifyUser(`Job "${job.name}" is scheduled in the past (${job.schedule}) — disabled`, "warning");
					this.storage.updateJob(job.id, {
						enabled: false,
						lastStatus: "error",
					});
					this.emitChange({
						type: "error",
						jobId: job.id,
						error: `Scheduled time ${job.schedule} is in the past`,
					});
				}
			} else {
				// Standard cron expression
				const cron = new Cron(job.schedule, () => {
					this.fire(job);
				});
				this.jobs.set(job.id, cron);
			}
		} catch (error) {
			this.notifyUser(`Failed to schedule job ${job.id}: ${errMsg(error)}`, "error");
			this.emitChange({
				type: "error",
				jobId: job.id,
				error: errMsg(error),
			});
		}
	}

	/**
	 * Runs `fire` once, `delayMs` from now, in stretches a timer can hold (see
	 * {@link MAX_TIMER_MS}). Each stretch replaces the previous one under the same id, so
	 * stop(), removeJob() and updateJob() cancel a long wait exactly like a short one.
	 */
	private armLater(id: string, delayMs: number, fire: () => void): void {
		const arm = (remaining: number) => {
			const stretch = Math.min(remaining, MAX_TIMER_MS);
			this.timers.set(
				id,
				setTimeout(() => {
					const rest = remaining - stretch;
					if (rest > 0) arm(rest);
					else fire();
				}, stretch),
			);
		};
		arm(delayMs);
	}

	/**
	 * Unschedule a job
	 */
	private unscheduleJob(id: string): void {
		const cron = this.jobs.get(id);
		if (cron) {
			cron.stop();
			this.jobs.delete(id);
		}

		const timer = this.timers.get(id);
		if (timer) {
			clearInterval(timer);
			this.timers.delete(id);
		}
	}

	/** Next run of a cron job straight from its live croner handle; null for
	 *  timer-based jobs and for jobs that are not scheduled. */
	private cronNextRun(id: string): Date | null {
		return this.jobs.get(id)?.nextRun() ?? null;
	}

	/**
	 * Runs a job from a timer or a croner tick, and keeps a failure here. `executeJob()` rejects
	 * on a context pi has replaced or a store that cannot be written; from a timer there is
	 * nobody to report to, and an unhandled rejection takes the whole of pi down.
	 */
	private fire(job: CronJob): void {
		this.executeJob(job).catch((error) => {
			if (this.stopped) return;
			this.notifyUser(`Failed to execute job ${job.id}: ${errMsg(error)}`, "error");
			this.emitChange({ type: "error", jobId: job.id, error: errMsg(error) });
		});
	}

	/**
	 * Execute a job's prompt
	 */
	private async executeJob(staleJob: CronJob): Promise<void> {
		// Scheduler was stopped (session shutdown / switch / reload) while this
		// tick sat in the event loop — the owning runtime may be stale. Drop it.
		if (this.stopped) return;

		// Re-read before firing — the closure-captured job is stale if storage was
		// edited mid-tick (removed, disabled, prompt updated, or `session` rebound
		// by hand-edit). Gate AND execute on the same fresh snapshot so an update
		// between ticks takes effect on the very next fire.
		const job = this.storage.getJob(staleJob.id);
		if (!job?.enabled) return;
		if (!CronScheduler.isLoadedFor(job, this.ctx.sessionManager.getSessionId())) return;

		if (job.model) {
			this.executeJobInSubagent(job);
			return;
		}

		this.deliverInline(job);
	}

	/**
	 * Hand an inline job's prompt to the main agent: a visible-only marker, then the
	 * prompt itself. Returns immediately. In an idle session the two land back to back;
	 * in a busy one pi appends the marker when the current turn ends and starts the
	 * prompt as a follow-up once the run is over.
	 *
	 * pi refuses new prompts while the session is busy with something that is not an
	 * agent run — manual compaction, a `/tree` branch summary, a run that is still
	 * starting ("Cannot submit a prompt while compaction is in progress"). The
	 * rejection only surfaces as a generic extension error and the prompt is lost, so
	 * probe first and retry each second until pi can take it. A live agent run is fine:
	 * pi queues the prompt as a follow-up, exactly as before.
	 */
	private clearSlashDispatch(): void {
		this.awaitingSlashTurn = false;
		if (this.slashDispatchTimer) {
			clearTimeout(this.slashDispatchTimer);
			this.slashDispatchTimer = undefined;
		}
	}

	private deliverInline(job: CronJob): void {
		try {
			const isSlashCommand = job.prompt.startsWith("/");
			const sessionState = this.probeSession();
			// Extension commands execute immediately in pi even while streaming (bypassing
			// `deliverAs: "followUp"`), which would interrupt an active turn — e.g. `/batch`
			// switches sessions. Defer slash-prefixed prompts until the session is idle.
			if (sessionState === "busy" || (isSlashCommand && sessionState === "running")) {
				this.deferInline(job);
				return;
			}

			// Visible-only marker. The renderer reads from `details`, so `content`
			// is intentionally empty — putting the prompt text in `content` would
			// inject it into the LLM context a second time alongside the
			// `sendUserMessage` delivery below, producing duplicate turns /
			// "PROMPT\n\nPROMPT" rendering when the agent was streaming at fire
			// time.
			//
			// `triggerTurn: false` keeps the marker display-only in every session state.
			// Sent without options while the agent is streaming, pi steers it into the
			// running turn, and the agent loop answers every steered message with a
			// model call: the empty marker made pi send a request whose transcript
			// ended on an assistant message, and the agent produced a stray reply for
			// each fire that landed in a busy session. With the flag, an idle session
			// appends the marker at once (it shows right before the user message) and a
			// streaming one appends it when the current turn ends — no model call
			// either way.
			this.pi.sendMessage(
				{
					customType: "scheduled_prompt",
					content: [],
					display: true,
					details: { jobId: job.id, jobName: job.name, prompt: job.prompt },
				},
				{ triggerTurn: false },
			);

			// Then send the actual prompt to the agent — this is the single LLM-visible delivery.
			// `expandPromptTemplates: true` lets scheduled prompts dispatch extension commands
			// (such as `/batch ...`), skills, and prompt templates just like manual user input.
			if (isSlashCommand) {
				this.awaitingSlashTurn = true;
				if (this.slashDispatchTimer) clearTimeout(this.slashDispatchTimer);
				this.slashDispatchTimer = setTimeout(() => this.clearSlashDispatch(), 0);
			}
			this.pi.sendUserMessage(job.prompt, { deliverAs: "followUp", expandPromptTemplates: true });
			// Only now is the prompt on its way: a throw above must leave nothing in flight.
			// Slash commands handled by an extension do not trigger an LLM turn (and therefore
			// never emit `agent_settled`), so skip tracking them directly; prompt templates
			// that expand into a turn are captured by the `before_agent_start` handler above.
			if (!isSlashCommand) {
				this.inFlight.add(job.prompt);
			}

			// Single storage write of an inline fire. No "running" state exists for it,
			// in memory or on disk: the delivery is over before anything could observe
			// one, so the first persisted status is already terminal. (Subagent runs
			// do persist `lastStatus: "running"`: they are long-lived.)
			this.recordRun(job, "success");

			this.emitChange({ type: "fire", job });
		} catch (error) {
			this.clearSlashDispatch();
			// A stale ctx (session replaced underneath a deferred delivery) throws here;
			// nothing of the old session may be written or shown any more.
			if (!this.stopped) {
				this.notifyUser(`Failed to execute job ${job.id}: ${errMsg(error)}`, "error");
				this.recordRun(job, "error");
				this.emitChange({
					type: "error",
					jobId: job.id,
					error: errMsg(error),
				});
			}
		}
	}

	/**
	 * Whether pi can take a new prompt right now:
	 * - `idle`: deliver immediately.
	 * - `running`: an agent run is active; pi queues the prompt as a follow-up.
	 * - `busy`: compaction, a branch summary or a run that is still starting holds the
	 *   session; `prompt()` rejects input in that window, so wait.
	 *
	 * `ctx.signal` is the live agent run's abort signal — undefined whenever no run is
	 * active — and is what tells the two busy states apart.
	 */
	private probeSession(): "idle" | "running" | "busy" {
		if (this.ctx.isIdle()) return "idle";
		return this.ctx.signal !== undefined ? "running" : "busy";
	}

	/** Retry a prompt pi could not accept yet. One waiter per job: an interval job
	 * firing again while its previous prompt still waits coalesces instead of piling
	 * up identical prompts. `stop()`, `removeJob()` and `updateJob()` cancel the wait. */
	private deferInline(job: CronJob): void {
		if (this.pendingDeliveries.has(job.id)) return;
		const timer = setTimeout(() => {
			this.pendingDeliveries.delete(job.id);
			if (this.stopped) return;
			this.deliverInline(job);
		}, DELIVERY_RETRY_MS);
		this.pendingDeliveries.set(job.id, timer);
	}

	private cancelPendingDelivery(id: string): void {
		const timer = this.pendingDeliveries.get(id);
		if (timer) {
			clearTimeout(timer);
			this.pendingDeliveries.delete(id);
		}
	}

	/**
	 * The single terminal stats write of a fire: last run time, status, and — on
	 * success — the run counter. The counter is read at write time so overlapping
	 * runs (a slow subagent, a deferred delivery) cannot lose increments. The next
	 * run is not stored: it is always read off the live schedule (`computeNextRun`),
	 * so a stored copy would only ever go stale.
	 */
	private recordRun(job: CronJob, status: CronJobStatus): void {
		const current = this.storage.getJob(job.id);
		this.storage.updateJob(job.id, {
			lastRun: new Date().toISOString(),
			lastStatus: status,
			...(status === "success" ? { runCount: (current?.runCount ?? job.runCount ?? 0) + 1 } : {}),
		});
	}

	/**
	 * Run a job's prompt in a fresh in-process AgentSession with the chosen model.
	 * Fire-and-forget: the cron tick returns immediately so other jobs keep firing.
	 */
	private executeJobInSubagent(job: CronJob): void {
		const model = job.model!;
		this.storage.updateJob(job.id, { lastStatus: "running" });
		this.emitChange({ type: "fire", job });

		// Start marker needs non-empty content to prevent session poisoning.
		// Pi-ai's openai-completions provider filters out user messages with
		// empty content — if the marker lands right after an assistant message,
		// the conversation ends on assistant and Anthropic 400s.
		//
		// It only has to be shown. `triggerTurn: false` makes that hold in a busy
		// session too: without options pi steers a message sent while the agent is
		// streaming into the running turn, whose loop then treats the marker text as
		// a user message and answers it.
		this.pi.sendMessage(
			{
				customType: "scheduled_prompt",
				content: [{ type: "text", text: `🕐 Scheduled (subagent: ${model}): ${job.name}` }],
				display: true,
				details: {
					jobId: job.id,
					jobName: job.name,
					prompt: job.prompt,
					mode: "subagent_start",
					model,
				},
			},
			{ triggerTurn: false },
		);

		const controller = new AbortController();
		this.activeSubagents.add(controller);

		void (async () => {
			try {
				let result: SubagentResult;
				try {
					result = await runSubagentOnce(this.ctx, job.prompt, model, controller.signal, {
						extensions: job.extensions,
						skills: job.skills,
					});
				} finally {
					this.activeSubagents.delete(controller);
				}

				// Scheduler was stopped (session shutdown / switch / fork) while we were
				// running. Don't touch storage or post markers — pi may be invalidated.
				if (controller.signal.aborted || this.stopped) return;

				// Always advance the storage state to a terminal status BEFORE attempting
				// to post the marker. The marker is best-effort (pi may be invalidated
				// during teardown) and must never leave the job stuck in "running".
				if (result.ok) {
					const output = snippet(result.text.trim()) || "(subagent produced no text output)";
					this.recordRun(job, "success");
					this.emitChange({ type: "fire", job });
					this.postSubagentMarker(job, "subagent_done", output);
				} else {
					// Truncate the error the same way as the success snippet — verbose
					// API errors / stack traces would otherwise overflow the chat row.
					const error = snippet(result.error.trim()) || "(subagent failed with empty error)";
					this.recordRun(job, "error");
					this.emitChange({ type: "error", jobId: job.id, error });
					this.postSubagentMarker(job, "subagent_error", error);
				}
			} catch (error) {
				// Outer backstop: anything else (e.g. storage write failure) shouldn't
				// escape the IIFE as an unhandled rejection.
				this.notifyUser(`Subagent completion handler failed for job ${job.id}: ${errMsg(error)}`, "error");
			}
		})();
	}

	/**
	 * Post the marker that reports a finished subagent run, with `text` in `content`.
	 *
	 * `notify=true` adds followUp/triggerTurn so the snippet wakes the parent and it
	 * reacts to the result. Without it the marker only has to be shown, and
	 * `triggerTurn: false` makes that hold in a busy session as well: no options
	 * would let pi steer it into the running turn, whose loop then treats the result
	 * text as a user message and answers it — the wake-up the job did not ask for.
	 *
	 * `content` must be non-empty in both cases: pi-ai filters empty user messages,
	 * which leaves the conversation ending on assistant — Anthropic 400s (#10, #12).
	 * Best-effort: the job's storage state is already terminal.
	 */
	private postSubagentMarker(job: CronJob, mode: "subagent_done" | "subagent_error", text: string): void {
		const base = {
			jobId: job.id,
			jobName: job.name,
			prompt: job.prompt,
			mode,
			model: job.model,
		};
		const details: ScheduledPromptDetails = mode === "subagent_done" ? { ...base, output: text } : { ...base, error: text };
		try {
			this.pi.sendMessage(
				{
					customType: "scheduled_prompt",
					content: [{ type: "text", text }],
					display: true,
					details,
				},
				job.notify === true ? { deliverAs: "followUp", triggerTurn: true } : { triggerTurn: false },
			);
		} catch (error) {
			this.notifyUser(`Failed to post ${mode} marker for job ${job.id}: ${errMsg(error)}`, "error");
		}
	}

	/**
	 * Emit a change event via pi.events. Best-effort: `events.emit` asserts the
	 * extension runtime is active and throws once the session it belonged to
	 * has been switched/reloaded — at that point nobody is listening anyway, so
	 * the event is dropped instead of aborting whatever surrounds it.
	 */
	private emitChange(event: CronChangeEvent): void {
		try {
			this.pi.events.emit("cron:change", event);
		} catch {
			// Stale pi after session switch/reload — no subscribers to notify.
		}
	}

	/**
	 * Surface a user-facing message through pi's TUI. Never use console.* for
	 * anything the user should see: raw stdout writes bypass the TUI renderer
	 * and pile up as garbled text at the bottom of the screen while overlays
	 * (Jobs view, dialogs) are open. `ui.notify` integrates with rendering.
	 */
	private notifyUser(message: string, type: "info" | "warning" | "error"): void {
		try {
			this.ctx.ui.notify(`[schedule-prompt] ${message}`, type);
		} catch {
			// No interactive UI attached (e.g. headless mode) — nowhere to show it.
		}
	}

	/**
	 * Validate a cron expression and return the canonical 6-field form.
	 *
	 * Accepts the traditional 5-field unix format (minute hour dom month dow,
	 * no seconds) — which is what users habitually type and what croner's
	 * legacy mode runs anyway — by prepending an explicit `0` seconds field.
	 * 6-field expressions pass through unchanged.
	 */
	private static validateCronExpression(expression: string): CronExpressionValidation {
		const trimmed = expression.trim();
		const fields = trimmed.split(/\s+/);
		if (fields.length !== 5 && fields.length !== 6) {
			return {
				valid: false,
				error: `Cron expression must have 6 fields (second minute hour dom month dow); 5-field unix cron (no seconds) is also accepted, got ${fields.length}. Example: "0 * * * * *" for every minute`,
			};
		}
		const normalized = fields.length === 5 ? `0 ${trimmed}` : trimmed;

		try {
			// Parsing is all it takes: no callback, so croner starts no timer. Passing one
			// would schedule a job from inside the constructor that nothing ever stops.
			new Cron(normalized);
			return { valid: true, normalized };
		} catch (error) {
			return {
				valid: false,
				error: error instanceof Error ? error.message : "Invalid cron expression",
			};
		}
	}

	/**
	 * Parse relative time delta (e.g., "+10s", "+5m", "+1h")
	 * Returns ISO timestamp if valid, null otherwise
	 */
	private static parseRelativeTime(delta: string): string | null {
		const match = delta.match(/^\+(\d+)(s|m|h|d)$/);
		if (!match) return null;

		const ms = parseInt(match[1], 10) * UNIT_MS[match[2]];
		return new Date(Date.now() + ms).toISOString();
	}

	/**
	 * Parse interval string to milliseconds
	 */
	private static parseInterval(interval: string): number | null {
		const match = interval.match(/^(\d+)(s|m|h|d)$/);
		if (!match) return null;
		return parseInt(match[1], 10) * UNIT_MS[match[2]];
	}

	/**
	 * Validate and resolve a schedule string for the given type.
	 * Single source of truth shared by tool `add`/`update` and the UI command.
	 *
	 * - `cron`: validates the 6-field expression
	 * - `once`: relative time (`+10s`) names the ISO timestamp it amounts to now, and has no
	 *   minimum distance. An ISO timestamp is taken as it is and must be at least 5s away: by the
	 *   time the job is armed a nearer one may have passed, which time measured from now cannot.
	 *   Any distance is fine: the wait is made in stretches a timer can hold.
	 * - `interval`: accepts duration strings (`5m`, `1h`, `30s`) up to 24 days
	 */
	static validateSchedule(type: CronJobType, schedule: string): ValidateScheduleResult {
		if (type === "interval") {
			const intervalMs = CronScheduler.parseInterval(schedule);
			if (!intervalMs) {
				return {
					ok: false,
					error: `Invalid interval format: ${schedule}. Use format like '5m', '1h', '30s'`,
				};
			}
			if (intervalMs < MIN_INTERVAL_MS) {
				return {
					ok: false,
					error: `Interval too short (${schedule}): minimum is 30s`,
				};
			}
			if (intervalMs > MAX_TIMER_MS) {
				return {
					ok: false,
					error: `Interval is too long: ${schedule}. A timer can wait at most ${Math.floor(MAX_TIMER_MS / UNIT_MS.d)} days; for a longer period use a cron expression (for example '0 0 1 * *' for the first of each month).`,
				};
			}
			return { ok: true, schedule, intervalMs };
		}

		if (type === "once") {
			const relative = CronScheduler.parseRelativeTime(schedule);
			if (relative) {
				// `+0s` is now, which is the past by the time the job is armed.
				if (Date.parse(relative) <= Date.now()) {
					return { ok: false, error: `Relative time is not in the future: ${schedule}. Use at least +1s.` };
				}
				return { ok: true, schedule: relative };
			}

			const date = new Date(schedule);
			if (Number.isNaN(date.getTime())) {
				return {
					ok: false,
					error: `Invalid timestamp: ${schedule}. Use ISO format or relative time like '+10s', '+5m'`,
				};
			}
			const delay = date.getTime() - Date.now();
			if (delay < 0) {
				return {
					ok: false,
					error: `Timestamp is in the past: ${date.toISOString()}. Current time: ${new Date().toISOString()}`,
				};
			}
			if (delay < 5000) {
				return {
					ok: false,
					error: `Timestamp is too soon (${Math.round(delay / 1000)}s). For delays under 5s, use relative time like '+${Math.ceil(delay / 1000)}s' instead, or schedule at least 5s in the future.`,
				};
			}
			return { ok: true, schedule: date.toISOString() };
		}

		// cron
		const validation = CronScheduler.validateCronExpression(schedule);
		if (!validation.valid) {
			return { ok: false, error: `Invalid cron expression: ${validation.error}` };
		}
		return { ok: true, schedule: validation.normalized };
	}

	/**
	 * Render a resolved schedule as a short human-readable phrase.
	 * Used for confirm dialogs and the widget. `schedule` is the resolved form
	 * returned by `validateSchedule` (ISO for `once`).
	 */
	static describeSchedule(type: CronJobType, schedule: string): string {
		if (type === "interval") return `every ${schedule}`;
		if (type === "once") {
			const date = new Date(schedule);
			return Number.isNaN(date.getTime()) ? schedule : formatISOShort(date);
		}
		return humanizeCron(schedule);
	}
}

const HUMANIZED_CRON: Record<string, string> = {
	"* * * * * *": "every second",
	"0 * * * * *": "every minute",
	"0 */5 * * * *": "every 5 min",
	"0 */10 * * * *": "every 10 min",
	"0 */15 * * * *": "every 15 min",
	"0 */30 * * * *": "every 30 min",
	"0 0 * * * *": "every hour",
	"0 0 */2 * * *": "every 2 hours",
	"0 0 */3 * * *": "every 3 hours",
	"0 0 */6 * * *": "every 6 hours",
	"0 0 0 * * *": "daily",
	"0 0 0 * * 0": "weekly",
	"0 0 0 1 * *": "monthly",
	"0 0 9 * * 1-5": "9am weekdays",
	"0 0 0 * * 1-5": "weekdays",
	"0 0 0 * * 0,6": "weekends",
};

/** Human-readable form of a 6-field cron expression for common patterns.
 *  Falls back to the raw expression for anything not recognized — never
 *  guesses a wrong description. Callers truncate for column-width displays. */
export function humanizeCron(expression: string): string {
	const normalized = expression.trim();
	const known = HUMANIZED_CRON[normalized];
	if (known) return known;

	const everyMinutes = normalized.match(/^0 \*\/(\d+) \* \* \* \*$/);
	if (everyMinutes) return `every ${everyMinutes[1]} min`;

	const everyHours = normalized.match(/^0 0 \*\/(\d+) \* \* \*$/);
	if (everyHours) return `every ${everyHours[1]}h`;

	const dailyAt = normalized.match(/^0 0 (\d+) \* \* \*$/);
	if (dailyAt) return `daily at ${parseInt(dailyAt[1], 10)}:00`;

	return normalized;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Compact ISO timestamp render: "Feb 13 15:30". Returns the input unchanged
 *  if it doesn't parse as a date. */
export function formatISOShort(input: Date | string): string {
	const date = typeof input === "string" ? new Date(input) : input;
	if (Number.isNaN(date.getTime())) return String(input);
	const month = MONTHS[date.getMonth()];
	const day = date.getDate();
	const hours = date.getHours().toString().padStart(2, "0");
	const minutes = date.getMinutes().toString().padStart(2, "0");
	return `${month} ${day} ${hours}:${minutes}`;
}
