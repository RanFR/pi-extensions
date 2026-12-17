/**
 * git as the extensions call it: through pi.exec, so that a test can hand in a recording
 * stand-in, with the few settings every invocation wants.
 *
 * @module
 */

import type { ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";

/** pi.exec, or anything shaped like it, so that git calls can be exercised without spawning processes. */
export type ExecFn = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

/** Read-only git commands must not hang. A commit runs its hooks, and takes longer. */
export const READ_TIMEOUT_MS = 30_000;

/**
 * Paths come unquoted. With git's default quoting a name outside ASCII comes back as
 * `"\346\226\260.txt"`, which as a path names nothing.
 */
export const UNQUOTED_PATHS: readonly string[] = ["-c", "core.quotePath=false"];

/**
 * A diff as text, for a model or a viewer: no color, and nothing that runs a program of its own
 * (an external diff driver, a textconv filter).
 */
export const DIFF_FLAGS: readonly string[] = ["--no-color", "--no-ext-diff", "--no-textconv"];
