/**
 * Interactive add flow for `/schedule-prompt`.
 * Steps the user through name → type → schedule (with re-prompt on validation
 * failure) → prompt → scope → confirm. Saves and schedules the new job, or
 * returns silently on cancellation.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { nanoid } from "nanoid";
import { CronScheduler } from "../scheduler.ts";
import type { ScheduleSettings } from "../settings.ts";
import type { CronStorage } from "../storage.ts";
import type { CronJob, CronJobType } from "../types.ts";

/** The job types the Type dialog offers, each with the hint for its schedule field. */
const JOB_TYPES: ReadonlyArray<{ type: CronJobType; label: string; hint: string }> = [
	{
		type: "cron",
		label: "Cron (recurring)",
		hint: "cron expression, e.g. '0 9 * * *' daily at 9am ('0 0 9 * * *' with seconds)",
	},
	{ type: "once", label: "Once (one-shot)", hint: "ISO timestamp or relative time (+10s, +5m, +1h)" },
	{ type: "interval", label: "Interval (periodic)", hint: "Duration, e.g. '5m', '1h', '30s'" },
];

const SCOPE_SESSION = "Bind to this session — only this pi fires it";
const SCOPE_SHARED = "Shared — every pi in this cwd fires it (accepts duplicate fires)";

/** What the add flow works on: the job store, the scheduler and the settings (structural twin of JobsHost). */
interface AddFlowHost {
	storage: CronStorage;
	scheduler: CronScheduler;
	/** The settings the add flow reads (where a new job is bound by default). */
	settings: ScheduleSettings;
}

export async function runAddFlow(ctx: ExtensionCommandContext, host: AddFlowHost, sessionId: string | undefined): Promise<void> {
	const { storage, scheduler, settings } = host;
	const name = await ctx.ui.input("Job Name", "Enter a name for this scheduled prompt");
	if (!name) return;

	if (storage.hasJobWithName(name)) {
		ctx.ui.notify(`A job named "${name}" already exists`, "error");
		return;
	}

	const typeChoice = await ctx.ui.select(
		"Job Type",
		JOB_TYPES.map((t) => t.label),
	);
	const chosenType = JOB_TYPES.find((t) => t.label === typeChoice);
	if (!chosenType) return;
	const jobType = chosenType.type;

	// Re-prompt the schedule field on validation failure so the user
	// doesn't lose name/type and have to start over from the menu.
	//
	// NOTE: the format hint and validation errors go into the dialog *title*,
	// never the placeholder: pi-coding-agent's input dialog currently ignores
	// the placeholder argument entirely, so an error parked there is invisible
	// and the re-prompt looks like Enter "clearing" the input with no way
	// forward. The title is always rendered, and `ui.notify` adds a toast.
	let schedule: string | undefined;
	let intervalMs: number | undefined;
	let title = `Schedule — ${chosenType.hint}`;
	while (true) {
		const raw = await ctx.ui.input(title, chosenType.hint);
		if (!raw) return;
		const result = CronScheduler.validateSchedule(jobType, raw.trim());
		if (result.ok) {
			schedule = result.schedule;
			intervalMs = result.intervalMs;
			break;
		}
		ctx.ui.notify(result.error, "error");
		const short = result.error.length > 100 ? `${result.error.slice(0, 97)}...` : result.error;
		title = `Schedule — ${short}`;
	}

	const prompt = await ctx.ui.input("Prompt", "Enter the prompt to execute");
	if (!prompt) return;

	// Last decision before save. Default option is listed first, picked up
	// from the global `defaultJobScope` setting — so hitting enter takes the
	// configured default.
	const defaultIsSession = (settings.defaultJobScope ?? "session") === "session";
	const scopeChoice = await ctx.ui.select("Scope", defaultIsSession ? [SCOPE_SESSION, SCOPE_SHARED] : [SCOPE_SHARED, SCOPE_SESSION]);
	if (!scopeChoice) return;
	const session = scopeChoice === SCOPE_SESSION ? sessionId : undefined;

	const human = CronScheduler.describeSchedule(jobType, schedule);
	const scopeLabel = session ? "session-bound" : "shared (any pi here)";
	const confirmed = await ctx.ui.confirm("Confirm", `Save "${name}"?\nSchedule: ${human}\nScope: ${scopeLabel}\nPrompt: ${prompt}`);
	if (!confirmed) return;

	const job: CronJob = {
		id: nanoid(10),
		name,
		schedule,
		prompt,
		enabled: true,
		type: jobType,
		intervalMs,
		createdAt: new Date().toISOString(),
		runCount: 0,
		session,
	};

	storage.addJob(job);
	scheduler.addJob(job);
	ctx.ui.notify(`Created scheduled prompt: ${name} (${human})`, "info");
}
