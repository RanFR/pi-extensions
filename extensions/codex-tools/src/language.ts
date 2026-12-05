/**
 * The language `/init`, `/review` and `/recap` ask the model to write in.
 *
 * The three prompts are English on purpose: they keep the wording they were adapted from
 * (OpenAI Codex), which models follow reliably. An English prompt is also answered in
 * English, so each one names this language explicitly. Change it here and the three
 * commands follow; `/diff` calls no model.
 *
 * @module
 */

/** The language as the prompts name it: in English, so every model parses it, and in itself. */
export const RESPONSE_LANGUAGE = "Simplified Chinese (简体中文)";
