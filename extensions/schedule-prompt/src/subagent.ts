/**
 * Lightweight in-process subagent runner.
 *
 * Used when a scheduled job has `model` set: spawn a fresh AgentSession with
 * the chosen model, run the prompt to completion, return the assistant's text.
 * No subprocess, no extension recursion, no persistence.
 */

import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type Extension,
	type ExtensionContext,
	getAgentDir,
	type LoadExtensionsResult,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	type SessionStartEvent,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_TOOL_NAMES = ["bash", "read", "edit", "write", "grep", "find", "ls"];

export type SubagentResult = { ok: true; text: string } | { ok: false; error: string };

export interface RunSubagentOptions {
	/** Abort signal for the run; the scheduler aborts it when the job is stopped or removed mid-fire. */
	signal?: AbortSignal;
	/** If true, load all extensions. If an array, only those named. Default undefined (none). */
	extensions?: boolean | string[];
	/** If true, load all skills. If an array, only those named. Default undefined (none). */
	skills?: boolean | string[];
}

// ---------------------------------------------------------------------------
// Shared model runtime
// ---------------------------------------------------------------------------

/** Shared model runtime for subagent runs. Building one is expensive —
 *  ModelRuntime.create reads auth.json/models.json/models-store.json, wraps
 *  the whole builtin provider catalog and runs a refresh — so it is cached
 *  per agentDir and rebuilt only when one of those files changes on disk
 *  (e.g. the user ran /login mid-session). Holds no extension context, so it
 *  is safe to keep across session switches. */
let sharedRuntime:
	| {
			agentDir: string;
			runtime: ModelRuntime;
			registry: ModelRegistry;
			fileMtimes: string;
	  }
	| undefined;

function fileMtimeKey(paths: string[]): string {
	return paths
		.map((p) => {
			try {
				return statSync(p).mtimeMs.toString();
			} catch {
				return "-"; // absent
			}
		})
		.join("/");
}

async function getSharedModelRuntime(agentDir: string): Promise<{
	runtime: ModelRuntime;
	registry: ModelRegistry;
}> {
	const watched = [join(agentDir, "auth.json"), join(agentDir, "models.json"), join(agentDir, "models-store.json")];
	const mtimes = fileMtimeKey(watched);
	if (sharedRuntime && sharedRuntime.agentDir === agentDir && sharedRuntime.fileMtimes === mtimes) {
		return sharedRuntime;
	}
	const runtime = await ModelRuntime.create({
		authPath: watched[0],
		modelsPath: watched[1],
	});
	sharedRuntime = {
		agentDir,
		runtime,
		registry: new ModelRegistry(runtime),
		// Capture mtimes AFTER create: if a file changed during creation, the
		// key won't match on the next call and the runtime is rebuilt.
		fileMtimes: fileMtimeKey(watched),
	};
	return sharedRuntime;
}

// ---------------------------------------------------------------------------
// Guest-session protocol (consumed by index.ts)
// ---------------------------------------------------------------------------

/**
 * Property set on the `session_start` event of every session spawned here.
 *
 * A job may load "all extensions" into its subagent — which includes this
 * extension whenever it is installed as a pi package. The copy of the extension
 * running inside that session must not start a scheduler of its own: it would
 * schedule the shared jobs a second time and, because a subagent session is never
 * shut down the way an interactive one is, keep firing (with real LLM calls) long
 * after the subagent finished. `isSubagentSession()` lets that copy recognize
 * itself and stand back.
 */
const SUBAGENT_SESSION_FLAG = "piSchedulePromptSubagent";

type SubagentSessionStartEvent = SessionStartEvent & { [SUBAGENT_SESSION_FLAG]: true };

/** Whether a `session_start` event belongs to a subagent session spawned by `runSubagentOnce()`. */
export function isSubagentSession(event: SessionStartEvent): boolean {
	return (event as Partial<SubagentSessionStartEvent>)[SUBAGENT_SESSION_FLAG] === true;
}

/** Directory of this module. The extension entry point lives right next to it:
 *  `index.ts` in source, `index.js` after `tsc`, or the bundle itself when bundled.
 *  `undefined` when the loader gives no module URL — self-detection then simply never
 *  matches, and the session flag below remains the guarantee. */
const OWN_DIRECTORY: string | undefined = (() => {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		return undefined;
	}
})();

function canonicalDirectory(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return dir;
	}
}

/**
 * Whether `extension` is this very extension. Directories are compared on their
 * real paths (symlinked installs, e.g. `~/.pi` in a dotfiles repo, resolve equal)
 * and case-insensitively for case-folding filesystems.
 */
export function isOwnExtension(extension: Pick<Extension, "resolvedPath">): boolean {
	if (!OWN_DIRECTORY || typeof extension.resolvedPath !== "string") return false;
	const own = canonicalDirectory(OWN_DIRECTORY);
	const theirs = canonicalDirectory(dirname(extension.resolvedPath));
	return own === theirs || own.toLowerCase() === theirs.toLowerCase();
}

/** The host session's project-trust decision; untrusted when the context can no
 *  longer answer (its getters throw once the session has been replaced). */
function projectIsTrusted(ctx: ExtensionContext): boolean {
	try {
		return ctx.isProjectTrusted();
	} catch {
		return false;
	}
}

/** Give the extensions a subagent loaded the teardown every pi session gets, then
 *  release the session. Without it, whatever they started on `session_start` (timers,
 *  connections) would outlive the subagent in the host process. */
async function releaseSession(session: AgentSession): Promise<void> {
	try {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	} catch {
		// Best effort: the caller only needs the assistant text.
	}
	try {
		session.dispose();
	} catch {
		// Best effort.
	}
}

export function resolveModel(registry: Pick<ModelRegistry, "find" | "getAvailable">, modelStr: string): Model<Api> | undefined {
	let fuzzyNeedle = modelStr;
	let providerFilter: string | undefined;
	const slash = modelStr.indexOf("/");
	if (slash !== -1) {
		const provider = modelStr.slice(0, slash);
		const id = modelStr.slice(slash + 1);
		const found = registry.find(provider, id);
		if (found) return found;
		// Slash-form didn't exact-match; fuzzy against the id portion within the same provider.
		fuzzyNeedle = id;
		providerFilter = provider.toLowerCase();
	}

	const needle = fuzzyNeedle.toLowerCase();
	const all = registry.getAvailable();
	const candidates = providerFilter ? all.filter((m) => m.provider.toLowerCase() === providerFilter) : all;

	const exact = candidates.find((m) => m.id.toLowerCase() === needle);
	if (exact) return exact;

	const byId = candidates.filter((m) => m.id.toLowerCase().includes(needle));
	if (byId.length === 1) return byId[0];
	if (byId.length > 1) return undefined;

	const byName = candidates.filter((m) => m.name.toLowerCase().includes(needle));
	return byName.length === 1 ? byName[0] : undefined;
}

/** Text of the most recent assistant message that has any; "" when none does. */
export function getLastAssistantText(session: AgentSession): string {
	for (let i = session.messages.length - 1; i >= 0; i--) {
		const message = session.messages[i]!;
		if (message.role !== "assistant") continue;
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("")
			.trim();
		if (text) return text;
	}
	return "";
}

/**
 * Why the subagent's last turn did not end well, when it did not: pi does not reject
 * `prompt()` when the model call fails or the run is aborted. It records the failure on
 * the session branch as an assistant message whose `stopReason` and `errorMessage` say
 * so — and only there: a failed turn never enters the agent's context, which is what
 * `session.messages` is, so the branch is the place to look.
 */
function lastTurnFailure(session: AgentSession): string | undefined {
	const branch = session.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		if (message.stopReason === "error") return message.errorMessage?.trim() || "the model run ended with an error";
		if (message.stopReason === "aborted") return "the run was aborted";
		return undefined;
	}
	return undefined;
}

export function describeAvailableModels(registry: Pick<ModelRegistry, "getAvailable">): string {
	const available = registry.getAvailable();
	if (available.length === 0) return "No models with configured auth.";
	const sample = available
		.slice(0, 5)
		.map((m) => `${m.provider}/${m.id}`)
		.join(", ");
	const more = available.length > 5 ? `, … (${available.length - 5} more)` : "";
	return `Available: ${sample}${more}`;
}

export async function runSubagentOnce(
	ctx: ExtensionContext,
	prompt: string,
	modelStr: string,
	options: RunSubagentOptions = {},
): Promise<SubagentResult> {
	const { signal } = options;
	try {
		const agentDir = getAgentDir();

		// createAgentSession takes a ModelRuntime (model registry + auth +
		// streaming) instead of a ModelRegistry. The extension context only exposes
		// the parent's ModelRegistry (no runtime accessor), so build a runtime from
		// the same agentDir — exactly what createAgentSession itself does when only
		// given agentDir — and resolve models against it, so resolution and
		// streaming/auth always agree. Extension-registered providers are not
		// visible here; subagent jobs should use file-configured models. The
		// runtime is shared across runs (rebuilt only when auth/models files
		// change) so recurring jobs don't pay construction cost every fire.
		const { runtime: modelRuntime, registry: modelRegistry } = await getSharedModelRuntime(agentDir);

		const model = resolveModel(modelRegistry, modelStr);
		if (!model) {
			return {
				ok: false,
				error: `Unknown model '${modelStr}'. ${describeAvailableModels(modelRegistry)}`,
			};
		}

		// The scheduler stops (session shutdown, job removed) while the runtime is still
		// being built: skip the run instead of paying for a prompt nobody will read.
		if (signal?.aborted) {
			return { ok: false, error: "Subagent run was cancelled before it started." };
		}

		// Helper: convert extensions/skills option to boolean and optionally filter.
		// An empty array means "none" — same as unset.
		const isEnabled = (v: boolean | string[] | undefined): boolean => v === true || (Array.isArray(v) && v.length > 0);
		const getNameList = (v: boolean | string[] | undefined): string[] | undefined => (Array.isArray(v) && v.length > 0 ? v : undefined);

		const enableExtensions = isEnabled(options.extensions);
		const extensionNames = getNameList(options.extensions);
		const skillList = getNameList(options.skills);

		// A SettingsManager created bare trusts the project by default, which would make
		// the subagent load project-local extensions, skills and packages the user
		// declined to trust in the parent session. Mirror the parent's decision instead.
		const settingsManager = SettingsManager.create(ctx.cwd, agentDir, {
			projectTrusted: projectIsTrusted(ctx),
		});

		const loader = new DefaultResourceLoader({
			cwd: ctx.cwd,
			agentDir,
			settingsManager,
			// Prevent recursive loading of this extension into the subagent.
			// Context files (AGENTS.md / CLAUDE.md) are loaded by defaults.
			noExtensions: !enableExtensions,
			noSkills: !isEnabled(options.skills),
			noPromptTemplates: true,
			noThemes: true,
			...(enableExtensions && {
				// Keep this extension out of its own subagent even when the job asks for
				// "all extensions": its session_start would start a second scheduler over the
				// shared job store that outlives the subagent (index.ts refuses to activate on
				// the flagged session as a second line of defense).
				extensionsOverride: (base: LoadExtensionsResult): LoadExtensionsResult => ({
					...base,
					extensions: base.extensions.filter(
						(extension) =>
							!isOwnExtension(extension) &&
							(!extensionNames || extensionNames.some((name) => extension.path.toLowerCase().includes(name.toLowerCase()))),
					),
				}),
			}),
			...(skillList && {
				skillsOverride: (base) => ({
					...base,
					skills: base.skills.filter((skill) => skillList.includes(skill.name || "")),
				}),
			}),
		});
		await loader.reload();

		const sessionStartEvent: SubagentSessionStartEvent = {
			type: "session_start",
			reason: "startup",
			[SUBAGENT_SESSION_FLAG]: true,
		};

		const { session } = await createAgentSession({
			cwd: ctx.cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(ctx.cwd),
			settingsManager,
			modelRuntime,
			model,
			tools: enableExtensions ? undefined : DEFAULT_TOOL_NAMES,
			resourceLoader: loader,
			sessionStartEvent,
		});

		if (enableExtensions) {
			await session.bindExtensions({});
		}
		let onAbort: (() => void) | undefined;
		if (signal) {
			if (signal.aborted) {
				session.abort();
			} else {
				onAbort = () => session.abort();
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		try {
			await session.prompt(prompt);
			// Read the result before teardown releases the session.
			const failure = lastTurnFailure(session);
			// A failed run reported as a success left the job green with no output to show.
			if (failure) return { ok: false, error: failure };
			return { ok: true, text: getLastAssistantText(session) };
		} finally {
			if (signal && onAbort) {
				signal.removeEventListener("abort", onAbort);
			}
			await releaseSession(session);
		}
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}
