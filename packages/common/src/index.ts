/**
 * common: what more than one extension needed.
 *
 * Small pieces that were copied from extension to extension until the copies drifted (the same
 * duration formatted four ways): text and durations as shown, waiting, the message of an error,
 * git as called through pi.exec, and how pi sends a conversation turn.
 *
 * @module
 */

export { MAX_TIMER_MS, parseDuration } from "./duration.ts";
export { messageOf } from "./error.ts";
export { firstLine, formatDuration, formatInt, formatTokens, oneLine, truncate } from "./format.ts";
export { DIFF_FLAGS, type ExecFn, READ_TIMEOUT_MS, UNQUOTED_PATHS } from "./git.ts";
export {
	conversationTurn,
	NO_TIMEOUT_MS,
	PI_DEFAULT_THINKING_LEVEL,
	type PiSettings,
	SPINNER_FRAME_MS,
	SPINNER_FRAMES,
	type Turn,
} from "./pi-defaults.ts";
export { pause, sleep } from "./time.ts";
