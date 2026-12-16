/**
 * Suggests the files of a directory: the manifest of `/batch`, the prompt file of `/loop`.
 *
 * @module
 */

import { readdirSync } from "node:fs";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { Completer } from "./types.ts";

export interface FileOptions {
	/** The endings a file must have, dot included: ".md". Every file when left out. */
	extensions?: readonly string[];
}

/**
 * Suggests the files, not the folders, of the directory. The directory is asked for with
 * every suggestion: pi's completion has no session context, so the caller names the one it
 * can see, usually the working directory of the process.
 *
 * A name with spaces comes in quotes, both of them: the suggestion replaces the word being
 * typed, its opening quote included, and pi inserts a value as it is.
 */
export function files(directory: () => string, options: FileOptions = {}): Completer {
	return ({ prefix }) => {
		let names: string[];
		try {
			names = readdirSync(directory(), { withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => entry.name);
		} catch {
			// A directory that cannot be read has nothing to suggest.
			return [];
		}
		const endings = (options.extensions ?? []).map((extension) => extension.toLowerCase());
		return (
			names
				.filter((name) => name.startsWith(prefix) && (endings.length === 0 || endings.some((ending) => name.toLowerCase().endsWith(ending))))
				// A fixed locale and no case sensitivity: the same order on every machine.
				.sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }))
				.map((name) => {
					const value = /\s/.test(name) ? `"${name}"` : name;
					return { value, label: name } satisfies AutocompleteItem;
				})
		);
	};
}
