/**
 * Command argument parsing and duration utilities for /loop.
 */

export class LoopParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LoopParseError";
	}
}

export type ParsedLoopCommand =
	| { kind: "help" }
	| { kind: "status" }
	| { kind: "stop"; now: boolean }
	| {
			kind: "start";
			intervalMs: number;
			maxCount?: number;
			maxDurationMs?: number;
			newSession: boolean;
			filePath?: string;
			inlinePrompt?: string;
	  };

const MIN_INTERVAL_MS = 1_000;
/** Node's setInterval/setTimeout max safe delay is 2^31 - 1 ms (~24.85 days). */
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000;

const UNIT_MS: Record<string, number> = {
	s: 1_000,
	m: 60 * 1_000,
	h: 60 * 60 * 1_000,
	d: 24 * 60 * 60 * 1_000,
};

/**
 * Parses a human-readable duration string like "30s", "5m", "1h30m", "2d".
 * Returns milliseconds, or null if invalid or non-positive.
 */
export function parseDuration(input: string): number | null {
	const trimmed = input.trim().toLowerCase();
	if (!trimmed) return null;

	const tokenPattern = /(\d+)([smhd])/g;
	let total = 0;
	let matchedLength = 0;
	let match: RegExpExecArray | null = tokenPattern.exec(trimmed);

	while (match !== null) {
		const value = Number(match[1]);
		const unit = match[2];
		const unitMs = unit ? UNIT_MS[unit] : undefined;
		if (!Number.isFinite(value) || value <= 0 || unitMs === undefined) {
			return null;
		}
		total += value * unitMs;
		matchedLength += match[0].length;
		match = tokenPattern.exec(trimmed);
	}

	if (matchedLength !== trimmed.length || total <= 0) {
		return null;
	}
	return total;
}

/**
 * Formats a duration in milliseconds into a compact human-readable string.
 */
export function formatDuration(ms: number): string {
	const clamped = Math.max(0, Math.round(ms / 1_000));
	if (clamped === 0) return "0s";

	const days = Math.floor(clamped / 86_400);
	const hours = Math.floor((clamped % 86_400) / 3_600);
	const minutes = Math.floor((clamped % 3_600) / 60);
	const seconds = clamped % 60;

	const parts: string[] = [];
	if (days > 0) parts.push(`${days}d`);
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0) parts.push(`${minutes}m`);
	if (seconds > 0 && days === 0) parts.push(`${seconds}s`);
	return parts.join(" ");
}

/**
 * Strips a single leading '@' added by pi's editor file autocomplete.
 */
export function stripAtPrefix(rawPath: string): string {
	return rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
}

/**
 * Shell-like quote-aware tokenizer that preserves the raw tail for inline prompts.
 */
interface Token {
	value: string;
	start: number;
	end: number;
}

function tokenizeWithOffsets(input: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	const len = input.length;

	while (i < len) {
		while (i < len && /\s/.test(input[i] ?? "")) i++;
		if (i >= len) break;

		const start = i;
		let value = "";
		let quote: "'" | '"' | null = null;

		while (i < len) {
			const ch = input[i] ?? "";
			if (quote) {
				if (ch === "\\" && quote === '"' && i + 1 < len) {
					value += input[i + 1] ?? "";
					i += 2;
				} else if (ch === quote) {
					quote = null;
					i++;
				} else {
					value += ch;
					i++;
				}
			} else if (ch === "'" || ch === '"') {
				quote = ch;
				i++;
			} else if (ch === "\\" && i + 1 < len) {
				value += input[i + 1] ?? "";
				i += 2;
			} else if (/\s/.test(ch)) {
				break;
			} else {
				value += ch;
				i++;
			}
		}

		if (quote !== null) {
			throw new LoopParseError(`Unclosed ${quote} quote in arguments.`);
		}

		tokens.push({ value, start, end: i });
	}

	return tokens;
}

function parsePositiveInt(raw: string, flag: string): number {
	if (!/^\d+$/.test(raw)) {
		throw new LoopParseError(`${flag} requires a positive integer, got "${raw}".`);
	}
	const n = Number(raw);
	if (!Number.isSafeInteger(n) || n < 1) {
		throw new LoopParseError(`${flag} requires a positive integer >= 1, got "${raw}".`);
	}
	return n;
}

/**
 * Parses the raw argument string passed to `/loop`.
 */
export function parseLoopCommand(rawArgs: string): ParsedLoopCommand {
	const tokens = tokenizeWithOffsets(rawArgs);
	const first = tokens[0];
	if (!first || first.value === "--help" || first.value === "-h" || first.value === "help") {
		return { kind: "help" };
	}

	if (first.value === "status") {
		if (tokens.length > 1) {
			throw new LoopParseError("`/loop status` does not accept additional arguments.");
		}
		return { kind: "status" };
	}

	if (first.value === "stop") {
		if (tokens.length === 1) {
			return { kind: "stop", now: false };
		}
		if (tokens.length === 2 && tokens[1]?.value === "--now") {
			return { kind: "stop", now: true };
		}
		throw new LoopParseError("Usage: /loop stop [--now]");
	}

	const intervalMs = parseDuration(first.value);
	if (intervalMs === null) {
		throw new LoopParseError(`Invalid interval "${first.value}". Use a duration like 30s, 5m, 1h, or 1h30m.`);
	}
	if (intervalMs < MIN_INTERVAL_MS) {
		throw new LoopParseError(`Interval must be at least 1s, got "${first.value}".`);
	}
	if (intervalMs > MAX_TIMER_MS) {
		throw new LoopParseError(`Interval cannot exceed 24d, got "${first.value}".`);
	}

	let maxCount: number | undefined;
	let maxDurationMs: number | undefined;
	let newSession = false;
	let filePath: string | undefined;
	let promptStartOffset: number | undefined;

	let idx = 1;
	while (idx < tokens.length) {
		const tok = tokens[idx];
		if (!tok) break;
		const val = tok.value;

		if (val === "--") {
			const next = tokens[idx + 1];
			if (next) {
				promptStartOffset = next.start;
			}
			break;
		}

		if (val === "--count" || val === "--max" || val === "-n") {
			const next = tokens[idx + 1];
			if (!next) throw new LoopParseError(`Missing value for ${val}.`);
			maxCount = parsePositiveInt(next.value, val);
			idx += 2;
			continue;
		}

		if (val === "--duration" || val === "--max-time" || val === "-d") {
			const next = tokens[idx + 1];
			if (!next) throw new LoopParseError(`Missing value for ${val}.`);
			const parsed = parseDuration(next.value);
			if (parsed === null) {
				throw new LoopParseError(`Invalid duration "${next.value}" for ${val}. Use e.g. 10m, 2h, 1h30m.`);
			}
			if (parsed > MAX_TIMER_MS) {
				throw new LoopParseError(`Duration cannot exceed 24d, got "${next.value}".`);
			}
			maxDurationMs = parsed;
			idx += 2;
			continue;
		}

		if (val === "--new") {
			newSession = true;
			idx += 1;
			continue;
		}

		if (val === "--file" || val === "-f") {
			const next = tokens[idx + 1];
			if (!next) throw new LoopParseError(`Missing file path for ${val}.`);
			const cleaned = stripAtPrefix(next.value).trim();
			if (!cleaned) {
				throw new LoopParseError(`Empty file path for ${val}.`);
			}
			filePath = cleaned;
			idx += 2;
			continue;
		}

		if (val.startsWith("-")) {
			throw new LoopParseError(`Unknown option "${val}". Use "--" before a prompt starting with "-".`);
		}

		promptStartOffset = tok.start;
		break;
	}

	const inlinePrompt = promptStartOffset !== undefined ? rawArgs.slice(promptStartOffset).trim() : undefined;

	if (filePath && inlinePrompt) {
		throw new LoopParseError("Cannot specify both --file and an inline prompt.");
	}
	if (!filePath && !inlinePrompt) {
		throw new LoopParseError("Missing prompt. Provide prompt text or --file <path>.");
	}

	return {
		kind: "start",
		intervalMs,
		...(maxCount !== undefined ? { maxCount } : {}),
		...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
		newSession,
		...(filePath !== undefined ? { filePath } : {}),
		...(inlinePrompt !== undefined ? { inlinePrompt } : {}),
	};
}
