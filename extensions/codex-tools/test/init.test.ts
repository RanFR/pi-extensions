/**
 * /init: the prompt it sends into the session, and the cases where it sends nothing.
 * The command looks at the file system for one thing only — whether AGENTS.md exists —
 * so these tests run it in a temporary directory.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerInitCommand } from "../src/commands/init.ts";
import { RESPONSE_LANGUAGE } from "../src/language.ts";
import { createHost, lastNotice, sentPrompt, type Host, type HostOptions } from "./fake-host.ts";

const open: string[] = [];
afterEach(() => {
	for (const dir of open.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A host whose /init runs in a fresh directory without an AGENTS.md. */
function setup(options: HostOptions = {}): { host: Host; cwd: string } {
	const cwd = mkdtempSync(join(tmpdir(), "init-test-"));
	open.push(cwd);
	const { pi, host } = createHost({ cwd, ...options });
	registerInitCommand(pi);
	return { host, cwd };
}

describe("/init", () => {
	it("sends a prompt that asks for an AGENTS.md written in the response language", async () => {
		const { host } = setup();
		await host.command.handler("", host.ctx);

		const prompt = sentPrompt(host);
		expect(prompt).toContain("Generate a file named AGENTS.md");
		expect(prompt).toContain(`Write it in ${RESPONSE_LANGUAGE}`);
		// Said again at the very end, where the model reads it last.
		expect(prompt.trimEnd().endsWith("exactly as they appear in the repository.")).toBe(true);
		expect(host.notices).toEqual([]);
	});

	it("appends its arguments as additional instructions", async () => {
		const { host } = setup();
		await host.command.handler("重点写测试约定", host.ctx);
		expect(sentPrompt(host).endsWith("\n\nAdditional user instructions: 重点写测试约定")).toBe(true);
	});

	it("queues the prompt behind the running turn instead of interrupting it", async () => {
		const { host } = setup({ idle: false });
		await host.command.handler("", host.ctx);
		expect(host.sent[0]?.options).toEqual({ deliverAs: "followUp" });
	});

	it("warns and sends nothing when AGENTS.md already exists", async () => {
		const { host, cwd } = setup();
		writeFileSync(join(cwd, "AGENTS.md"), "# already here\n");
		await host.command.handler("", host.ctx);
		expect(host.sent).toEqual([]);
		expect(lastNotice(host).message).toContain("AGENTS.md already exists");
	});
});
