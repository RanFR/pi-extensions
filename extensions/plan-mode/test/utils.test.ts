import { describe, expect, it } from "vitest";
import { allStepsComplete, cleanStepText, extractDoneSteps, extractTodoItems, markCompletedSteps, type TodoItem } from "../src/utils.ts";

describe("cleanStepText", () => {
	it("removes markdown bold/italic", () => {
		expect(cleanStepText("**bold text**")).toBe("Bold text");
		expect(cleanStepText("*italic text*")).toBe("Italic text");
	});

	it("removes markdown code while preserving action verbs", () => {
		expect(cleanStepText("run `npm install`")).toBe("Run npm install");
		expect(cleanStepText("check the `config.json` file")).toBe("Check the config.json file");
	});

	it("preserves leading action verbs", () => {
		expect(cleanStepText("Create the new file")).toBe("Create the new file");
		expect(cleanStepText("Delete old cache")).toBe("Delete old cache");
		expect(cleanStepText("Run the tests")).toBe("Run the tests");
	});

	it("capitalizes first letter", () => {
		expect(cleanStepText("update config")).toBe("Update config");
	});

	it("keeps full text (truncation moved to the widget display)", () => {
		const longText = "This is a very long step description that exceeds the maximum allowed length for display";
		const result = cleanStepText(longText);
		expect(result).toBe(longText);
	});

	it("normalizes whitespace", () => {
		expect(cleanStepText("multiple   spaces   here")).toBe("Multiple spaces here");
	});
});

describe("extractTodoItems", () => {
	it("extracts numbered items after Plan: header", () => {
		const message = `Here's what we'll do:

Plan:
1. First step here
2. Second step here
3. Third step here`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(3);
		expect(items[0]!.step).toBe(1);
		expect(items[0]!.text).toBe("First step here");
		expect(items[0]!.completed).toBe(false);
	});

	it("handles bold Plan header", () => {
		const message = `**Plan:**
1. Do something`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(1);
	});

	it("handles parenthesis-style numbering", () => {
		const message = `Plan:
1) First item
2) Second item`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(2);
	});

	it("returns empty array without Plan header", () => {
		const message = `Here are some steps:
1. First step
2. Second step`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(0);
	});

	it("keeps short steps and preserves model step numbers", () => {
		const message = `Plan:
1. Build
2. Test
3. Deploy`;

		const items = extractTodoItems(message);
		expect(items).toEqual([
			{ step: 1, text: "Build", completed: false },
			{ step: 2, text: "Test", completed: false },
			{ step: 3, text: "Deploy", completed: false },
		]);
	});

	it("stops at the next section heading so Risks/Notes are not swallowed", () => {
		const message = `Plan:
1. Refactor parser
2. Update tests

Risks:
1. Breaking old configs
2. Slower startup

## Rollback
1. Revert commit`;

		const items = extractTodoItems(message);
		expect(items).toEqual([
			{ step: 1, text: "Refactor parser", completed: false },
			{ step: 2, text: "Update tests", completed: false },
		]);
	});

	it("preserves original numbering when a step is skipped", () => {
		const message = `Plan:
1. First step
2. /ignored-command
3. Third step`;

		const items = extractTodoItems(message);
		expect(items.map((i) => ({ step: i.step, text: i.text }))).toEqual([
			{ step: 1, text: "First step" },
			{ step: 3, text: "Third step" },
		]);
	});

	it("keeps steps that start with backticks (code-file steps)", () => {
		const message = `Plan:
1. \`npm install\`
2. Run the build process`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(2);
		expect(items[0]!.text).toBe("Npm install");
	});

	it("extracts only the last Plan: section (thinking draft + text plan)", () => {
		const message = `Some reasoning...\nPlan:\n1. Draft one\n2. Draft two\nNow the answer.\nPlan:\n1. Print 1\n2. Print 2\n3. Print 3`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(3);
		expect(items.map((i) => i.text)).toEqual(["Print 1", "Print 2", "Print 3"]);
	});

	it("extracts markdown step titles fully", () => {
		const message = `Plan:\n1. **Explore** the repo structure\n2. \`index.ts\` — fix getTextContent`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(2);
		expect(items[0]!.text).toBe("Explore the repo structure");
		expect(items[1]!.text).toBe("Index.ts — fix getTextContent");
	});
});

describe("extractDoneSteps", () => {
	it("extracts single DONE marker", () => {
		const message = "I've completed the first step [DONE:1]";
		expect(extractDoneSteps(message)).toEqual([1]);
	});

	it("extracts multiple DONE markers", () => {
		const message = "Did steps [DONE:1] and [DONE:2] and [DONE:3]";
		expect(extractDoneSteps(message)).toEqual([1, 2, 3]);
	});

	it("handles case insensitivity", () => {
		const message = "[done:1] [DONE:2] [Done:3]";
		expect(extractDoneSteps(message)).toEqual([1, 2, 3]);
	});

	it("extracts DONE marker variants", () => {
		const message = "[DONE:1] [DONE: 2] [DONE3] [Done:4] Done: 5";
		expect(extractDoneSteps(message)).toEqual([1, 2, 3, 4, 5]);
	});

	it("extracts prose completion phrasings", () => {
		const message = "Step 6 done, Step 7 is complete, Step 8 finished";
		expect(extractDoneSteps(message)).toEqual([6, 7, 8]);
	});

	it("does not match negated or unfinished phrasings", () => {
		const message = "Step 9 is not done, Step 10 incomplete";
		expect(extractDoneSteps(message)).toEqual([]);
	});

	it("collapses duplicate markers", () => {
		expect(extractDoneSteps("[DONE:1] [DONE: 1]")).toEqual([1]);
	});

	it("ignores malformed markers", () => {
		const message = "[DONE:abc] [DONE:] [DONE:1]";
		expect(extractDoneSteps(message)).toEqual([1]);
	});
});

describe("markCompletedSteps", () => {
	it("marks matching items as completed", () => {
		const items: TodoItem[] = [
			{ step: 1, text: "First", completed: false },
			{ step: 2, text: "Second", completed: false },
			{ step: 3, text: "Third", completed: false },
		];

		const count = markCompletedSteps("[DONE:1] [DONE:3]", items);

		expect(count).toBe(2);
		expect(items[0]!.completed).toBe(true);
		expect(items[1]!.completed).toBe(false);
		expect(items[2]!.completed).toBe(true);
	});

	it("returns count of completed items", () => {
		const items: TodoItem[] = [{ step: 1, text: "First", completed: false }];

		expect(markCompletedSteps("[DONE:1]", items)).toBe(1);
		expect(markCompletedSteps("no markers", items)).toBe(0);
	});

	it("ignores markers for non-existent steps", () => {
		const items: TodoItem[] = [{ step: 1, text: "First", completed: false }];

		const count = markCompletedSteps("[DONE:99]", items);

		expect(count).toBe(0); // Counts only newly marked items
		expect(items[0]!.completed).toBe(false);
	});

	it("marks all remaining steps for whole-plan completion phrasings", () => {
		expect(allStepsComplete("All steps complete, wrapping up")).toBe(true);
		expect(allStepsComplete("All steps are done.")).toBe(true);
		expect(allStepsComplete("Every step is finished")).toBe(true);
		expect(allStepsComplete("The plan is done")).toBe(true);
		expect(allStepsComplete("Step 1 complete, moving on")).toBe(false);
	});

	it("ignores negated, conditional, or interrogative completion phrasings", () => {
		expect(allStepsComplete("Not all steps complete: two remain")).toBe(false);
		expect(allStepsComplete("The plan is not complete yet.")).toBe(false);
		expect(allStepsComplete("If the plan is complete, we can ship.")).toBe(false);
		expect(allStepsComplete("Once all steps are done, run the tests.")).toBe(false);
		expect(allStepsComplete("Are all steps complete?")).toBe(false);
		expect(allStepsComplete("When every step is finished, notify me.")).toBe(false);
	});

	it("doesn't double-complete already completed items", () => {
		const items: TodoItem[] = [{ step: 1, text: "First", completed: true }];

		markCompletedSteps("[DONE:1]", items);
		expect(items[0]!.completed).toBe(true);
	});
});
