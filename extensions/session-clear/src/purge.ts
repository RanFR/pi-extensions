/**
 * What `/clear --purge` needs beside the command: the file a purged session starts from, and
 * the way the earlier session file is gotten rid of.
 *
 * pi writes a session file once the session holds a user or an assistant message, and never
 * before (SessionManager._persist()). A purged session holds none, so a name it is given in
 * memory would reach the disk with the first new prompt at the earliest, and be lost together
 * with the earlier file when pi quits before that. The purged session therefore starts from a
 * file of its own that holds the header and the name, and the session manager is pointed at it.
 *
 * @module
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { SessionHeader, SessionInfoEntry, SessionManager } from "@earendil-works/pi-coding-agent";

/** The argument that makes `/clear` delete the conversation instead of keeping it on a branch. */
export const PURGE_FLAG = "--purge";

/** How long the `trash` command may take before the file is deleted without it. */
const TRASH_TIMEOUT_MS = 10_000;

/** The file a purged session starts from: the header, then the name when there is one. */
export function purgedSessionLines(header: SessionHeader, name?: string): string {
	const lines = [JSON.stringify(header)];
	// Cleaned up as SessionManager.appendSessionInfo() does.
	const cleaned = name?.replace(/[\r\n]+/g, " ").trim();
	if (cleaned) {
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: randomUUID().slice(0, 8),
			parentId: null,
			timestamp: new Date().toISOString(),
			name: cleaned,
		};
		lines.push(JSON.stringify(entry));
	}
	return `${lines.join("\n")}\n`;
}

/** Writes `content` to `file` as a new file. A file it created but could not finish is removed again. */
function writeNewFile(file: string, content: string): void {
	mkdirSync(dirname(file), { recursive: true });
	try {
		writeFileSync(file, content, { flag: "wx" });
	} catch (error) {
		// Where the file was there already, "wx" created nothing, and what exists is not ours to remove.
		if ((error as { code?: unknown }).code !== "EEXIST") rmSync(file, { force: true });
		throw error;
	}
}

/**
 * Gives a new session its name so that the name is on disk from the start. Returns where the
 * name ended up: in the session's file, or in memory for a session without one.
 */
export function keepName(
	sm: Pick<SessionManager, "getSessionFile" | "getHeader" | "setSessionFile" | "appendSessionInfo">,
	name: string,
): "file" | "memory" {
	const file = sm.getSessionFile();
	const header = sm.getHeader();
	// A session without a file (--no-session) keeps the name in memory, as it keeps everything else.
	if (!file || !header) {
		sm.appendSessionInfo(name);
		return "memory";
	}
	writeNewFile(file, purgedSessionLines(header, name));
	// The manager wrote nothing to this file and does not know it is there. Told so, it appends to it from now on.
	sm.setSessionFile(file);
	return "file";
}

/** Runs the `trash` command on a file. Answers with its exit code, or with undefined where there is no such command. */
export type TrashRunner = (file: string) => Promise<number | undefined>;

export interface DiscardResult {
	/** Where the file went: "trash", taken by the `trash` command; "deleted", unlinked; "kept", neither worked. */
	outcome: "trash" | "deleted" | "kept";
	/** Why the file was kept. */
	error?: string;
}

const execFileAsync = promisify(execFile);

const trash: TrashRunner = async (file) => {
	try {
		await execFileAsync("trash", file.startsWith("-") ? ["--", file] : [file], { timeout: TRASH_TIMEOUT_MS });
		return 0;
	} catch (error) {
		// A number is the exit code of a trash that ran; anything else, ENOENT mostly, means there is none to run.
		const code = (error as { code?: unknown }).code;
		return typeof code === "number" ? code : undefined;
	}
};

/**
 * Gets rid of a session file the way the session picker does: by the `trash` command where that
 * takes the file, by a plain delete otherwise.
 */
export async function discardSessionFile(file: string, runTrash: TrashRunner = trash): Promise<DiscardResult> {
	const code = await runTrash(file);
	// Reported success, or gone whatever it reported: the trash has it.
	if (code === 0 || !existsSync(file)) return { outcome: "trash" };
	try {
		await unlink(file);
		return { outcome: "deleted" };
	} catch (error) {
		return { outcome: "kept", error: error instanceof Error ? error.message : String(error) };
	}
}
