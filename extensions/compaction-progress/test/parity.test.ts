/**
 * The extension repeats what pi puts on its own summary requests, with constants of its own
 * where pi's are not exported. pi is free to change them: this holds the copies to what a
 * SettingsManager of the installed pi answers.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PiSettings } from "../src/settings.ts";
import { PI_DEFAULTS, httpIdleTimeoutMs, requestOptions, requestTimeoutMs, retryPolicy, timeoutLabel } from "../src/takeover.ts";

/** A settings.json as a user might write it, with every value the extension repeats. */
const WRITTEN = {
	httpIdleTimeoutMs: "disabled",
	retry: { enabled: false, maxRetries: 5, baseDelayMs: 10, provider: { timeoutMs: 60_000, maxRetries: 2, maxRetryDelayMs: 5_000 } },
};

let root = "";
/** pi with nothing configured. */
let defaults: SettingsManager;
/** pi with `WRITTEN` in its settings.json. */
let configured: SettingsManager;

/** What pi passes where the idle timeout is disabled: sdk.ts of pi replaces zero by this. */
const idleOrNone = (idleTimeoutMs: number): number => (idleTimeoutMs === 0 ? PI_DEFAULTS.noTimeoutMs : idleTimeoutMs);

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "compaction-progress-parity-"));
	// Neither the test nor pi's code reads the real ~/.pi/agent: every path is under the temporary directory.
	const project = join(root, "project");
	const agent = join(root, "agent");
	const otherAgent = join(root, "configured-agent");
	for (const dir of [project, agent, otherAgent]) mkdirSync(dir);
	defaults = SettingsManager.create(project, agent, { projectTrusted: false });
	writeFileSync(join(otherAgent, "settings.json"), JSON.stringify(WRITTEN));
	configured = SettingsManager.create(project, otherAgent, { projectTrusted: false });
});

afterAll(() => {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		// Windows keeps a directory that is still in use; one left in tmpdir costs nothing.
	}
});

describe("the defaults the extension repeats", () => {
	it("are the retry policy pi gives its agent", () => {
		expect(PI_DEFAULTS.retry).toEqual(defaults.getRetrySettings());
		expect(retryPolicy({} as PiSettings)).toEqual(defaults.getRetrySettings());
	});

	it("are the provider retry delay and the idle timeout pi uses", () => {
		expect(PI_DEFAULTS.providerMaxRetryDelayMs).toBe(defaults.getProviderRetrySettings().maxRetryDelayMs);
		expect(PI_DEFAULTS.httpIdleTimeoutMs).toBe(defaults.getHttpIdleTimeoutMs());
		expect(requestTimeoutMs({} as PiSettings)).toBe(defaults.getHttpIdleTimeoutMs());
	});
});

describe("settings.json, read the way pi reads it", () => {
	it("gives the same retry policy", () => {
		expect(retryPolicy(configured.getSettings())).toEqual(configured.getRetrySettings());
	});

	it("gives the same request options", () => {
		const ours = requestOptions(configured.getSettings());
		const provider = configured.getProviderRetrySettings();
		expect(ours.maxRetries).toBe(provider.maxRetries);
		expect(ours.maxRetryDelayMs).toBe(provider.maxRetryDelayMs);
		// The provider timeout, else the idle timeout.
		expect(ours.timeoutMs).toBe(provider.timeoutMs ?? idleOrNone(configured.getHttpIdleTimeoutMs()));
		expect(ours.timeoutMs).toBe(60_000);
	});

	it('gives the same idle timeout, "disabled" included', () => {
		expect(httpIdleTimeoutMs(WRITTEN.httpIdleTimeoutMs)).toBe(configured.getHttpIdleTimeoutMs());
		expect(configured.getHttpIdleTimeoutMs()).toBe(0);
		const withoutProviderTimeout = { httpIdleTimeoutMs: "disabled" } as PiSettings;
		expect(requestTimeoutMs(withoutProviderTimeout)).toBe(idleOrNone(configured.getHttpIdleTimeoutMs()));
		expect(timeoutLabel(requestTimeoutMs(withoutProviderTimeout))).toBe("disabled");
	});
});
