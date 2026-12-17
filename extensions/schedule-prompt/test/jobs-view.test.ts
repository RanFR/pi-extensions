/**
 * JobsView: the overlay's keyboard wiring. Every constructor argument has its
 * own job (storage, scheduler, add flow, error reporter, theme, repaint, close),
 * and three of them are zero-argument functions that the type system could not
 * tell apart — so each is observed doing its own work here.
 */

import { describe, expect, it, vi } from "vitest";
import { getKeybindings, type KeybindingsManager } from "@earendil-works/pi-tui";
import type { CronScheduler } from "../src/scheduler.ts";
import type { CronStorage } from "../src/storage.ts";
import type { CronJob } from "../src/types.ts";
import { type JobsViewOptions, JobsView } from "../src/ui/jobs-view.ts";

// The view only needs the scheduler's statics; keep the real subagent runner out of the test.
vi.mock("../src/subagent.ts", () => ({ runSubagentOnce: vi.fn() }));

const UP = "\x1b[A";
const DOWN = "\x1b[B";

function job(overrides: Partial<CronJob> & { id: string; name: string }): CronJob {
	return { type: "cron", schedule: "0 9 * * *", prompt: `do ${overrides.name}`, enabled: true, createdAt: "", runCount: 0, ...overrides };
}

// Factories, not shared objects: the view mutates the store it is given (toggle,
// rebind), and a job object shared between tests would carry those changes over.
const mine = () => job({ id: "mine", name: "Mine", session: "me" });
const shared = () => job({ id: "shared", name: "Shared" });
const foreign = () => job({ id: "foreign", name: "Foreign", session: "someone-else" });

function mount(jobs: CronJob[], runAdd: () => Promise<void> = async () => {}, keybindings = getKeybindings()) {
	// A mutable store, like the real CronStorage: a removal is visible to the next render.
	const store = [...jobs];
	const storage = {
		getAllJobs: vi.fn(() => [...store]),
		updateJob: vi.fn((id: string, partial: Partial<CronJob>) => {
			Object.assign(store.find((candidate) => candidate.id === id) ?? {}, partial);
		}),
		removeJob: vi.fn((id: string) => {
			store.splice(
				store.findIndex((candidate) => candidate.id === id),
				1,
			);
		}),
	};
	const scheduler = {
		updateJob: vi.fn(),
		removeJob: vi.fn(),
		cleanupDisabledJobs: vi.fn(() => []),
		computeNextRun: vi.fn(() => null),
	};
	const notify = vi.fn();
	// Marked-up text tells the theme apart from plain strings in the rendered lines.
	const theme = {
		fg: (role: string, text: string) => `<${role}>${text}</${role}>`,
		bold: (text: string) => `<b>${text}</b>`,
	};
	const requestRender = vi.fn();
	const done = vi.fn();
	const view = new JobsView({
		storage: storage as unknown as CronStorage,
		scheduler: scheduler as unknown as CronScheduler,
		sessionId: "me",
		runAdd,
		notify,
		theme: theme as unknown as JobsViewOptions["theme"],
		keybindings,
		requestRender,
		done,
	});
	/** The rendered lines that mention `name`. */
	const rowsOf = (name: string) => view.render(120).filter((line) => line.includes(name));
	const lines = () => view.render(120);
	const lineOf = (text: string) => {
		const index = lines().findIndex((line) => line.includes(text));
		expect(index, `no rendered line contains ${JSON.stringify(text)}`).toBeGreaterThanOrEqual(0);
		return index;
	};
	return { view, storage, scheduler, notify, requestRender, done, rowsOf, lines, lineOf };
}

describe("JobsView", () => {
	it("lists this session's jobs first, then other sessions' read-only and unstyled", () => {
		const { rowsOf, lineOf } = mount([foreign(), mine(), shared()]);
		const foreignHeader = lineOf("Other sessions (read-only):");
		expect(lineOf("Mine")).toBeLessThan(lineOf("Shared"));
		expect(lineOf("Shared")).toBeLessThan(foreignHeader);
		expect(lineOf("Foreign")).toBeGreaterThan(foreignHeader);
		// Own rows carry status coloring, foreign rows none.
		expect(rowsOf("Mine")[0]).toContain("<success>✓</success>");
		expect(rowsOf("Foreign")[0]).not.toContain("<");
		// Shared jobs are flagged; session-bound ones are not.
		expect(rowsOf("Shared")[0]).toContain("[shared]");
		expect(rowsOf("Mine")[0]).not.toContain("[shared]");
	});

	it("styles its header with the theme it was given", () => {
		const { lines } = mount([]);
		expect(lines().join("\n")).toContain("<accent><b>Jobs</b></accent>");
	});

	it("q and Escape close exactly once, without asking for a repaint", () => {
		const { view, done, requestRender } = mount([mine()]);
		view.handleInput("q");
		view.handleInput("\x1b");
		expect(done).toHaveBeenCalledTimes(2);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("arrow keys move the selection; the host repaints after input, so the view does not ask", () => {
		const { view, requestRender, rowsOf } = mount([mine(), shared()]);
		expect(rowsOf("Mine")[0]).toMatch(/^ ▶ /);
		view.handleInput(DOWN);
		expect(rowsOf("Shared")[0]).toMatch(/^ ▶ /);
		view.handleInput(UP);
		view.handleInput(UP); // already at the top: stays there
		expect(rowsOf("Mine")[0]).toMatch(/^ ▶ /);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("takes the arrow keys and the cancel key from the keybindings it is given", () => {
		// A host with rebound keys: up is `w`, cancel is Ctrl+J. The defaults must no longer decide.
		const bound: Partial<KeybindingsManager> = {
			matches: (data: string, keybinding: string) =>
				(keybinding === "tui.select.up" && data === "w") || (keybinding === "tui.select.cancel" && data === "\n"),
		};
		const { view, done, rowsOf } = mount([mine(), shared()], undefined, bound as KeybindingsManager);
		view.handleInput(DOWN);
		view.handleInput("w");
		expect(rowsOf("Mine")[0]).toMatch(/^ ▶ /);
		view.handleInput("\x1b");
		expect(done).not.toHaveBeenCalled();
		view.handleInput("\n");
		expect(done).toHaveBeenCalledOnce();
	});

	it("t toggles the selected own job in storage and reschedules it", () => {
		const { view, storage, scheduler } = mount([mine()]);
		view.handleInput("t");
		expect(storage.updateJob).toHaveBeenCalledWith("mine", { enabled: false });
		expect(scheduler.updateJob).toHaveBeenCalledWith("mine", { ...mine(), enabled: false });
	});

	it("s rebinds the selected job between this session and shared", () => {
		const { view, storage, scheduler } = mount([mine(), shared()]);
		view.handleInput("s");
		expect(storage.updateJob).toHaveBeenCalledWith("mine", { session: undefined });
		expect(scheduler.updateJob).toHaveBeenCalledWith("mine", { ...mine(), session: undefined });
		view.handleInput(DOWN);
		view.handleInput("s");
		expect(storage.updateJob).toHaveBeenLastCalledWith("shared", { session: "me" });
	});

	it("x asks for confirmation; y removes, n backs out", () => {
		const { view, lines, storage, scheduler } = mount([mine()]);
		view.handleInput("x");
		expect(lines()).toContain('<warning> Remove "Mine"? (y/n)</warning>');
		expect(storage.removeJob).not.toHaveBeenCalled();

		view.handleInput("n");
		expect(lines().join("\n")).not.toContain("(y/n)");
		expect(storage.removeJob).not.toHaveBeenCalled();

		view.handleInput("x");
		view.handleInput("y");
		expect(storage.removeJob).toHaveBeenCalledWith("mine");
		expect(scheduler.removeJob).toHaveBeenCalledWith("mine");
		// The removed job is gone from the list.
		expect(lines().join("\n")).not.toContain("Mine");
	});

	it("c offers to clean up disabled own jobs and does so on y", () => {
		const disabled = job({ id: "off", name: "Off", enabled: false, session: "me" });
		const { view, scheduler, lines } = mount([disabled, foreign()]);
		view.handleInput("c");
		expect(lines()).toContain("<warning> Remove 1 disabled job(s) in this session? (y/n)</warning>");
		view.handleInput("y");
		expect(scheduler.cleanupDisabledJobs).toHaveBeenCalledWith("me");
	});

	it("leaves another session's jobs alone", () => {
		const { view, storage, scheduler, rowsOf, lines } = mount([mine(), foreign()]);
		view.handleInput(DOWN);
		expect(rowsOf("Foreign")[0]).toMatch(/^ ▶ /);
		view.handleInput("t");
		view.handleInput("s");
		view.handleInput("x");
		expect(storage.updateJob).not.toHaveBeenCalled();
		expect(scheduler.updateJob).not.toHaveBeenCalled();
		expect(lines().join("\n")).not.toContain("(y/n)");
	});

	it("a runs the add flow and repaints once it is done", async () => {
		let finish: () => void = () => {};
		const runAdd = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
		const { view, requestRender } = mount([mine()], runAdd);
		view.handleInput("a");
		expect(runAdd).toHaveBeenCalledTimes(1);
		expect(requestRender).not.toHaveBeenCalled();
		finish();
		await vi.waitFor(() => expect(requestRender).toHaveBeenCalledTimes(1));
	});

	it("reports a failing add flow through notify and still repaints", async () => {
		// biome-ignore lint/suspicious/useAwait: the view awaits the add flow and catches its rejection; a sync throw would escape it.
		const { view, notify, requestRender } = mount([mine()], async () => {
			throw new Error("boom");
		});
		view.handleInput("a");
		await vi.waitFor(() => expect(notify).toHaveBeenCalledWith("add flow failed: boom"));
		await vi.waitFor(() => expect(requestRender).toHaveBeenCalledTimes(1));
	});
});
