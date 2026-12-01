# pi-schedule-prompt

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

```bash
pi install git:github.com/RanFR/pi-schedule-prompt     # append @<tag> to pin a release
```

To run from a checkout instead:

```bash
git clone https://github.com/RanFR/pi-schedule-prompt
cd pi-schedule-prompt && npm install
pi -e ./src/index.ts
```

For air-gapped machines, `npm run pack` builds a self-contained archive (`build/offline/*.zip`) to extract into `~/.pi/agent/extensions/`.

## Usage

Just ask the agent:

```
"remind me to review the PR in 30 minutes"          → schedule="+30m", type=once
"check build status every 5 minutes"                → schedule="5m", type=interval
"run daily summary at midnight"                     → schedule="0 0 0 * * *", type=cron
"every morning at 9, summarise yesterday's logs using haiku"
                                                   → schedule="0 0 9 * * *", model="haiku"
```

Or use `/schedule-prompt`: **Jobs** (add, toggle, rescope, remove, clean up) and **Settings** (widget visibility, default scope).

### Tool parameters (`schedule_prompt`)

| Param | Required | Description |
|-------|----------|-------------|
| `action` | yes | `add` \| `remove` \| `list` \| `enable` \| `disable` \| `update` \| `cleanup` |
| `schedule` | on `add` | Cron expression, ISO timestamp, relative time (`+10s`, `+5m`) or interval (`5m`) |
| `prompt` | on `add` | Prompt to execute when the job fires |
| `jobId` | on remove / enable / disable / update | Target job |
| `type` | no | `cron` (default) \| `once` \| `interval` |
| `name`, `description` | no | Job name (auto-generated if omitted) and free-form note |
| `model` | no | Run the prompt in a separate agent session with this model (`haiku`, `sonnet`, `provider/model-id`) instead of the current chat |
| `notify` | no | Subagent jobs only: wake the parent agent when the run finishes (default `false`) |
| `extensions`, `skills` | no | Subagent jobs only: `true` or a list of names to load into the subagent (default none) |

`update` changes only the fields it is given; the job's `type` stays as it is.

### Schedule formats

| Format | Example | Type |
|--------|---------|------|
| Relative time | `+30s`, `+5m`, `+1h`, `+2d` | `once` |
| ISO timestamp | `2026-02-13T15:30:00Z` (at least 5 s in the future) | `once` |
| Interval | `5m`, `1h`, `1d` | `interval` |
| Cron (6 fields, with seconds) | `0 */5 * * * *`, `0 0 9 * * 1-5` | `cron` |

5-field cron expressions are accepted and normalised automatically.

## Notes

- Jobs are **session-bound by default**: they fire only in the pi session that created them. Set a job as shared (`s` in the Jobs overlay, or `Settings`) to let any pi in the directory fire it.
- A job fires **only while pi is running**. Nothing is queued while pi is closed; a one-shot whose time has passed is disabled at startup.
- Jobs are stored in `<cwd>/.pi/schedule-prompts.json`, settings in `<cwd>/.pi/schedule-prompts-settings.json` (global defaults can be set in `~/.pi/agent/schedule-prompts-settings.json`).
- A prompt fired by a job cannot create new jobs, and `schedule_prompt` is never available inside a subagent session.
- Subagent jobs run unattended with `bash`, `read`, `edit`, `write`, `grep`, `find` and `ls` under your credentials — review prompts before adding them.

## Development

```bash
npm install
npm run format       # prettier (format:check only verifies)
npm run lint         # biome
npm run typecheck    # tsc (src + tests)
npm test             # vitest — offline, no credentials
npm run build        # tsc -> dist/ (not required; pi loads src/ directly)
npm run check        # format:check -> lint -> typecheck -> test
```

`test/integration.test.ts` loads the extension through pi's real extension loader against a local fake model, so a pi update that breaks an assumption fails `npm test` first.

## About this fork

Independent fork of [tintinweb/pi-schedule-prompt](https://github.com/tintinweb/pi-schedule-prompt) (branched at v0.4.1), maintained by [RanFR](https://github.com/RanFR), targeting pi 1.7.0. It does not track upstream; issues go to [RanFR/pi-schedule-prompt/issues](https://github.com/RanFR/pi-schedule-prompt/issues). MIT license — see [LICENSE](LICENSE).
