/**
 * What to say of something that was thrown.
 *
 * @module
 */

/** The message of an error, and the value itself when it is not one: for a line of notification or a table cell. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
