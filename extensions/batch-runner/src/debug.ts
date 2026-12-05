/**
 * Diagnostic log for the engine and the command layer.
 *
 * When `PI_BATCH_DEBUG=1` is set, messages are appended to
 * `batch-runner-debug.log` in the OS temp directory. That directory exists on
 * every platform; a hard-coded `/tmp` does not (Windows), where the log then
 * silently never appeared. Writing is best-effort: diagnostics must never fail
 * a batch.
 */

import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Location of the log: `<os.tmpdir()>/batch-runner-debug.log`. */
export function debugLogPath(): string {
	return join(tmpdir(), "batch-runner-debug.log");
}

/**
 * Appends one timestamped line when `PI_BATCH_DEBUG` is set, and does nothing
 * otherwise.
 *
 * @param message - Line to write; the caller prefixes its own tag, e.g. `[cmd]`.
 * @param logPath - Where to write; only tests need to pass their own.
 */
export function debug(message: string, logPath?: string): void {
	// Read before anything is computed: with the switch off, this runs on every call for nothing.
	if (!process.env.PI_BATCH_DEBUG) return;
	try {
		appendFileSync(logPath ?? debugLogPath(), `${new Date().toISOString()} ${message}\n`);
	} catch {
		// Unwritable log: nothing to do, and nothing may break because of it.
	}
}
