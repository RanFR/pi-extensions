import { describe, expect, it } from "vitest";
import { ManifestParseError, parseManifest } from "../src/parser.ts";

describe("parseManifest", () => {
	it("parses basic separators and multiple tasks", () => {
		const tasks = parseManifest("---\n任务一\n提示词 A\n---\n任务二\n提示词 B\n");
		expect(tasks).toHaveLength(2);
		expect(tasks[0]).toMatchObject({ index: 1, mode: "new", title: "任务一", prompt: "提示词 A" });
		expect(tasks[1]).toMatchObject({ index: 2, mode: "new", title: "任务二", prompt: "提示词 B" });
	});

	it("ignores the file header before the first ---", () => {
		const tasks = parseManifest("# 批次说明\n日期：2025-06-20\n\n---\n任务一\n正文\n");
		expect(tasks).toHaveLength(1);
		expect(tasks[0]!.title).toBe("任务一");
	});

	it("throws without a --- separator (0 tasks)", () => {
		expect(() => parseManifest("只有一些说明文字\n没有任务")).toThrow(ManifestParseError);
	});

	it("throws on an empty file", () => {
		expect(() => parseManifest("")).toThrow(ManifestParseError);
	});

	it("Chinese markers are NOT recognized (English-only): bracketed text stays in the title, default mode applies", () => {
		const tasks = parseManifest("---\n[新会话] A\n正文 a\n---\n[继续] B\n正文 b\n");
		expect(tasks[0]!.mode).toBe("new");
		expect(tasks[0]!.title).toBe("[新会话] A");
		expect(tasks[1]!.mode).toBe("new");
		expect(tasks[1]!.title).toBe("[继续] B");
	});

	it("English markers are case-insensitive", () => {
		const tasks = parseManifest("---\n[NEW] A\n正文\n---\n[Continue] B\n正文\n---\n[continue] C\n正文\n");
		expect(tasks.map((t) => t.mode)).toEqual(["new", "continue", "continue"]);
	});

	it("defaults to a new session without a marker", () => {
		const tasks = parseManifest("---\n修复登录页样式\n调整按钮位置\n");
		expect(tasks[0]!.mode).toBe("new");
		expect(tasks[0]!.title).toBe("修复登录页样式");
		expect(tasks[0]!.prompt).toBe("调整按钮位置");
	});

	it("text after the marker on a marked line is the title", () => {
		const tasks = parseManifest("---\n[new]重构导入模块\n正文第一行\n正文第二行\n");
		expect(tasks[0]!.title).toBe("重构导入模块");
		expect(tasks[0]!.prompt).toBe("正文第一行\n正文第二行");
	});

	it("single-line entry: title = first body line", () => {
		const tasks = parseManifest("---\n只写一句话的任务\n");
		expect(tasks[0]!.title).toBe("只写一句话的任务");
		expect(tasks[0]!.prompt).toBe("只写一句话的任务");
	});

	it("multi-line body keeps blank lines and is trimmed at both ends", () => {
		const tasks = parseManifest("---\n任务\n第一行\n\n第三行\n\n\n");
		expect(tasks[0]!.prompt).toBe("第一行\n\n第三行");
	});

	it("handles CRLF line endings", () => {
		const tasks = parseManifest("---\r\n[continue] 任务 A\r\n正文 1\r\n正文 2\r\n---\r\n任务 B\r\n正文 b\r\n");
		expect(tasks).toHaveLength(2);
		expect(tasks[0]).toMatchObject({ mode: "continue", title: "任务 A", prompt: "正文 1\n正文 2" });
	});

	it("skips empty and whitespace-only entries", () => {
		const tasks = parseManifest("---\n\n   \n---\n任务\n正文\n---\n\t\n---\n任务二\n正文二\n");
		expect(tasks).toHaveLength(2);
		expect(tasks[1]!.index).toBe(2);
	});

	it("refuses the fields of a possible later version after a bare marker, instead of ignoring them", () => {
		// Ignored until now: a `retries:` that applied to nothing read as a setting that was in force.
		for (const field of ["model", "timeout", "retries", "max-turns", "on-exhaust"]) {
			expect(() => parseManifest(`---\n[new]\n${field}: 1\n重构导入模块\n正文\n`), field).toThrow(ManifestParseError);
		}
		expect(() => parseManifest("---\n[new]\nretries: 3\n重构导入模块\n正文\n")).toThrow(
			'Task 1: the field "retries:" is not supported; only "name:" is',
		);
	});

	it("captures a name: field after a bare marker as the session name (title and prompt unaffected)", () => {
		const tasks = parseManifest("---\n[new]\nname: 数据导入重构\n重构导入模块\n正文\n");
		expect(tasks[0]!.name).toBe("数据导入重构");
		expect(tasks[0]!.title).toBe("重构导入模块");
		expect(tasks[0]!.prompt).toBe("正文");
	});

	it("throws when the name: value is empty", () => {
		expect(() => parseManifest("---\n[new]\nname:   \n标题\n正文\n")).toThrow(ManifestParseError);
		expect(() => parseManifest("---\n[new]\nname:\n标题\n正文\n")).toThrow(/name field cannot be empty/);
	});

	it('throws when a "continue" task carries name: (message includes the task index)', () => {
		const run = () => parseManifest("---\n任务一\n正文一\n---\n[continue]\nname: x\n标题\n正文二\n");
		expect(run).toThrow(ManifestParseError);
		expect(run).toThrow(/Task 2: the name field applies to \[new\] tasks only/);
	});

	it("repeated name: lines — the last one wins", () => {
		const tasks = parseManifest("---\n[new]\nname: 第一个\nname: 第二个\n标题\n正文\n");
		expect(tasks[0]!.name).toBe("第二个");
	});

	it("a name: line after the title belongs to the body (regression: never swallow body text)", () => {
		const tasks = parseManifest("---\n[new] 标题\nname: x\n正文\n");
		expect(tasks[0]!.name).toBeUndefined();
		expect(tasks[0]!.prompt).toBe("name: x\n正文");
	});

	it("key: value lines after the title are treated as body (never swallowed)", () => {
		const tasks = parseManifest("---\nRefactor: import module\nmodel: 应该留在正文\n");
		expect(tasks[0]!.title).toBe("Refactor: import module");
		expect(tasks[0]!.prompt).toBe("model: 应该留在正文");
	});

	it("an unmarked entry's first line is the title even when it looks like key: value", () => {
		const tasks = parseManifest("---\n修复: 登录页\n正文\n");
		expect(tasks[0]!.title).toBe("修复: 登录页");
		expect(tasks[0]!.prompt).toBe("正文");
	});

	it("throws for a bare marker with no content at all (empty prompt)", () => {
		expect(() => parseManifest("---\n[new]\n---\n任务\n正文\n")).toThrow(/has an empty prompt/);
	});

	it("separators allow surrounding whitespace", () => {
		const tasks = parseManifest("---  \n任务\n正文\n  ---\n任务二\n正文二\n");
		expect(tasks).toHaveLength(2);
	});

	it("indexes increment consecutively", () => {
		const tasks = parseManifest("---\nA\na\n---\nB\nb\n---\nC\nc\n---\nD\nd\n");
		expect(tasks.map((t) => t.index)).toEqual([1, 2, 3, 4]);
	});

	it("ignores leading blank lines between --- and mode markers (e.g. Prettier-formatted Markdown)", () => {
		const tasks = parseManifest(
			"---\n\n[new] 重构数据导入模块\n正文一\n\n---\n\n  \n[continue] 补充导入模块边界测试\n正文二\n\n---\n\n[new]\nname: 数据导出专项\n优化导出模块性能\n正文三\n",
		);
		expect(tasks).toEqual([
			{ index: 1, mode: "new", title: "重构数据导入模块", name: undefined, prompt: "正文一" },
			{ index: 2, mode: "continue", title: "补充导入模块边界测试", name: undefined, prompt: "正文二" },
			{ index: 3, mode: "new", title: "优化导出模块性能", name: "数据导出专项", prompt: "正文三" },
		]);
	});
});
