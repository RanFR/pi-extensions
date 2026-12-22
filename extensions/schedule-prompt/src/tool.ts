import type { AgentToolResult, ExtensionToolContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { messageOf } from "@pi-extensions/common";
import { nanoid } from "nanoid";
import { CronScheduler } from "./scheduler.ts";
import type { JobScope } from "./settings.ts";
import type { CronStorage } from "./storage.ts";
import { type CronJob, type CronJobType, type CronToolDetails, CronToolParams } from "./types.ts";

type Action = Params["action"];
/** What the model sends: the parameters as `CronToolParams` reads them. */
type Params = Parameters<ToolDefinition<typeof CronToolParams, CronToolDetails>["execute"]>[1];

/** What an action has to work with. */
interface Host {
	storage: CronStorage;
	scheduler: CronScheduler;
	/** The session the call came from. */
	ctx: ExtensionToolContext;
	/** Whether a new job is bound to this pi ("session") or to every pi in this directory ("workdir"). */
	getDefaultScope(): JobScope;
}

/** What an action answers: the text for the model, and what the UI and other extensions read off the result. */
interface Outcome {
	/** The text for the model, starting with ✓. */
	text: string;
	/** The jobs the action is about; none for a removal, whose job is gone. */
	jobs?: CronJob[];
	jobId?: string;
	jobName?: string;
}

type Handler = (params: Params, host: Host) => Outcome;

/** Human-readable one-liner describing a job's subagent configuration, as
 *  used by the `add` confirmation and the `list` output. */
function describeJobModel(job: CronJob): string {
	if (!job.model) return "";
	const extras = [job.notify ? "notifies parent" : "", job.extensions ? "extensions" : "", job.skills ? "skills" : ""].filter(Boolean).join(", ");
	return `Model: ${job.model} (runs in subagent${extras ? `, ${extras}` : ""})`;
}

/** The job `jobId` names, or an error naming the action that needed it. */
function requireJob(storage: CronStorage, jobId: string | undefined, action: string): CronJob {
	if (!jobId) throw new Error(`jobId is required for ${action} action`);
	const job = storage.getJob(jobId);
	if (!job) throw new Error(`Job not found: ${jobId}`);
	return job;
}

/** Defense-in-depth — the schema also enforces minLength: 1, but tool callers can bypass the schema by passing params directly. */
function requireNonEmptyModel(model: string | undefined, hint = " Omit the field for inline (no-model) jobs."): void {
	if (model !== undefined && model.length === 0) throw new Error(`'model' must be a non-empty string.${hint}`);
}

/** The schedule as it is stored and timed: a relative time (`+5m`) as ISO, ISO as is, cron as croner normalizes it; an interval also in milliseconds. */
function resolveSchedule(type: CronJobType, schedule: string): Pick<CronJob, "schedule" | "intervalMs"> {
	const validated = CronScheduler.validateSchedule(type, schedule);
	if (!validated.ok) throw new Error(validated.error);
	if (validated.intervalMs === undefined) return { schedule: validated.schedule };
	return { schedule: validated.schedule, intervalMs: validated.intervalMs };
}

/** `values` without the keys that hold undefined: what `Object.assign` would otherwise write over a job's own fields. */
function defined<T extends object>(values: T): Partial<T> {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function add(params: Params, { storage, scheduler, ctx, getDefaultScope }: Host): Outcome {
	const missing = (["schedule", "prompt"] as const).filter((key) => !params[key]);
	if (missing.length > 0) {
		throw new Error(
			`Missing required parameters for add action: ${missing.map((key) => `'${key}'`).join(" and ")}. You must provide both schedule (e.g., '+10s', '*/5 * * * * *') and prompt (the text to execute).`,
		);
	}
	requireNonEmptyModel(params.model);
	// Both are there, as checked above; the filter does not tell the type system so.
	const { schedule, prompt } = params as { schedule: string; prompt: string };

	const jobName = params.name || `job-${nanoid(6)}`;
	if (storage.hasJobWithName(jobName)) {
		throw new Error(`A job named "${jobName}" already exists. Please use a different name or remove the existing job first.`);
	}

	const type = (params.type || "cron") as CronJobType;
	const job: CronJob = {
		id: nanoid(10),
		name: jobName,
		...resolveSchedule(type, schedule),
		prompt,
		enabled: true,
		type,
		createdAt: new Date().toISOString(),
		runCount: 0,
		description: params.description,
		model: params.model,
		notify: params.notify,
		extensions: params.extensions,
		skills: params.skills,
		// "session" scope binds the job to this pi so only it fires; "workdir"
		// omits the field so every pi in this cwd loads it.
		session: getDefaultScope() === "session" ? ctx.sessionManager.getSessionId() : undefined,
	};

	storage.addJob(job);
	scheduler.addJob(job);

	const modelLine = job.model ? `\n${describeJobModel(job)}` : "";
	return {
		text: `✓ Created cron job "${job.name}" (${job.id})\nType: ${job.type}\nSchedule: ${job.schedule}\nPrompt: ${job.prompt}${modelLine}`,
		jobs: [job],
		jobId: job.id,
		jobName: job.name,
	};
}

function remove(params: Params, { storage, scheduler }: Host): Outcome {
	const job = requireJob(storage, params.jobId, "remove");
	storage.removeJob(job.id);
	scheduler.removeJob(job.id);
	return { text: `✓ Removed cron job "${job.name}" (${job.id})`, jobId: job.id, jobName: job.name };
}

/** enable and disable differ in one word, and in the flag they set. */
function setEnabled(enabled: boolean): Handler {
	return (params, { storage, scheduler }) => {
		const job = requireJob(storage, params.jobId, enabled ? "enable" : "disable");
		storage.updateJob(job.id, { enabled });
		const updated = { ...job, enabled };
		scheduler.updateJob(job.id, updated);
		return {
			text: `✓ ${enabled ? "Enabled" : "Disabled"} cron job "${job.name}" (${job.id})`,
			jobs: [updated],
			jobId: job.id,
			jobName: job.name,
		};
	};
}

function cleanup(_params: Params, { scheduler, ctx }: Host): Outcome {
	// Only touch jobs this session can see — foreign-session jobs are
	// owned by other pis. Unbound disabled jobs are fair game.
	const disabledJobs = scheduler.cleanupDisabledJobs(ctx.sessionManager.getSessionId());
	if (disabledJobs.length === 0) return { text: "No disabled jobs to clean up" };
	return {
		text: `✓ Removed ${disabledJobs.length} disabled job(s):\n${disabledJobs.map((job) => `  - ${job.name} (${job.id})`).join("\n")}`,
		jobs: disabledJobs,
	};
}

function update(params: Params, { storage, scheduler }: Host): Outcome {
	const job = requireJob(storage, params.jobId, "update");
	// To switch a job from subagent → inline mode, remove and re-add it without `model` — there's no in-place clearing.
	requireNonEmptyModel(params.model, " To switch a job from subagent back to inline, remove and re-add it without a model.");

	// The schedule follows the same resolution rules as `add`.
	const updates = defined({
		name: params.name || undefined,
		prompt: params.prompt || undefined,
		description: params.description,
		model: params.model,
		notify: params.notify,
		extensions: params.extensions,
		skills: params.skills,
		...(params.schedule ? resolveSchedule(job.type, params.schedule) : {}),
	});

	storage.updateJob(job.id, updates);
	const updated = { ...job, ...updates };
	scheduler.updateJob(job.id, updated);
	return { text: `✓ Updated cron job "${updated.name}" (${job.id})`, jobs: [updated], jobId: job.id, jobName: updated.name };
}

/** One job of the `list` output: five lines, and a blank one after. */
function listedJob(job: CronJob, scheduler: CronScheduler): string[] {
	const status = job.enabled ? "✓" : "✗";
	const nextRun = scheduler.computeNextRun(job);
	const lines = [`${status} ${job.name} (${job.id})`, `  Type: ${job.type} | Schedule: ${job.schedule}`];
	if (job.model) lines.push(`  ${describeJobModel(job)}`);
	lines.push(`  Prompt: ${job.prompt}`);
	lines.push(`  ${job.lastRun ? `Last: ${job.lastRun}` : "Never run"}${nextRun ? ` | Next: ${nextRun.toISOString()}` : ""}`);
	lines.push(`  Runs: ${job.runCount} | Status: ${job.lastStatus || "pending"}`);
	if (job.description) lines.push(`  Description: ${job.description}`);
	lines.push("");
	return lines;
}

function list(_params: Params, { storage, scheduler, ctx }: Host): Outcome {
	const mySessionId = ctx.sessionManager.getSessionId();
	const jobs = storage.getAllJobs().filter((job) => CronScheduler.isLoadedFor(job, mySessionId));
	if (jobs.length === 0) return { text: "No cron jobs configured." };
	return { text: ["Configured cron jobs:", "", ...jobs.flatMap((job) => listedJob(job, scheduler))].join("\n"), jobs };
}

/** What each action does. An error thrown here is the model's to read: `execute` turns it into the answer. */
const handlers: Record<Action, Handler> = {
	add,
	remove,
	enable: setEnabled(true),
	disable: setEnabled(false),
	update,
	cleanup,
	list,
};

/** Error result for calls this extension cannot serve — see `createCronTool`. */
const INACTIVE_MESSAGE =
	"schedule_prompt is not available in this session: it is the unattended agent session of a scheduled prompt. Schedule from your main pi session instead.";

/**
 * Create the schedule_prompt tool definition.
 * `getDefaultScope` is a getter so live setting toggles affect the next `add`.
 * `isActive` reports whether this extension instance owns scheduling in its session
 * (it does not inside the subagent sessions it spawns itself — see `subagent.ts`).
 */
export function createCronTool(
	getStorage: () => CronStorage,
	getScheduler: () => CronScheduler,
	getDefaultScope: () => JobScope,
	isActive: () => boolean,
): ToolDefinition<typeof CronToolParams, CronToolDetails> {
	return {
		name: "schedule_prompt",
		label: "Schedule Prompt",
		description:
			"Schedule prompts at specific times, relative delays, or recurring intervals. Schedule formats: cron ('0 * * * * *' = every minute; 5-field unix cron like '0 9 * * *' is normalized automatically), ISO timestamp, relative time (+10s, +5m, +1h), or interval (5m, 1h). Actions: add, list, remove, enable, disable, update, cleanup.",
		promptSnippet: "Schedule one-shot or recurring prompts to run later in the current session or a background subagent.",
		promptGuidelines: [
			'For action="add", always provide both schedule and prompt.',
			'Set type="once" when scheduling with relative times (e.g. +10s, +5m) or ISO timestamps; type defaults to "cron".',
			"For remove, enable, disable, or update, provide jobId; call list first if you do not know the jobId.",
			"Use schedule_prompt when the user asks to run a reminder, delayed follow-up, or recurring check automatically.",
		],
		parameters: CronToolParams,

		// biome-ignore lint/suspicious/useAwait: pi's API takes a promise here, and there is nothing to await.
		// biome-ignore lint/complexity/useMaxParams: pi's tool execute() signature is fixed by the API.
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const details: CronToolDetails = { action: params.action, jobs: [] };
			const answer = (text: string): AgentToolResult<CronToolDetails> => ({ content: [{ type: "text", text }], details });
			const failure = (error: string): AgentToolResult<CronToolDetails> => {
				details.error = error;
				return { ...answer(`✗ Error: ${error}`), isError: true };
			};

			// This extension is also loaded into the subagent sessions it spawns for jobs
			// with `extensions` enabled. Those sessions have no scheduler of their own
			// (it would double-fire shared jobs and outlive the subagent), so the tool is
			// refused there — which also closes the last recursion route.
			if (!isActive()) return failure(INACTIVE_MESSAGE);

			const host: Host = { storage: getStorage(), scheduler: getScheduler(), ctx, getDefaultScope };

			// Prevent recursive scheduling from within scheduled prompts: a turn that a
			// scheduled prompt started must not create more of them. The scheduler knows
			// which prompts it delivered and are still running — see
			// CronScheduler.isInsideScheduledPrompt. Deliberately not caught below:
			// like every other failed `add`, this rejects.
			if (params.action === "add" && host.scheduler.isInsideScheduledPrompt(ctx.sessionManager)) {
				throw new Error("Cannot create scheduled prompts from within a scheduled prompt execution. This prevents infinite loops.");
			}

			try {
				const handler = handlers[params.action];
				if (!handler) throw new Error(`Unknown action: ${params.action}`);
				const { text, jobs, jobId, jobName } = handler(params, host);
				details.jobs = jobs ?? [];
				details.jobId = jobId;
				details.jobName = jobName;
				return answer(text);
			} catch (error) {
				return failure(messageOf(error));
			}
		},

		renderCall(params, theme) {
			const action = params.action;
			const name = theme.fg("text", params.name || params.jobId || "");
			// What the model is doing to a job, in so many words.
			const doing: Partial<Record<Action, (name: string) => string>> = {
				add: (name) => `Adding cron job: ${name}`,
				remove: (name) => `Removing cron job: ${name}`,
				enable: (name) => `Enable job: ${name}`,
				disable: (name) => `Disable job: ${name}`,
				update: (name) => `Updating cron job: ${name}`,
				list: () => "Listing all cron jobs",
			};
			const text = doing[action]?.(name) ?? `${theme.fg("accent", action)} cron job`;
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			if (!result.details) {
				const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
				return new Text(text, 0, 0);
			}
			const { details } = result;
			const lines = [headline(details, theme)];
			if (details.action === "list" && details.jobs.length > 0) {
				lines.push("", theme.bold("Cron Jobs:"), ...details.jobs.flatMap((job) => listedJobLines(job, theme)));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	};
}

/** The first line of a rendered result: what went wrong, or what was done to which job. */
function headline(details: CronToolDetails, theme: Theme): string {
	if (details.error) return theme.fg("error", `✗ Error: ${details.error}`);
	return theme.fg("success", `✓ ${details.action} ${details.jobName || details.jobId || ""}`);
}

/** One job of the table a rendered `list` shows. */
function listedJobLines(job: CronJob, theme: Theme): string[] {
	const status = job.enabled ? theme.fg("success", "✓") : theme.fg("muted", "✗");
	const dim = (label: string) => theme.fg("dim", label);
	const lines = [`${status} ${theme.fg("text", job.name)} ${dim(`(${job.id})`)}`];
	lines.push(`  ${dim("Type:")} ${job.type} ${dim("| Schedule:")} ${job.schedule}`);
	if (job.model) {
		const tags = [job.extensions ? "extensions" : "", job.skills ? "skills" : ""].filter(Boolean).join(" + ");
		const subagent = job.notify ? "(subagent, notifies parent)" : "(subagent)";
		lines.push(`  ${dim("Model:")} ${job.model} ${dim(subagent)}${tags ? `, ${tags}` : ""}`);
	}
	lines.push(`  ${dim("Prompt:")} ${job.prompt}`);
	if (job.lastRun) lines.push(`  ${dim("Last run:")} ${job.lastRun}`);
	lines.push(`  ${dim("Runs:")} ${job.runCount}`);
	return lines;
}
