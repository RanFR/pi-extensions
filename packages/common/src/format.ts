/**
 * Text as the extensions show it: a duration in the footer, an error in a table cell, a title
 * in a column of fixed width. One spelling of each, so that the same second does not read
 * `60s` in one extension and `59s` in the next.
 *
 * @module
 */

/** A duration the way the footer and the reports show it: whole seconds, and from the first unit that is not zero on down: `45s`, `12m34s`, `2h03m`, `1d02h`. A duration that is not a finite non-negative number reads as `0s`. */
export function formatDuration(ms: number): string {
	const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3_600);
	const minutes = Math.floor((seconds % 3_600) / 60);
	const rest = seconds % 60;
	if (days > 0) return `${days}d${String(hours).padStart(2, "0")}h`;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(rest).padStart(2, "0")}s`;
	return `${rest}s`;
}

/** `text` on one line: runs of whitespace folded into one space, the ends trimmed. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** The first line of `text` that says something, folded as {@link oneLine} folds it; "" when no line does. */
export function firstLine(text: string): string {
	for (const line of text.split("\n")) {
		const folded = oneLine(line);
		if (folded !== "") return folded;
	}
	return "";
}

/**
 * `text` cut to `max` characters, the ellipsis included: what fits, then `…`.
 * By characters, not columns: a caller that pads to a width pads after this.
 */
export function truncate(text: string, max: number, ellipsis = "…"): string {
	if (max < ellipsis.length) return ellipsis.slice(0, Math.max(0, max));
	return text.length > max ? `${text.slice(0, max - ellipsis.length)}${ellipsis}` : text;
}

/** An integer with the separator pi's English output uses: `2,081`. */
export function formatInt(count: number): string {
	return count.toLocaleString("en-US");
}

/** A token count as short as it reads: `999`, `86.3k`, `1.2M`. */
export function formatTokens(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 1_000_000) return `${rounded(count / 1_000)}k`;
	return `${rounded(count / 1_000_000)}M`;
}

/** One decimal, left out when it is zero. */
function rounded(value: number): string {
	const text = value.toFixed(1);
	return text.endsWith(".0") ? text.slice(0, -2) : text;
}
