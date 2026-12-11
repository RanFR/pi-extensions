/**
 * Diagnostic log (src/debug.ts): off by default, one timestamped line per
 * message when PI_BATCH_DEBUG is set, located where every platform can write,
 * and never the reason a batch fails.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { debug, debugLogPath } from "../src/debug.ts";

let tmp: string;
const originalFlag = process.env.PI_BATCH_DEBUG;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "batch-runner-debug-test-"));
});

afterEach(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
	if (originalFlag === undefined) delete process.env.PI_BATCH_DEBUG;
	else process.env.PI_BATCH_DEBUG = originalFlag;
});

describe("debug log (src/debug.ts)", () => {
	it("writes nothing unless PI_BATCH_DEBUG is set", () => {
		delete process.env.PI_BATCH_DEBUG;
		const log = path.join(tmp, "debug.log");
		debug("runTask task=1", log);
		debug("runTask task=2", log);
		expect(fs.existsSync(log)).toBe(false);
	});

	it("appends one timestamped line per message", () => {
		process.env.PI_BATCH_DEBUG = "1";
		const log = path.join(tmp, "debug.log");
		debug("runTask task=1", log);
		debug("[cmd] dispatch args=status", log);
		const lines = fs.readFileSync(log, "utf-8").split("\n");
		expect(lines).toHaveLength(3); // two lines plus the trailing newline
		expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z runTask task=1$/);
		expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[cmd\] dispatch args=status$/);
		expect(lines[2]).toBe("");
	});

	it("never throws, even when the log cannot be written", () => {
		process.env.PI_BATCH_DEBUG = "1";
		expect(() => debug("task=1", path.join(tmp, "no-such-directory", "debug.log"))).not.toThrow();
	});

	it("lives in the OS temp directory, which exists on every platform", () => {
		// Regression: the path was hard-coded to `/tmp/<log file name>`, which
		// Windows does not have, so the log was silently never written there.
		// That directory is /tmp on Linux, /var/folders/… on macOS and %TEMP% on
		// Windows; the only thing that holds everywhere is that it can be written.
		const log = debugLogPath();
		expect(log).toBe(path.join(os.tmpdir(), "batch-runner-debug.log"));
		fs.accessSync(path.dirname(log), fs.constants.W_OK);
	});
});
