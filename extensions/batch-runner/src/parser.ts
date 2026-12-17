/**
 * Manifest file parsing.
 *
 * Format spec:
 * - Entries are separated by a lone `---` line (surrounding whitespace allowed);
 *   everything before the first `---` is ignored (may hold batch notes);
 * - If an entry's first non-empty line matches ^[new] or ^[continue]
 *   (case-insensitive) it is a mode-marker line; leading blank lines after
 *   `---` are ignored; without a marker the default mode is "new";
 *   Chinese markers ([新会话] / [继续]) are NOT recognized — such text is kept
 *   verbatim as (part of) the title;
 * - Non-empty text after the marker = task title; without a marker, the first
 *   non-empty line = title; remaining non-empty lines = prompt body; when an
 *   entry is a single line, the title doubles as the prompt;
 * - After a bare marker line (marker with no title) and before the title line,
 *   `key: value` field lines are allowed: `name` has semantics (explicit session
 *   naming, only for bare-marker "new" entries; a `name` on a "continue" task or an
 *   empty value is an error; the last `name` wins). The fields of a possible later
 *   version (`model`, `timeout`, `retries`, `max-turns`, `on-exhaust`) are refused:
 *   a setting that reads as one and applies to nothing must be noticed. `key: value`
 *   lines appearing after the title is decided are treated as prompt body, so regular
 *   text is never swallowed;
 * - Blank lines in the prompt body are preserved; the body is trimmed at both
 *   ends; CRLF/LF both work; zero parsed tasks is an error.
 */

import { type BatchTask, ManifestParseError, type TaskMode } from "./types.ts";

export { ManifestParseError };

/** Fields a later version may give a meaning, refused until it does: between a bare marker line and the title line only. */
const RESERVED_FIELD_KEYS = new Set(["model", "timeout", "retries", "max-turns", "on-exhaust"]);

const MARKER_RE = /^\s*\[(new|continue)\]\s*(.*)$/i;
const FIELD_LINE_RE = /^([a-z][a-z0-9_-]*):\s*(.*)$/;
const SEPARATOR_RE = /^\s*---\s*$/;

/** Normalizes a raw marker into the task mode (English-only markers, case-insensitive). */
function normalizeMode(marker: string): TaskMode {
	return marker.toLowerCase() === "new" ? "new" : "continue";
}

/**
 * Parses manifest text into a task list.
 *
 * @returns Parsed tasks in manifest order.
 * @throws {@link ManifestParseError} when no task is found or an entry is invalid.
 */
export function parseManifest(content: string): BatchTask[] {
	const normalized = content.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");

	// Everything before the first `---` is ignored.
	let i = 0;
	while (i < lines.length && !SEPARATOR_RE.test(lines[i] ?? "")) i++;
	// Skip the `---` line itself.
	i++;

	const tasks: BatchTask[] = [];

	while (i < lines.length) {
		// Collect one entry (up to the next `---` or end of file).
		const entryLines: string[] = [];
		while (i < lines.length && !SEPARATOR_RE.test(lines[i] ?? "")) {
			entryLines.push(lines[i] ?? "");
			i++;
		}
		i++; // Skip the separator.

		if (entryLines.join("").trim() === "") continue; // Skip empty entries.

		const task = parseEntry(entryLines, tasks.length + 1);
		if (task) tasks.push(task);
	}

	if (tasks.length === 0) {
		throw new ManifestParseError("No tasks found in the manifest: separate the entries with --- lines");
	}
	return tasks;
}

/** Reads an entry's lines one at a time, from where the last read stopped. */
class LineReader {
	private next = 0;
	private readonly lines: readonly string[];

	constructor(lines: readonly string[]) {
		this.lines = lines;
	}

	get done(): boolean {
		return this.next >= this.lines.length;
	}

	/** The line to read next; "" past the end. */
	peek(): string {
		return this.lines[this.next] ?? "";
	}

	/** Reads the next line; "" past the end. */
	take(): string {
		return this.lines[this.next++] ?? "";
	}

	/** Skips the blank lines at the front. */
	skipBlank(): void {
		while (!this.done && this.peek().trim() === "") this.take();
	}

	/** The lines from here to the end, the blank ones at both ends left off. */
	rest(): string {
		return this.lines.slice(this.next).join("\n").replace(/^\n+/, "").replace(/\n+$/, "").trim();
	}
}

/**
 * After a bare marker line: `name: value` field lines, then the title line.
 * The fields a later version may give a meaning are refused here: a line that
 * reads as a setting must not be one that applies to nothing.
 */
function readTitleAfterFields(reader: LineReader, oneBasedIndex: number, mode: TaskMode): { name?: string; title: string } {
	let name: string | undefined;
	while (!reader.done) {
		const line = reader.peek().trim();
		if (line === "") {
			reader.take();
			continue;
		}
		const field = FIELD_LINE_RE.exec(line);
		if (field && RESERVED_FIELD_KEYS.has(field[1] ?? "")) {
			throw new ManifestParseError(`Task ${oneBasedIndex}: the field "${field[1]}:" is not supported; only "name:" is`, oneBasedIndex);
		}
		if (field && field[1] === "name") {
			const value = (field[2] ?? "").trim();
			if (value === "") throw new ManifestParseError(`Task ${oneBasedIndex}: the name field cannot be empty`, oneBasedIndex);
			name = value; // Repeated `name:`: the last one wins.
			reader.take();
			continue;
		}
		break; // First non-field line = title.
	}
	if (name !== undefined && mode === "continue") {
		throw new ManifestParseError(`Task ${oneBasedIndex}: the name field applies to [new] tasks only`, oneBasedIndex);
	}
	return { name, title: reader.done ? "" : reader.take().trim() };
}

/** Parses a single entry; returns undefined for an entry with nothing in it. */
function parseEntry(entryLines: string[], oneBasedIndex: number): BatchTask | undefined {
	const reader = new LineReader(entryLines);
	// Skip leading blank lines (e.g. when a Markdown formatter inserts a blank line after `---`).
	reader.skipBlank();

	// (1) Optional mode-marker line; without one the mode is "new".
	const marker = MARKER_RE.exec(reader.peek());
	const mode = marker ? normalizeMode(marker[1] ?? "") : "new";
	if (marker) reader.take();
	let explicitTitle = (marker?.[2] ?? "").trim();
	let sessionName: string | undefined;

	if (marker && explicitTitle === "") {
		// (2) Bare marker line: field lines may follow, and the title after them.
		const afterFields = readTitleAfterFields(reader, oneBasedIndex, mode);
		sessionName = afterFields.name;
		explicitTitle = afterFields.title;
	} else if (!marker && !reader.done) {
		// (3) No marker: first non-empty line = title.
		explicitTitle = reader.take().trim();
	}

	// (4) Remaining lines = prompt body.
	const body = reader.rest();

	if (explicitTitle === "" && body === "") {
		// A marker with no content at all is an explicit writing mistake:
		// raise instead of silently skipping.
		if (marker) throw new ManifestParseError(`Task ${oneBasedIndex} has an empty prompt`, oneBasedIndex);
		return undefined;
	}

	// Title fallback: single-line entries use the first body line as both title and prompt.
	const title = explicitTitle !== "" ? explicitTitle : firstLineOf(body);
	const prompt = explicitTitle !== "" && body === "" ? explicitTitle : body;

	if (prompt === "") {
		throw new ManifestParseError(`Task ${oneBasedIndex} (${title}) has an empty prompt`, oneBasedIndex);
	}

	return { index: oneBasedIndex, mode, title, name: sessionName, prompt };
}

/** Returns the first line of `text`, trimmed. */
function firstLineOf(text: string): string {
	const idx = text.indexOf("\n");
	return (idx === -1 ? text : text.slice(0, idx)).trim();
}
