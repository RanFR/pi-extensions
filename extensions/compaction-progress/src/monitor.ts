/**
 * What the footer says while pi compacts the context, and the report /compact-progress shows
 * afterwards: the phases a compaction goes through, how long each took, and the counters other
 * modules feed in.
 *
 * There is no clock and no UI here. Time comes in as a number, so that the tests can turn it,
 * and the line is a string for whoever shows it.
 *
 * A compaction has no percentage to show: how long the summary will be is not known before the
 * model has written it. What can be said is whether it is still moving (how much has arrived,
 * how fast, how long nothing has), where the time went (waiting for the model, thinking,
 * writing, retrying), and how often a request was started over.
 *
 * @module
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { Mode } from "./settings.ts";

/** What started the compaction, in pi's words. */
type CompactionReason = "manual" | "threshold" | "overflow";
type Outcome = "done" | "failed" | "cancelled";
/** What a piece of the model's output is: its thinking, or the summary itself. */
export type StreamKind = "thinking" | "text";

const PHASES = ["preparing", "waiting", "thinking", "writing", "retrying"] as const;
type Phase = (typeof PHASES)[number];

/** Nothing from the model for this long, and the request is shown as stalled. */
export const STALL_MS = 60_000;
/** The rate is measured over the output of this much of the recent past. */
const RATE_WINDOW_MS = 30_000;
/** The rate is shown once there is this much of it to measure. */
const RATE_MIN_MS = 3_000;
/** The footer is shared with other extensions, so a reason is cut to this many characters. */
const MAX_ERROR_CHARS = 64;

const REASONS: Record<CompactionReason, string> = { manual: "manual", threshold: "auto", overflow: "overflow" };
const OUTCOME_VERBS: Record<Outcome, string> = { done: "done in", failed: "failed after", cancelled: "cancelled after" };
const PHASE_LABELS: Record<Phase, string> = {
	preparing: "Preparing",
	waiting: "Waiting for the model",
	thinking: "Thinking",
	writing: "Writing the summary",
	retrying: "Waiting to retry",
};

export interface CompactionStart {
	reason: CompactionReason;
	mode: Mode;
	/** Context tokens before the compaction, as pi estimated them. */
	tokensBefore: number;
	/** The messages the summary is made of. */
	messages: number;
	/** How many requests the summary takes: two when the cut splits a turn. */
	steps: number;
}

export interface CompactionEnd {
	outcome: Outcome;
	/** `done`: the length of the summary pi recorded, in characters. */
	summaryChars?: number;
	/** `done`: what the requests that wrote the summary used. */
	usage?: Usage;
	/** `failed`: why, in pi's words. */
	error?: string;
}

/** What the module that makes the summary call, if any, reports to the monitor. */
export interface Progress {
	/**
	 * A summary request went out. `step` counts the requests of one compaction from 1, as the
	 * extension knows them; pi's own requests are not counted that precisely and give no step.
	 */
	requestStarted(step?: number): void;
	/** The model produced `chars` more characters of its thinking, or of the summary. */
	received(kind: StreamKind, chars: number): void;
	/** Something arrived from the model that was neither, the start of a block for instance. */
	activity(): void;
	/** A failed request is tried again in `delayMs`. */
	retry(attempt: number, maxAttempts: number, delayMs: number, reason: string): void;
	/** The idle timeout of a summary request, for the hint that says when a stalled one is given up. */
	idleTimeout(label: string | undefined): void;
	/** Worth reading in the report, not worth a place in the footer. */
	note(text: string): void;
	/** The extension could not make the summary call; pi makes it now, as in observe mode. */
	fellBack(): void;
}

interface Run {
	info: CompactionStart;
	startedAt: number;
	phase: Phase;
	/** When the current phase began. */
	since: number;
	/** How long each phase lasted so far; the time of the running phase is added as it goes on. */
	durations: Record<Phase, number>;
	/** Summary requests that went out, a retried one included. */
	requests: number;
	/** How many times the request being waited for was made: more than 1 after a retry. */
	attempts: number;
	/** The request being waited for, counted from 1 when the extension makes the calls. */
	step: number;
	/** When the request being waited for went out. */
	requestAt: number | undefined;
	/** How long the first piece of output of the latest request took. */
	firstTokenMs: number | undefined;
	thinkingChars: number;
	summaryChars: number;
	/** When something last arrived from the model. */
	lastEventAt: number | undefined;
	/** The output so far at moments in the recent past: what the rate is measured on. */
	samples: Array<{ at: number; chars: number }>;
	idleTimeout: string | undefined;
	retry: { attempt: number; maxAttempts: number; until: number; reason: string } | undefined;
	notes: string[];
	end: CompactionEnd | undefined;
	endedAt: number | undefined;
}

/** One compaction at a time; the last one stays for the report until the next begins. */
export class CompactionMonitor implements Progress {
	private run: Run | undefined;
	/** Called whenever the phase, the attempt or the end changed, for a footer that has no clock to rewrite it. */
	private readonly onChange: () => void;

	constructor(onChange: () => void = () => {}) {
		this.onChange = onChange;
	}

	get active(): boolean {
		return this.run !== undefined && this.run.end === undefined;
	}

	get mode(): Mode | undefined {
		return this.run?.info.mode;
	}

	start(info: CompactionStart, now: number = Date.now()): void {
		this.run = {
			info,
			startedAt: now,
			phase: "preparing",
			since: now,
			durations: { preparing: 0, waiting: 0, thinking: 0, writing: 0, retrying: 0 },
			requests: 0,
			attempts: 1,
			step: 0,
			requestAt: undefined,
			firstTokenMs: undefined,
			thinkingChars: 0,
			summaryChars: 0,
			lastEventAt: undefined,
			samples: [],
			idleTimeout: undefined,
			retry: undefined,
			notes: [],
			end: undefined,
			endedAt: undefined,
		};
	}

	requestStarted(step?: number, now: number = Date.now()): void {
		const run = this.running();
		if (!run) return;
		run.requests++;
		if (step !== undefined) run.step = step;
		// The request that was to be retried is on its way now; the countdown has served its turn.
		run.retry = undefined;
		run.requestAt = now;
		run.firstTokenMs = undefined;
		// The rate is of the request being waited for, not of the one before it.
		run.samples = [];
		this.enter(run, "waiting", now);
	}

	received(kind: StreamKind, chars: number, now: number = Date.now()): void {
		const run = this.running();
		if (!run) return;
		if (run.firstTokenMs === undefined && run.requestAt !== undefined) run.firstTokenMs = now - run.requestAt;
		if (kind === "thinking") run.thinkingChars += chars;
		else run.summaryChars += chars;
		run.lastEventAt = now;
		run.samples.push({ at: now, chars: run.thinkingChars + run.summaryChars });
		this.enter(run, kind === "thinking" ? "thinking" : "writing", now);
	}

	activity(now: number = Date.now()): void {
		const run = this.running();
		if (run) run.lastEventAt = now;
	}

	retry(attempt: number, maxAttempts: number, delayMs: number, reason: string, now: number = Date.now()): void {
		const run = this.running();
		if (!run) return;
		run.retry = { attempt, maxAttempts, until: now + delayMs, reason: shorten(reason) };
		run.attempts++;
		this.enter(run, "retrying", now);
	}

	idleTimeout(label: string | undefined): void {
		if (this.run) this.run.idleTimeout = label;
	}

	note(text: string): void {
		if (this.run) this.run.notes.push(text);
	}

	fellBack(now: number = Date.now()): void {
		const run = this.running();
		if (!run) return;
		run.info = { ...run.info, mode: "observe" };
		run.requests = 0;
		run.attempts = 1;
		run.step = 0;
		run.retry = undefined;
		this.enter(run, "preparing", now);
	}

	finish(end: CompactionEnd, now: number = Date.now()): void {
		const run = this.running();
		if (!run) return;
		run.durations[run.phase] += now - run.since;
		run.retry = undefined;
		run.end = end;
		run.endedAt = now;
		this.onChange();
	}

	/** The line of the footer: the current compaction's, or the last one's. Undefined before the first. */
	line(now: number = Date.now()): string | undefined {
		const run = this.run;
		if (!run) return undefined;
		const elapsed = formatDuration((run.endedAt ?? now) - run.startedAt);
		if (run.end) return this.finalLine(run.end, run, elapsed);

		const parts = [`compaction ${elapsed}`, REASONS[run.info.reason]];
		if (run.retry) {
			const seconds = Math.max(1, Math.ceil((run.retry.until - now) / 1000));
			parts.push(`retry ${run.retry.attempt}/${run.retry.maxAttempts} in ${seconds}s`, run.retry.reason);
		} else {
			switch (run.phase) {
				case "preparing":
					break;
				case "waiting":
					parts.push("waiting for the model");
					break;
				case "retrying":
					parts.push("waiting to retry");
					break;
				case "thinking":
				case "writing": {
					if (run.info.steps > 1) parts.push(`step ${run.step}/${run.info.steps}`);
					parts.push(run.phase === "thinking" ? "thinking" : "writing the summary");
					parts.push(`${formatInt(run.thinkingChars + run.summaryChars)} ch`);
					const rate = ratePerSecond(run, now);
					if (rate !== undefined) parts.push(`${rate.toFixed(1)} ch/s`);
					break;
				}
			}
			if (run.phase !== "thinking" && run.phase !== "writing") parts.push(`${formatTokens(run.info.tokensBefore)} tok`);
			if (run.info.mode === "detailed") {
				// A later attempt is worth saying while its output is still awaited, not once it flows.
				if (run.phase === "waiting" && run.attempts > 1) parts.push(`attempt ${run.attempts}`);
				const stall = this.stall(run, now);
				if (stall) parts.push(stall);
			}
		}
		return parts.join(" · ");
	}

	/** Changes when the footer has to be rewritten even where nothing ticks: a new phase, a new attempt, the end. */
	phaseKey(): string {
		const run = this.run;
		if (!run) return "none";
		if (run.end) return `end:${run.end.outcome}`;
		return `${run.phase}:${run.retry?.attempt ?? 0}`;
	}

	/** The current or the last compaction in a few lines, for /compact-progress. Undefined before the first. */
	report(now: number = Date.now()): string | undefined {
		const run = this.run;
		if (!run) return undefined;
		const head = run.end
			? `Last compaction: ${OUTCOME_VERBS[run.end.outcome]} ${formatDuration((run.endedAt ?? now) - run.startedAt)}`
			: "Compaction in progress";
		const lines = [
			head,
			`Trigger: ${run.info.reason} · mode: ${run.info.mode}`,
			`Context before: ${formatInt(run.info.tokensBefore)} tokens in ${formatInt(run.info.messages)} messages`,
			`Requests: ${formatInt(run.requests)}${run.attempts > 1 ? ` (${formatInt(run.attempts - 1)} retried)` : ""}${run.firstTokenMs === undefined ? "" : ` · first output after ${formatDuration(run.firstTokenMs)}`}`,
		];
		for (const phase of PHASES) {
			const spent = run.durations[phase] + (!run.end && run.phase === phase ? now - run.since : 0);
			if (spent > 0) lines.push(`  ${PHASE_LABELS[phase]}: ${formatDuration(spent)}`);
		}
		if (run.thinkingChars > 0 || run.summaryChars > 0) {
			lines.push(`Output seen: ${formatInt(run.thinkingChars)} ch thinking, ${formatInt(run.summaryChars)} ch summary`);
		}
		if (run.end?.usage) {
			const used = run.end.usage;
			lines.push(`Summary usage: ${formatInt(used.input + used.cacheRead + used.cacheWrite)} tokens in, ${formatInt(used.output)} out`);
		}
		if (run.end?.outcome === "failed" && run.end.error) lines.push(`Error: ${run.end.error}`);
		lines.push(...run.notes);
		return lines.join("\n");
	}

	private running(): Run | undefined {
		return this.run !== undefined && this.run.end === undefined ? this.run : undefined;
	}

	private enter(run: Run, phase: Phase, now: number): void {
		run.durations[run.phase] += now - run.since;
		run.phase = phase;
		run.since = now;
		this.onChange();
	}

	/** How long nothing has arrived, once that is worth saying; undefined while output keeps coming. */
	private stall(run: Run, now: number): string | undefined {
		if (run.requestAt === undefined) return undefined;
		const idle = now - (run.lastEventAt ?? run.requestAt);
		if (idle < STALL_MS) return undefined;
		return `no data for ${formatDuration(idle)} (timeout ${run.idleTimeout ?? "unknown"})`;
	}

	private finalLine(end: CompactionEnd, run: Run, elapsed: string): string {
		switch (end.outcome) {
			case "done": {
				const chars = end.summaryChars ?? run.summaryChars;
				const line = `compaction done in ${elapsed} · ${formatTokens(run.info.tokensBefore)} tok → summary ${formatInt(chars)} ch`;
				return end.usage?.output ? `${line} · ${formatInt(end.usage.output)} tok out` : line;
			}
			case "failed": {
				const reason = end.error ? shorten(end.error, MAX_ERROR_CHARS) : "";
				return reason ? `compaction failed after ${elapsed} · ${reason}` : `compaction failed after ${elapsed}`;
			}
			case "cancelled":
				return `compaction cancelled after ${elapsed}`;
		}
	}
}

/** The characters per second over the recent past, once there is enough of it to measure. */
function ratePerSecond(run: Run, now: number): number | undefined {
	const first = run.samples[0];
	if (!first) return undefined;
	// The last sample from before the window, where there is one: the rate is what came since.
	let base = first;
	for (const sample of run.samples) {
		if (sample.at >= now - RATE_WINDOW_MS) break;
		base = sample;
	}
	const spanMs = now - base.at;
	if (spanMs < RATE_MIN_MS) return undefined;
	const chars = run.thinkingChars + run.summaryChars;
	return Math.max(0, chars - base.chars) / (spanMs / 1000);
}

/** `45s`, `12m34s`, `2h03m`; negative input reads as `0s`. */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** `2,081`, with the separator pi's English output uses. */
export function formatInt(count: number): string {
	return count.toLocaleString("en-US");
}

/** A token count as short as it reads: `999`, `86.3k`, `1.2M`. */
export function formatTokens(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 1_000_000) return `${rounded(count / 1_000)}k`;
	return `${rounded(count / 1_000_000)}M`;
}

/** One decimal, left out when it is zero. */
function rounded(value: number): string {
	const text = value.toFixed(1);
	return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** The first line of `text`, on one line and cut to `max` characters. */
export function shorten(text: string, max: number = MAX_ERROR_CHARS): string {
	const line =
		text
			.split("\n")
			.map((part) => part.trim())
			.find((part) => part !== "") ?? "";
	return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}
