// @ts-check
/**
 * What the extensions were called and where they lived before every extension was a folder
 * under its current name. Both scripts that touch an agent directory — link.mjs on a developer
 * machine, pack.mjs through INSTALL.md on the offline one — meet the leftovers, so the names
 * are written once here.
 *
 * Kept until every machine that installs the bundle has had a bundle with the current layout
 * once; then this file, its uses and the tests of them go together.
 */

/** Extensions that used to be single files directly under extensions/ (the pi-config layout). */
export const LEGACY_SINGLE_FILES = ["ask-user-question.ts", "shell-timeout.ts", "todo.ts"];

/** Extension folders that were renamed, under the names they had before. */
export const FORMER_FOLDER_NAMES = ["pi-batch-runner", "pi-schedule-prompt"];
