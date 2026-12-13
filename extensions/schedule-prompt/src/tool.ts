import type { AgentToolResult, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { nanoid } from "nanoid";
import { CronScheduler } from "./scheduler.ts";
import type { JobScope } from "./settings.ts";
import type { CronStorage } from "./storage.ts";
import { type CronJob, type CronJobType, type CronToolDetails, CronToolParams } from "./types.ts";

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

		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			// This extension is also loaded into the subagent sessions it spawns for jobs
			// with `extensions` enabled. Those sessions have no scheduler of their own
			// (it would double-fire shared jobs and outlive the subagent), so the tool is
			// refused there — which also closes the last recursion route.
			if (!isActive()) {
				return {
					content: [{ type: "text", text: `✗ Error: ${INACTIVE_MESSAGE}` }],
					details: { action: params.action, jobs: [], error: INACTIVE_MESSAGE },
					isError: true,
				};
			}

			const storage = getStorage();
			const scheduler = getScheduler();
			const action = params.action;
			const details: CronToolDetails = { action, jobs: [] };
			const ok = (text: string): AgentToolResult<CronToolDetails> => ({
				content: [{ type: "text", text }],
				details,
			});

			// Prevent recursive scheduling from within scheduled prompts: a turn that a
			// scheduled prompt started must not create more of them. The scheduler knows
			// which prompts it delivered and are still running — see
			// CronScheduler.isInsideScheduledPrompt. Deliberately outside the try below:
			// like every other failed `add`, this rejects.
			if (action === "add" && scheduler.isInsideScheduledPrompt(ctx.sessionManager)) {
				throw new Error("Cannot create scheduled prompts from within a scheduled prompt execution. This prevents infinite loops.");
			}

			try {
				switch (action) {
					case "add": {
						if (!params.schedule || !params.prompt) {
							const missing = [];
							if (!params.schedule) missing.push("'schedule'");
							if (!params.prompt) missing.push("'prompt'");
							throw new Error(
								`Missing required parameters for add action: ${missing.join(" and ")}. You must provide both schedule (e.g., '+10s', '*/5 * * * * *') and prompt (the text to execute).`,
							);
						}

						// Defense-in-depth — the schema also enforces this with minLength: 1,
						// but tool callers can bypass the schema by passing params directly.
						if (params.model !== undefined && params.model.length === 0) {
							throw new Error("'model' must be a non-empty string. Omit the field for inline (no-model) jobs.");
						}

						// Generate name if not provided
						const jobName = params.name || `job-${nanoid(6)}`;

						// Check for duplicate names
						if (storage.hasJobWithName(jobName)) {
							throw new Error(`A job named "${jobName}" already exists. Please use a different name or remove the existing job first.`);
						}

						const type = (params.type || "cron") as CronJobType;
						const validated = CronScheduler.validateSchedule(type, params.schedule);
						if (!validated.ok) throw new Error(validated.error);

						const job: CronJob = {
							id: nanoid(10),
							name: jobName,
							schedule: validated.schedule,
							prompt: params.prompt,
							enabled: true,
							type,
							intervalMs: validated.intervalMs,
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
						details.jobs = [job];
						details.jobId = job.id;
						details.jobName = job.name;

						const modelLine = job.model ? `\n${describeJobModel(job)}` : "";
						return ok(
							`✓ Created cron job "${job.name}" (${job.id})\nType: ${job.type}\nSchedule: ${job.schedule}\nPrompt: ${job.prompt}${modelLine}`,
						);
					}

					case "remove": {
						const job = requireJob(storage, params.jobId, action);

						storage.removeJob(job.id);
						scheduler.removeJob(job.id);
						details.jobId = job.id;
						details.jobName = job.name;
						return ok(`✓ Removed cron job "${job.name}" (${job.id})`);
					}

					case "enable":
					case "disable": {
						const job = requireJob(storage, params.jobId, action);
						const enabled = action === "enable";

						storage.updateJob(job.id, { enabled });
						const updated = { ...job, enabled };
						scheduler.updateJob(job.id, updated);

						details.jobs = [updated];
						details.jobId = job.id;
						details.jobName = job.name;
						return ok(`✓ ${enabled ? "Enabled" : "Disabled"} cron job "${job.name}" (${job.id})`);
					}

					case "cleanup": {
						// Only touch jobs this session can see — foreign-session jobs are
						// owned by other pis. Unbound disabled jobs are fair game.
						const disabledJobs = scheduler.cleanupDisabledJobs(ctx.sessionManager.getSessionId());

						if (disabledJobs.length === 0) {
							return ok("No disabled jobs to clean up");
						}

						details.jobs = disabledJobs;
						return ok(
							`✓ Removed ${disabledJobs.length} disabled job(s):\n${disabledJobs.map((j) => `  - ${j.name} (${j.id})`).join("\n")}`,
						);
					}

					case "update": {
						const job = requireJob(storage, params.jobId, action);

						// Reject empty-string model (schema also enforces minLength: 1).
						// To switch a job from subagent → inline mode, remove and re-add
						// it without `model` — there's no in-place clearing.
						if (params.model !== undefined && params.model.length === 0) {
							throw new Error(
								"'model' must be a non-empty string. To switch a job from subagent back to inline, remove and re-add it without a model.",
							);
						}

						const updates: Partial<CronJob> = {};
						if (params.name) updates.name = params.name;
						if (params.prompt) updates.prompt = params.prompt;
						if (params.description !== undefined) updates.description = params.description;
						if (params.model !== undefined) updates.model = params.model;
						if (params.notify !== undefined) updates.notify = params.notify;
						if (params.extensions !== undefined) updates.extensions = params.extensions;
						if (params.skills !== undefined) updates.skills = params.skills;

						if (params.schedule) {
							// Same resolution rules as `add`: relative time (`+5m`) → ISO,
							// ISO accepted as-is, cron validated by croner.
							const validated = CronScheduler.validateSchedule(job.type, params.schedule);
							if (!validated.ok) throw new Error(validated.error);
							updates.schedule = validated.schedule;
							if (validated.intervalMs !== undefined) updates.intervalMs = validated.intervalMs;
						}

						storage.updateJob(job.id, updates);
						const updated = { ...job, ...updates };
						scheduler.updateJob(job.id, updated);

						details.jobs = [updated];
						details.jobId = job.id;
						details.jobName = updated.name;
						return ok(`✓ Updated cron job "${updated.name}" (${job.id})`);
					}

					case "list": {
						const mySessionId = ctx.sessionManager.getSessionId();
						const jobs = storage.getAllJobs().filter((j) => CronScheduler.isLoadedFor(j, mySessionId));
						details.jobs = jobs;

						if (jobs.length === 0) {
							return ok("No cron jobs configured.");
						}

						const lines = ["Configured cron jobs:", ""];
						for (const job of jobs) {
							const status = job.enabled ? "✓" : "✗";
							const nextRun = scheduler.computeNextRun(job);
							const nextStr = nextRun ? `Next: ${nextRun.toISOString()}` : "";
							const lastStr = job.lastRun ? `Last: ${job.lastRun}` : "Never run";

							lines.push(`${status} ${job.name} (${job.id})`);
							lines.push(`  Type: ${job.type} | Schedule: ${job.schedule}`);
							if (job.model) {
								lines.push(`  ${describeJobModel(job)}`);
							}
							lines.push(`  Prompt: ${job.prompt}`);
							lines.push(`  ${lastStr} ${nextStr ? `| ${nextStr}` : ""}`);
							lines.push(`  Runs: ${job.runCount} | Status: ${job.lastStatus || "pending"}`);
							if (job.description) {
								lines.push(`  Description: ${job.description}`);
							}
							lines.push("");
						}

						return ok(lines.join("\n"));
					}

					default:
						throw new Error(`Unknown action: ${action}`);
				}
			} catch (error) {
				details.error = error instanceof Error ? error.message : String(error);
				return {
					...ok(`✗ Error: ${details.error}`),
					isError: true,
				};
			}
		},

		renderCall(params, theme) {
			const action = params.action;
			const name = params.name || params.jobId || "";
			const actionText = theme.fg("accent", action);
			const nameText = theme.fg("text", name);

			let text: string;
			switch (action) {
				case "add":
					text = `Adding cron job: ${nameText}`;
					break;
				case "remove":
					text = `Removing cron job: ${nameText}`;
					break;
				case "enable":
				case "disable":
					text = `${actionText.charAt(0).toUpperCase() + actionText.slice(1)} job: ${nameText}`;
					break;
				case "update":
					text = `Updating cron job: ${nameText}`;
					break;
				case "list":
					text = "Listing all cron jobs";
					break;
				default:
					text = `${actionText} cron job`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			if (!result.details) {
				const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
				return new Text(text, 0, 0);
			}

			const details = result.details;
			const lines: string[] = [];

			// Show action result
			if (details.error) {
				lines.push(theme.fg("error", `✗ Error: ${details.error}`));
			} else {
				const jobName = details.jobName || details.jobId || "";
				lines.push(theme.fg("success", `✓ ${details.action} ${jobName}`));
			}

			// Show job table for list action
			if (details.action === "list" && details.jobs.length > 0) {
				lines.push("");
				lines.push(theme.bold("Cron Jobs:"));
				for (const job of details.jobs) {
					const status = job.enabled ? theme.fg("success", "✓") : theme.fg("muted", "✗");
					lines.push(`${status} ${theme.fg("text", job.name)} ${theme.fg("dim", `(${job.id})`)}`);
					lines.push(`  ${theme.fg("dim", "Type:")} ${job.type} ${theme.fg("dim", "| Schedule:")} ${job.schedule}`);
					if (job.model) {
						const subagentTag = job.notify ? "(subagent, notifies parent)" : "(subagent)";
						const tags = [];
						if (job.extensions) tags.push("extensions");
						if (job.skills) tags.push("skills");
						const tagStr = tags.length ? `, ${tags.join(" + ")}` : "";
						lines.push(`  ${theme.fg("dim", "Model:")} ${job.model} ${theme.fg("dim", subagentTag)}${tagStr}`);
					}
					lines.push(`  ${theme.fg("dim", "Prompt:")} ${job.prompt}`);
					if (job.lastRun) {
						lines.push(`  ${theme.fg("dim", "Last run:")} ${job.lastRun}`);
					}
					lines.push(`  ${theme.fg("dim", "Runs:")} ${job.runCount}`);
				}
			}

			return new Text(lines.join("\n"), 0, 0);
		},
	};
}
