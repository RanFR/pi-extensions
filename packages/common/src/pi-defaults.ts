/**
 * How pi sends a conversation turn, read the way pi reads it.
 *
 * An extension that makes a model call of its own (/commit, a compaction it took over) waits
 * as long as a turn does and gives up when a turn would. pi puts the retry budget and the
 * request timeouts of settings.json on its own requests; `conversationTurn()` derives both
 * for any settings, with pi's `SettingsManager` doing the reading, so that a value pi cannot
 * parse is treated the way pi treats it and a default is pi's and not a copy of pi's.
 *
 * What pi does not hand out is kept here, each with the test that holds it to pi.
 *
 * @module
 */

import type { RetryPolicy, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";

/** How pi sends a conversation turn and retries it; an extension's own call shares both. */
export interface Turn {
	/** Retry of a turn that failed on a transient error. */
	policy: RetryPolicy;
	/** Request options pi adds for the agent loop: how long a request may hang, how often the provider layer retries it. */
	request: Required<Pick<SimpleStreamOptions, "maxRetryDelayMs" | "timeoutMs">> & Pick<SimpleStreamOptions, "maxRetries">;
}

/** The settings as an extension reads them: `pi.getSettings()`. */
export type PiSettings = ReturnType<ExtensionAPI["getSettings"]>;

/**
 * What pi passes as a request timeout when the idle timeout is disabled: the longest a timer
 * waits, which is to say no limit. pi does not export it; compaction-progress's parity test
 * holds it to what pi puts on its requests.
 */
export const NO_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Reads from `settings` how pi sends a conversation turn and retries it.
 *
 * A retry section or an idle timeout that is missing takes pi's default. An idle timeout pi
 * cannot read takes pi's default here as well, rather than failing a command over a setting
 * that belongs to the conversation.
 */
export function conversationTurn(settings: PiSettings): Turn {
	const manager = SettingsManager.inMemory(settings);
	const retry = manager.getRetrySettings();
	const provider = manager.getProviderRetrySettings();
	const idleTimeoutMs = httpIdleTimeoutMs(manager);
	return {
		policy: {
			enabled: retry.enabled,
			maxRetries: retry.maxRetries,
			baseDelayMs: retry.baseDelayMs,
			maxAgentDelayMs: retry.maxAgentDelayMs,
		},
		request: {
			timeoutMs: provider.timeoutMs ?? (idleTimeoutMs === 0 ? NO_TIMEOUT_MS : idleTimeoutMs),
			// pi retries a turn itself, so the provider layer stays at no retries of its own unless `retry.provider.maxRetries` says otherwise.
			maxRetries: provider.maxRetries,
			maxRetryDelayMs: provider.maxRetryDelayMs,
		},
	};
}

function httpIdleTimeoutMs(manager: SettingsManager): number {
	try {
		return manager.getHttpIdleTimeoutMs();
	} catch {
		return SettingsManager.inMemory().getHttpIdleTimeoutMs();
	}
}

/**
 * The thinking level pi starts a session on when neither its branch nor the settings name one
 * (pi's DEFAULT_THINKING_LEVEL, which the package does not export). session-clear's integration
 * test fails when a pi release changes it.
 */
export const PI_DEFAULT_THINKING_LEVEL: Parameters<ExtensionAPI["setThinkingLevel"]>[0] = "medium";

/** The frames and the pace of pi's own working indicator (pi-tui's loader), which pi does not export. commit's status line animates with them; nothing holds them to pi but the eye. */
export const SPINNER_FRAMES: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SPINNER_FRAME_MS = 80;
