# schedule-prompt

A prompt scheduler for [Pi](https://pi.dev): the agent schedules prompts of its own to run at a given time or on an interval — for reminders, deferred tasks and recurring automation.

```
You:  Remind me to check the deployment logs in 10 minutes

      schedule_prompt   Adding cron job: check deployment logs
      ✓ add check deployment logs
```

- **Natural-language scheduling**: "in 5 minutes", "every hour", "tomorrow at 9am"
- **Formats**: cron expressions, intervals, ISO timestamps, relative time (`+5m`)
- **Job types**: recurring (cron / interval) and one-shot (`once`)
- **Optional per-task model**: a job with `model` runs in a separate in-process agent session instead of the current chat
- **Widget & command**: live status widget below the editor; `/schedule-prompt` to manage jobs and settings

## Install

Shipped as part of the [pi-extensions](https://github.com/RanFR/pi-extensions) offline bundle. On a machine with network access, `npm run pack` builds `dist/pi-extensions-<version>.tar.gz` (and `.zip`); extract it into the extensions directory and restart pi — no npm, network or settings change needed, and the runtime dependencies (`croner`, `nanoid`) travel inside the folder:

```bash
# Linux / macOS / Windows 11 (Windows ships tar; the .zip works too)
mkdir -p ~/.pi/agent/extensions
tar -xzf pi-extensions-<version>.tar.gz -C ~/.pi/agent/extensions
```

On the development machine, symlink instead so `/reload` picks up edits:

```bash
cd pi-extensions && npm install && npm run link
```

## Usage

Just ask the agent:

```
"remind me to review the PR in 30 minutes"          → schedule="+30m", type=once
"check build status every 5 minutes"                → schedule="5m", type=interval
"run daily summary at midnight"                     → schedule="0 0 0 * * *", type=cron
"every morning at 9, summarise yesterday's logs using haiku"
                                                   → schedule="0 0 9 * * *", model="haiku"
```

Or use `/schedule-prompt`: **Jobs** (add, toggle, rescope, remove, clean up) and **Settings** (widget visibility, default scope). The command takes no arguments; `/schedule-prompt help` shows what it does. Its arguments, help and completion follow the repository's command contract (see the root README).

### Tool parameters (`schedule_prompt`)

| Param                  | Required                              | Description                                                                                                                     |
| ---------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `action`               | yes                                   | `add` \| `remove` \| `list` \| `enable` \| `disable` \| `update` \| `cleanup`                                                   |
| `schedule`             | on `add`                              | Cron expression, ISO timestamp, relative time (`+10s`, `+5m`) or interval (`5m`)                                                |
| `prompt`               | on `add`                              | Prompt to execute when the job fires                                                                                            |
| `jobId`                | on remove / enable / disable / update | Target job                                                                                                                      |
| `type`                 | no                                    | `cron` (default) \| `once` \| `interval`                                                                                        |
| `name`, `description`  | no                                    | Job name (auto-generated if omitted) and free-form note                                                                         |
| `model`                | no                                    | Run the prompt in a separate agent session with this model (`haiku`, `sonnet`, `provider/model-id`) instead of the current chat |
| `notify`               | no                                    | Subagent jobs only: wake the parent agent when the run finishes (default `false`)                                               |
| `extensions`, `skills` | no                                    | Subagent jobs only: `true` or a list of names to load into the subagent (default none)                                          |

`update` changes only the fields it is given; the job's `type` stays as it is.

### Schedule formats

| Format                        | Example                                                           | Type       |
| ----------------------------- | ----------------------------------------------------------------- | ---------- |
| Relative time                 | `+30s`, `+5m`, `+1h`, `+2d`                                       | `once`     |
| ISO timestamp                 | `2026-02-13T15:30:00Z` (at least 5 s in the future; any distance) | `once`     |
| Interval                      | `5m`, `1h`, `1d` (at most 24 days)                                | `interval` |
| Cron (6 fields, with seconds) | `0 */5 * * * *`, `0 0 9 * * 1-5`                                  | `cron`     |

5-field cron expressions are accepted and normalised automatically.

## Notes

- Jobs are **session-bound by default**: they fire only in the pi session that created them. Set a job as shared (`s` in the Jobs overlay, or `Settings`) to let any pi in the directory fire it.
- A job fires **only while pi is running**. Nothing is queued while pi is closed; a one-shot whose time has passed is disabled at startup.
- A one-shot that has fired is disabled and **removed automatically** when the session ends or is reloaded. A job you disable yourself — to pause a recurring one, or to postpone a one-shot — stays until you remove it (`x` in the Jobs overlay, or the `remove` action), or until you run the cleanup (`c` in the Jobs overlay, or the `cleanup` action), which removes every disabled job of this session.
- Jobs are stored in `<cwd>/.pi/schedule-prompts.json`, settings in `<cwd>/.pi/schedule-prompts-settings.json` (global defaults can be set in `~/.pi/agent/schedule-prompts-settings.json`).
- A prompt fired by a job cannot create new jobs, and `schedule_prompt` is never available inside a subagent session.
- Subagent jobs run unattended with `bash`, `read`, `edit`, `write`, `grep`, `find` and `ls` under your credentials — review prompts before adding them.

## Development

Run from the root of the pi-extensions repository (the commands cover every extension):

```bash
npm install
npm run link         # symlink into ~/.pi/agent/extensions/, then /reload in pi
npm run format       # prettier (format:check only verifies)
npm run lint         # biome
npm run typecheck    # tsc (src + tests)
npm test             # vitest — offline, no credentials
npm run check        # format:check -> lint -> typecheck -> knip -> test
npm run pack         # offline bundle -> dist/
```

`test/integration.test.ts` loads the extension through pi's real extension loader against a local fake model, so a pi update that breaks an assumption fails `npm test` first. `npm run pack` repeats that load for the staged bundle.

## About this fork

Independent fork of [tintinweb/pi-schedule-prompt](https://github.com/tintinweb/pi-schedule-prompt) (branched at v0.4.1), maintained by [RanFR](https://github.com/RanFR) inside the [pi-extensions](https://github.com/RanFR/pi-extensions) monorepo, targeting pi 1.11.0. It does not track upstream. MIT license — see [LICENSE](LICENSE).
