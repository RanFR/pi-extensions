/**
 * The timeout cap, against a recording ExtensionAPI: what the tool_call handler leaves of the
 * timeout the model asked for. Nothing is executed here; the handler only rewrites the input.
 */

import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import shellTimeout from "../src/index.ts";

/** A tool call as the handler reads it: the tool's name and what the model put into it. */
interface Call {
	toolName: string;
	input: { command?: string; timeout?: unknown };
}

/** The extension loaded against a host that keeps its tool_call handler. */
function load() {
	const handlers = new Map<string, (event: ToolCallEvent) => unknown>();
	const host = {
		on: (event: string, handler: (event: ToolCallEvent) => unknown) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
	} as unknown as ExtensionAPI;
	shellTimeout(host);
	const handler = handlers.get("tool_call");
	if (!handler) throw new Error("the tool_call handler was not registered");

	/** What became of the call's timeout, and what the handler answered. */
	const capped = (toolName: string, timeout?: unknown): { timeout: unknown; answer: unknown } => {
		const call: Call = { toolName, input: { command: "ls", timeout } };
		const answer = handler(call as ToolCallEvent);
		return { timeout: call.input.timeout, answer };
	};
	return { handlers, capped };
}

describe("shell-timeout", () => {
	it("gives a call without a usable timeout the default", () => {
		const { capped } = load();
		for (const asked of [undefined, 0, -5, Number.NaN, "600"]) {
			expect(capped("bash", asked).timeout, String(asked)).toBe(300);
		}
	});

	it("reduces a timeout above the ceiling to it, and leaves one at it", () => {
		const { capped } = load();
		expect(capped("bash", 3600).timeout).toBe(600);
		expect(capped("bash", 600).timeout).toBe(600);
		expect(capped("bash", 601).timeout).toBe(600);
	});

	it("leaves a timeout within the range as the model asked for it", () => {
		const { capped } = load();
		expect(capped("bash", 1).timeout).toBe(1);
		expect(capped("bash", 120).timeout).toBe(120);
		expect(capped("bash", 12.5).timeout).toBe(12.5);
	});

	it("caps powershell like bash, and touches no other tool", () => {
		const { capped } = load();
		expect(capped("powershell", 900).timeout).toBe(600);
		for (const tool of ["read", "grep", "todo", "schedule_prompt"]) {
			expect(capped(tool, 900).timeout, tool).toBe(900);
			expect(capped(tool, undefined).timeout, tool).toBeUndefined();
		}
	});

	it("answers nothing, so the call goes on", () => {
		const { capped } = load();
		expect(capped("bash", 900).answer).toBeUndefined();
		expect(capped("bash", 10).answer).toBeUndefined();
	});

	it("subscribes to tool_call and to nothing else", () => {
		const { handlers } = load();
		expect([...handlers.keys()]).toEqual(["tool_call"]);
	});
});
