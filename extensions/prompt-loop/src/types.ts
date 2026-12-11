/**
 * Core types and narrow host interfaces for prompt-loop.
 *
 * Modules under src/ (except index.ts) depend only on these narrow interfaces,
 * keeping unit tests completely decoupled from pi's runtime.
 */

export type LoopPhase = "running" | "waiting" | "stopping" | "stopped";

export type LoopStopReason = "max-count" | "max-duration" | "aborted" | "manual-stop" | "shutdown";

export interface LoopConfig {
	/** Polling interval in milliseconds. */
	intervalMs: number;
	/** Maximum number of prompt executions (optional). */
	maxCount?: number;
	/** Maximum total runtime in milliseconds (optional). */
	maxDurationMs?: number;
	/** Whether to start a fresh session for each repetition. */
	newSession: boolean;
	/** Prompt text to send on each execution. */
	prompt: string;
	/** Display label for prompt source ("inline" or file path). */
	promptSource: string;
}

export interface LoopSnapshot {
	config: LoopConfig;
	phase: LoopPhase;
	startedAt: number;
	endedAt?: number;
	runsStarted: number;
	runsCompleted: number;
	runsErrored: number;
	inFlight: boolean;
	nextCheckAt?: number;
	stopReason?: LoopStopReason;
}

export interface SettledInfo {
	aborted: boolean;
	stopReason?: string;
}

interface LoopUI {
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
	setWidget(key: string, content: string[] | undefined): void;
}

export interface LoopSessionLeg {
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	abort(): void;
	getLastAssistantStopReason(): string | undefined;
	/**
	 * Sends the prompt. Resolves once the run is over; rejects when the host refused it
	 * outright (no model selected, ...), in which case no run exists and nothing will
	 * settle it.
	 */
	sendPrompt(prompt: string): Promise<void>;
	ui: LoopUI;
	newSession(opts: { withSession: (fresh: LoopSessionLeg) => void | Promise<void> }): Promise<{ cancelled?: boolean }>;
}

export interface LoopTimers {
	now(): number;
	setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
	clearInterval(id: ReturnType<typeof setInterval>): void;
	setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
	clearTimeout(id: ReturnType<typeof setTimeout>): void;
}
