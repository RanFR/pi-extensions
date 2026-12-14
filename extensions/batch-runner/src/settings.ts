/**
 * Default task-level retry count, derived from pi's own `retry` settings.
 *
 * Two retry layers stack on a task; this module only decides the upper one:
 *
 * - pi's `retry.maxRetries` (settings.json) is the agent-level retry: inside one
 *   agent run, a turn that fails with a retryable provider error (overloaded,
 *   rate limit, 5xx, ...) is sent again with exponential backoff. It already
 *   applies to every task by itself, because the engine sends prompts the
 *   ordinary way and pi emits agent_settled only once it has given up;
 * - batch-runner's `--retries` is the task-level retry: when the task settled
 *   with an error anyway (pi's retries exhausted, or an error pi never retries,
 *   such as an authentication failure), the whole prompt is sent again in the
 *   same session.
 *
 * The default of the task-level retry follows the agent-level setting, so one
 * value in settings.json sets both counts (they are equal, never multiplied);
 * `--retries` overrides it for a single run. With pi's retry disabled the default stays {@link DEFAULT_RETRIES}
 * instead of dropping to 0: the task-level retry is then the only safety net an
 * unattended batch has. pi does not validate settings.json when it loads them,
 * so a value that is not a non-negative safe integer falls back as well.
 */

import { DEFAULT_RETRIES } from "./types.ts";

/**
 * Resolves the default `--retries` from the `retry` section of pi's settings.
 *
 * @param retry The `retry` section of `pi.getSettings()` (undefined when unset).
 * @returns The retry count a new batch uses unless `--retries` says otherwise.
 */
export function retriesFromSettings(retry: { enabled?: boolean; maxRetries?: number } | undefined): number {
	// Strictly `false` disables, exactly as pi's own getRetryEnabled() reads it.
	if (retry?.enabled === false) return DEFAULT_RETRIES;
	const maxRetries = retry?.maxRetries;
	return isRetryCount(maxRetries) ? maxRetries : DEFAULT_RETRIES;
}

/** Whether `value` is a usable retry count (the same rule `--retries` applies). */
function isRetryCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
