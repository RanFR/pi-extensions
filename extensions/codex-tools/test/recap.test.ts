/**
 * /recap: what the command asks the model, and how it shows the answer. The model is a
 * script here: these tests pin the prompt (language, length, transcript, options) and
 * the display of a parsed, an unparsable and a refused answer.
 */

import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerRecapCommand } from "../src/commands/recap.ts";
import { RESPONSE_LANGUAGE } from "../src/language.ts";
import { createHost, lastNotice, type Host, type HostOptions } from "./fake-host.ts";

// The recap overlay renders its Markdown through pi's global theme.
beforeAll(() => {
	initTheme();
});

/** The visible conversation: one user turn, answered with a tool call. */
const BRANCH = [
	{ type: "message", message: { role: "user", content: [{ type: "text", text: "把日志改成 JSON" }] } },
	{
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "好的。" },
				{ type: "toolCall", name: "edit", arguments: { path: "logger.ts" } },
			],
		},
	},
];

const SUMMARY = "正在把日志改成 JSON，logger.ts 已改。";
const NEXT = "还差测试没补。";
/** The model's answer as the command wants it. */
const ANSWER = {
	content: [{ type: "text", text: JSON.stringify({ summary: SUMMARY, next_action: NEXT }) }],
	stopReason: "stop",
};

function setup(options: HostOptions = {}): Host {
	const { pi, host } = createHost({ branch: BRANCH, model: { id: "fake-1" }, auth: true, complete: async () => ANSWER, ...options });
	registerRecapCommand(pi);
	return host;
}

/** The text of the single message the command sent the model. */
function promptSentTo(host: Host): string {
	expect(host.modelCalls).toHaveLength(1);
	const request = host.modelCalls[0]!.request as { messages: Array<{ role: string; content: Array<{ text: string }> }> };
	expect(request.messages).toHaveLength(1);
	return request.messages[0]!.content[0]!.text;
}

/** Runs the command until the recap is open; the caller closes it with `finish()`. */
async function openRecap(host: Host) {
	const run = host.command.handler("", host.ctx);
	await vi.waitFor(() => expect(host.overlays).toHaveLength(1));
	return { rendered: host.overlays[0]!.render(100).join("\n"), finish: () => host.closeOverlay(), run };
}

describe("/recap", () => {
	it("asks the model for a recap in the response language, over the visible conversation", async () => {
		const host = setup();
		const { rendered, finish, run } = await openRecap(host);

		const prompt = promptSentTo(host);
		expect(prompt).toContain(`Write in ${RESPONSE_LANGUAGE}, whether the conversation is in that language or not`);
		expect(prompt).toContain("never more than 300");
		expect(prompt).toContain("User: 把日志改成 JSON");
		expect(prompt).toContain('Tool edit was called with args {"path":"logger.ts"}');
		// One low-effort call of its own, with the session's model: nothing of it lands in the session's cache or history.
		expect(host.modelCalls[0]!.model).toEqual({ id: "fake-1" });
		expect(host.modelCalls[0]!.options).toMatchObject({ reasoningEffort: "low", cacheRetention: "none" });
		expect(host.sent).toEqual([]);

		expect(rendered).toContain(SUMMARY);
		expect(rendered).toContain(NEXT);
		finish();
		await run;
		expect(host.statuses).toEqual([
			["recap", "Generating recap..."],
			["recap", undefined],
		]);
	});

	it("shows whatever the model wrote when it is not the expected JSON", async () => {
		const host = setup({ complete: async () => ({ content: [{ type: "text", text: "这次没有按格式回答。" }], stopReason: "stop" }) });
		const { rendered, finish, run } = await openRecap(host);
		expect(rendered).toContain("这次没有按格式回答。");
		expect(rendered).not.toContain("Next action");
		finish();
		await run;
	});

	it("outside the TUI it notifies instead of opening an overlay", async () => {
		const host = setup({ mode: "rpc" });
		await host.command.handler("", host.ctx);
		expect(host.overlays).toEqual([]);
		expect(lastNotice(host).message).toBe(`Recap: ${SUMMARY} | Next: ${NEXT}`);
	});

	it("reports why the model call failed, instead of blaming an empty recap", async () => {
		// Regression: pi-ai answers a failed request with stopReason "error" and no text, which
		// came out as "Could not generate a recap: empty recap".
		const failed = setup({ complete: async () => ({ content: [], stopReason: "error", errorMessage: " 401 invalid api key " }) });
		await failed.command.handler("", failed.ctx);
		expect(failed.overlays).toEqual([]);
		expect(lastNotice(failed)).toEqual({ message: "Could not generate a recap: 401 invalid api key", type: "error" });

		const mute = setup({ complete: async () => ({ content: [], stopReason: "error" }) });
		await mute.command.handler("", mute.ctx);
		expect(lastNotice(mute).message).toBe("Could not generate a recap: the model stopped: error");
	});

	it("says the call was aborted, and opens nothing", async () => {
		const host = setup({ complete: async () => ({ content: [], stopReason: "aborted" }) });
		await host.command.handler("", host.ctx);
		expect(host.overlays).toEqual([]);
		expect(lastNotice(host)).toEqual({ message: "Recap cancelled", type: "info" });
	});

	it("refuses, without calling the model, when there is nothing to recap or no model to call", async () => {
		const empty = setup({ branch: [] });
		await empty.command.handler("", empty.ctx);
		expect(lastNotice(empty).message).toBe("There is no conversation history to recap");

		const noModel = setup({ model: undefined });
		await noModel.command.handler("", noModel.ctx);
		expect(lastNotice(noModel).message).toBe("No model selected");

		const noAuth = setup({ auth: false });
		await noAuth.command.handler("", noAuth.ctx);
		expect(lastNotice(noAuth).message).toBe("No authentication configured for the current model");

		for (const host of [empty, noModel, noAuth]) expect(host.modelCalls).toEqual([]);
	});
});
