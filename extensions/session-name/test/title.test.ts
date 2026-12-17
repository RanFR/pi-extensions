import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { buildNamingRequest, MAX_TITLE_WIDTH, SHORT_PROMPT_WIDTH, sanitizeTitle, shortPromptTitle } from "../src/title.ts";

describe("shortPromptTitle", () => {
	it("is the prompt itself when it fits on one line", () => {
		expect(shortPromptTitle("fix the login bug")).toBe("fix the login bug");
		expect(shortPromptTitle("  把 README 里的安装步骤更新一下  ")).toBe("把 README 里的安装步骤更新一下");
	});

	it("folds whitespace", () => {
		expect(shortPromptTitle("fix   the\tlogin   bug")).toBe("fix the login bug");
	});

	it("is undefined for a prompt too long to be a name, counting a CJK character as two columns", () => {
		expect(shortPromptTitle("a".repeat(SHORT_PROMPT_WIDTH))).toBeDefined();
		expect(shortPromptTitle("a".repeat(SHORT_PROMPT_WIDTH + 1))).toBeUndefined();
		const wide = SHORT_PROMPT_WIDTH / 2;
		expect(visibleWidth("测".repeat(wide))).toBe(SHORT_PROMPT_WIDTH);
		expect(shortPromptTitle("测".repeat(wide))).toBeDefined();
		expect(shortPromptTitle("测".repeat(wide + 1))).toBeUndefined();
	});

	it("is undefined for a prompt of several lines, or of nothing", () => {
		expect(shortPromptTitle("fix the bug\nand add a test")).toBeUndefined();
		expect(shortPromptTitle("   ")).toBeUndefined();
	});
});

describe("sanitizeTitle", () => {
	it("keeps a plain name as it is", () => {
		expect(sanitizeTitle("Fix login page crash")).toBe("Fix login page crash");
		expect(sanitizeTitle("排查 refreshToken 偶发 401")).toBe("排查 refreshToken 偶发 401");
	});

	it("removes what the model put around the name, in whatever order it is layered", () => {
		expect(sanitizeTitle('Title: "Fix settings page crash".')).toBe("Fix settings page crash");
		expect(sanitizeTitle("会话名称：升级 Node 22。")).toBe("升级 Node 22");
		expect(sanitizeTitle("**「排查 refreshToken 偶发 401」**。")).toBe("排查 refreshToken 偶发 401");
		expect(sanitizeTitle("`retry.maxRetries`")).toBe("retry.maxRetries");
		expect(sanitizeTitle("# Refactor auth")).toBe("Refactor auth");
		expect(sanitizeTitle("《》“”")).toBeUndefined();
	});

	it("takes the name from the first line that holds one", () => {
		expect(sanitizeTitle("Fix login\n\nThe name names the failing page.")).toBe("Fix login");
		expect(sanitizeTitle("Title:\nFix login")).toBe("Fix login");
		expect(sanitizeTitle("Sure, here is a title:\nFix login")).toBe("Fix login");
		expect(sanitizeTitle("好的，以下是会话名：\n修复登录")).toBe("修复登录");
	});

	it("keeps the punctuation a name ends with when it is not a full stop", () => {
		expect(sanitizeTitle("2+2?")).toBe("2+2?");
		expect(sanitizeTitle("Upgrade to Node 22!")).toBe("Upgrade to Node 22!");
	});

	it("is undefined for an answer without a name", () => {
		expect(sanitizeTitle("")).toBeUndefined();
		expect(sanitizeTitle(" \n ")).toBeUndefined();
		expect(sanitizeTitle("...")).toBeUndefined();
		expect(sanitizeTitle("???")).toBeUndefined();
		expect(sanitizeTitle("Title:")).toBeUndefined();
	});

	it("cuts a name wider than the limit, with an ellipsis, in columns", () => {
		const long = "Fix the settings page crash on Firefox for good, with a regression test";
		const cut = sanitizeTitle(long);
		expect(cut).toBeDefined();
		expect(cut).not.toBe(long);
		expect(cut?.startsWith("Fix the settings page crash")).toBe(true);
		expect(cut?.endsWith("…")).toBe(true);
		expect(visibleWidth(cut!)).toBeLessThanOrEqual(MAX_TITLE_WIDTH);

		const wide = sanitizeTitle("测".repeat(40));
		expect(visibleWidth(wide!)).toBeLessThanOrEqual(MAX_TITLE_WIDTH);
		expect(wide?.endsWith("…")).toBe(true);
	});

	it("stores plain text: a name cut for the screen carries no terminal escape sequences", () => {
		// Regression: the name was cut with pi-tui's truncateToWidth, which frames its ellipsis
		// in reset sequences for styled screen text. Those went into the session file.
		for (const name of [
			sanitizeTitle("Fix the settings page crash on Firefox for good, with a test"),
			sanitizeTitle("排查 refreshToken 偶发 401，顺便补一个回归测试"),
			// A grapheme of its own (emoji, skin tone, joiner): not cut in half either.
			sanitizeTitle("升级 👍🏽 依赖".repeat(8)),
		]) {
			expect(name).toBeDefined();
			expect(name).not.toContain("\u001b");
			expect(visibleWidth(name!)).toBeLessThanOrEqual(MAX_TITLE_WIDTH);
		}
	});

	it("does not cut a wide character in half", () => {
		// 47 columns of text and one more wide character: the character is left out whole, not halved.
		const name = sanitizeTitle(`${"a".repeat(47)}测`);
		expect(name).toBe(`${"a".repeat(47)}…`);
	});
});

describe("buildNamingRequest", () => {
	it("sends one prompt as it is, under the system prompt for a first prompt", () => {
		const request = buildNamingRequest(["Fix the bug\n\nIt crashes on start. "]);
		expect(request.systemPrompt).toContain("from the first prompt");
		expect(request.systemPrompt).not.toContain("oldest first");
		expect(request.userText).toBe("Name the session that starts with this prompt.\n\n<prompt>\nFix the bug\n\nIt crashes on start.\n</prompt>");
	});

	it("cuts a long prompt and keeps its beginning and its end, saying how much went missing", () => {
		const head = "a".repeat(3000);
		const tail = "b".repeat(1000);
		const prompt = `${head}MIDDLE${"b".repeat(3000)}`;
		const request = buildNamingRequest([prompt]);
		expect(request.userText).toContain(head);
		expect(request.userText).toContain(tail);
		expect(request.userText).not.toContain("MIDDLE");
		expect(request.userText).toContain(`[… ${prompt.length - 4000} characters cut …]`);
		// The cut is marked where it is made: the end follows the note.
		expect(request.userText.indexOf("characters cut")).toBeLessThan(request.userText.indexOf(tail));
	});

	it("lists the prompts of a session for a new name, oldest first", () => {
		const request = buildNamingRequest(["first", "second", "third"]);
		expect(request.systemPrompt).toContain("oldest first");
		expect(request.systemPrompt).not.toContain("from the first prompt");
		expect(request.userText).toContain("<prompts>\n1. first\n\n2. second\n\n3. third\n</prompts>");
	});

	it("lists the first twenty prompts and notes the rest", () => {
		const prompts = Array.from({ length: 25 }, (_value, index) => `prompt ${index + 1}`);
		const request = buildNamingRequest(prompts);
		expect(request.userText).toContain("1. prompt 1");
		expect(request.userText).toContain("20. prompt 20");
		expect(request.userText).not.toContain("prompt 21");
		expect(request.userText).toContain("[… 5 more prompts …]");
	});
});
