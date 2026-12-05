/**
 * Summary rendering: status-bar text, summary widget, and report.md.
 *
 * String literals below (status labels, report sections) are user-facing
 * output: in English, like the notifications and dialogs.
 */

import { baseName, type BatchState, type TaskRecord } from "./types.ts";

/** Formats milliseconds as 4m12s / 12s / 1h02m. */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "-";
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

export interface BatchCounts {
	ok: number;
	failed: number;
	skipped: number;
	pending: number;
	running: number;
	total: number;
}

/** Counts tasks by status for the whole batch. */
export function countTasks(state: BatchState): BatchCounts {
	const counts: BatchCounts = { ok: 0, failed: 0, skipped: 0, pending: 0, running: 0, total: state.tasks.length };
	for (const t of state.tasks) {
		if (t.status === "ok") counts.ok++;
		else if (t.status === "failed") counts.failed++;
		else if (t.status === "skipped") counts.skipped++;
		else if (t.status === "running") counts.running++;
		else counts.pending++;
	}
	return counts;
}

const STATUS_ICON: Record<TaskRecord["status"], string> = {
	pending: "·",
	running: "▶",
	ok: "✓",
	failed: "✗",
	skipped: "»",
};

const STATUS_LABEL: Record<TaskRecord["status"], string> = {
	pending: "Pending",
	running: "Running",
	ok: "OK",
	failed: "Failed",
	skipped: "Skipped",
};

/** The manifest's own words for the two modes, so a report reads like its manifest. */
const MODE_LABEL: Record<TaskRecord["mode"], string> = {
	new: "new",
	continue: "continue",
};

function truncate(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** A markdown table cell: a pipe in the text would otherwise end the cell. */
function cell(text: string, max: number): string {
	return truncate(text.replace(/\|/g, "\\|"), max);
}

/** Status-bar text: `[batch] Task 3/10 · title · attempt 2 · 4m12s` while a task runs, `[batch] title · 8/10 done` between tasks. */
export function statusText(state: BatchState, now: number): string {
	const current = state.tasks.find((t) => t.status === "running");
	if (!current) {
		const counts = countTasks(state);
		return `[batch] ${state.batchTitle} · ${counts.ok + counts.failed + counts.skipped}/${counts.total} done`;
	}
	const elapsed = current.startedAt ? formatDuration(now - current.startedAt) : "-";
	return `[batch] Task ${current.index}/${state.tasks.length} · ${truncate(current.title, 24)} · attempt ${current.attempts} · ${elapsed}`;
}

/** One-line summary: `Batch "list": 2 ok / 1 failed`, for the completion notification and `/batch status`. */
export function summaryLine(state: BatchState): string {
	const c = countTasks(state);
	const parts = [`${c.ok} ok`];
	if (c.failed > 0) parts.push(`${c.failed} failed`);
	if (c.skipped > 0) parts.push(`${c.skipped} skipped`);
	if (c.pending > 0) parts.push(`${c.pending} pending`);
	return `Batch "${state.batchTitle}": ${parts.join(" / ")}`;
}

/** Persistent widget lines shown above the editor. */
export function widgetLines(state: BatchState, now: number): string[] {
	const lines: string[] = [];
	lines.push(`── ${summaryLine(state)}`);
	const max = 30;
	for (const t of state.tasks) {
		let extra = "";
		if (t.status === "running") {
			extra = ` · attempt ${t.attempts} · ${t.startedAt ? formatDuration(now - t.startedAt) : "-"}`;
		} else if (t.status === "ok" || t.status === "failed") {
			const dur = t.startedAt && t.endedAt ? formatDuration(t.endedAt - t.startedAt) : "-";
			extra = ` · ${t.attempts} attempt${t.attempts === 1 ? "" : "s"} · ${dur}`;
		}
		if (t.error) extra += ` · ${truncate(t.error, 40)}`;
		const sessionName = t.sessionFile ? truncate(baseName(t.sessionFile), 18) : "";
		const sessionPart = t.mode === "continue" ? "" : sessionName ? ` [${sessionName}]` : "";
		lines.push(
			`${STATUS_ICON[t.status]} ${String(t.index).padStart(2, " ")} [${MODE_LABEL[t.mode]}] ${truncate(t.title, max)}${sessionPart}${extra}`,
		);
	}
	return lines;
}

/** Renders the full summary report as markdown. */
export function renderReportMarkdown(state: BatchState, endedAt: number): string {
	const c = countTasks(state);
	const out: string[] = [];
	out.push(`# Batch report · ${state.batchTitle}`);
	out.push("");
	out.push(`- Manifest: \`${state.listFile}\``);
	out.push(`- Started: ${new Date(state.startedAt).toLocaleString()}`);
	out.push(`- Finished: ${new Date(endedAt).toLocaleString()}`);
	out.push(`- Duration: ${formatDuration(endedAt - state.startedAt)}`);
	out.push(`- Retries: ${state.retries} · When they run out: ${state.onExhaust}`);
	out.push(`- Results: ${c.ok} ok / ${c.failed} failed / ${c.skipped} skipped${c.pending > 0 ? ` / ${c.pending} pending` : ""} (${c.total} tasks)`);
	out.push("");
	out.push("| # | Mode | Task | Status | Attempts | Duration | Session file | Error |");
	out.push("|---|------|------|------|------|------|----------|------|");
	for (const t of state.tasks) {
		const dur = t.startedAt && t.endedAt ? formatDuration(t.endedAt - t.startedAt) : "-";
		const session = t.sessionFile ? `\`${baseName(t.sessionFile)}\`` : "";
		const err = t.error ? cell(t.error, 80) : "";
		out.push(
			`| ${t.index} | ${MODE_LABEL[t.mode]} | ${cell(t.title, 40)} | ${STATUS_LABEL[t.status]} | ${t.attempts} | ${dur} | ${session} | ${err} |`,
		);
	}
	out.push("");
	out.push("> Generated by the batch-runner extension");
	return out.join("\n");
}
