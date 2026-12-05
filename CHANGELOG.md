# Changelog

本文件记录离线包（根 `package.json` 的 `version`）的变化；各扩展目录的 `package.json` 版本独立递增，在对应条目里注明。

## [未发布]

## [1.3.0] - 2026-12-05

跟进 pi 1.8.0。扩展没有需要修改的兼容性问题，各扩展目录的 `package.json` 版本保持不变（codex-tools 0.1.2、commit 0.1.1、pi-batch-runner 1.2.2、pi-schedule-prompt 0.7.2，ask-user-question / shell-timeout / todo 0.1.0）。验证环境改为 pi 1.8.0（已安装 release）；Node.js ≥ 22.19.0 不变（pi 1.8.0 的 `engines` 未变）。

兼容性核对（均无问题）：

- pi 1.8.0 的三条 Breaking Changes 都没被扩展用到：`getShellConfig()` 新增的 `commandTransport: "env"` / `SHELL_COMMAND_ENV_VAR`（没有扩展自己起 shell）、`SessionManager.open()` 的 `sessionDir` 语义（唯一的 `SessionManager` 调用是 pi-schedule-prompt 子代理的 `inMemory()`）、`openrouter-images` API 改名。
- 不会报类型错误的行为变化逐项核对过：`Input.setValue()` 的光标改为移到末尾（扩展没用 `Input`，`Editor.setText()` 本来就是这样）；`tui.editor.deleteCharBackward` / `deleteCharForward` 的默认键位多了 `shift+backspace` / `shift+delete`（扩展没有自己比较这两个键）；pi-tui 新导出的 `decodePrintableKey()`（ask-user-question 的自由输入用的是 pi-tui 的 `Editor`，自动得到修复；列表导航走 `KeybindingsManager`，不受影响）；终端丢失时 pi 现在也会跑 `session_shutdown`（上限 5 s；pi-schedule-prompt 的清理只是停调度器和一次小文件写入）；同一 tick 内的第二个 `prompt()` 改为排队（扩展都走 `sendUserMessage` / `sendMessage`）。
- `scripts/verify-bundle.mjs` 的 `PI_BUILT_IN_COMMANDS` 与 pi 1.8.0 的内置命令一致（24 个，自 1.7.0 未变）；commit 扩展手抄的默认值（`httpIdleTimeoutMs` 300000、`maxRetries` 3、`baseDelayMs` 2000、`maxRetryDelayMs` 60000、loader 的帧与 80 ms 间隔）与 1.8.0 一致，来源文件自 1.7.0 起未改动。
- pi-ai 的可重试错误模式有增加（Bedrock `Throttling`、`upstream SSE stream failed`、Gemini `MALFORMED_RESPONSE`），`/commit` 的重试自动受益。

打包与仓库：

- `@earendil-works/pi-coding-agent` 1.7.0 → 1.8.0；pi-schedule-prompt 的 devDependency `@earendil-works/pi-agent-core` 同步到 1.8.0（两者不一致时 npm 会给 pi-schedule-prompt 装第二份 pi-agent-core）。README"跟进 pi 新版本"第 1 步补上了这一点，第 5 步的 `loader.js` 改为 `components/loader.ts`（文件的实际路径）。
- README、pi-schedule-prompt 与 pi-batch-runner 的 README 里的 pi 版本改为 1.8.0；pi-batch-runner 的两条按版本描述 pi 行为的注释（`ReplacedSessionContext` 未从包根导出、`getArgumentCompletions(prefix)` 没有会话上下文）对 1.8.0 重新核实后补上版本号。
- `npm audit` 报告 1 个 low：pi 1.8.0 锁定的 `minimatch@11.0.9`（GHSA-3924-r96c-gp9w）。它是 pi 自己的依赖，本仓库只在开发和测试里用到，离线包不带 pi，所以没有用 `overrides` 去改——那样测试跑的就不是离线机上的那份 pi 了。
- 未接入：pi 1.8.0 新增的 `pi.appendUsage()` 可以把 pi-schedule-prompt 子代理的模型用量记入会话统计（页脚费用、`/session`），这次没有做。

## [1.2.0] - 2026-12-02

1.1.0 之后的行为修复；打包与仓库的改动见下文"打包与仓库"。扩展目录的 `package.json` 版本随本次打包递增（均为 patch）：

| 扩展               | 1.1.0 | 1.2.0 |
| ------------------ | ----- | ----- |
| codex-tools        | 0.1.1 | 0.1.2 |
| pi-batch-runner    | 1.2.1 | 1.2.2 |
| pi-schedule-prompt | 0.7.1 | 0.7.2 |

commit 保持 0.1.1，ask-user-question、shell-timeout、todo 保持 0.1.0。验证环境不变：pi 1.7.0（已安装 release）、Node.js ≥ 22.19.0。

行为修复：

- codex-tools
    - `/diff` 现在包含文件名含非 ASCII 字符（如中文）的未跟踪文件：此前 git 把这类文件名输出为带引号的八进制转义串，原样当作路径传回去后 diff 失败，而失败被静默吞掉。单个未跟踪文件的 diff 失败现在会点名报告（TUI 用通知，print 模式写 stderr），补丁文本本身保持精确。
    - `/diff` 在 json / rpc 模式写入的补丁文件改为放在仅为它创建的私有临时目录里（目录 0700、文件 0600），并删除上一次的文件：它包含工作区的全部内容，未跟踪的密钥文件也不例外。
    - `/review base <branch>` 找不到合并基时报错返回，而不是把一段含糊的提示交给模型。
- pi-schedule-prompt
    - 子代理任务的模型调用失败（4xx、5xx 重试耗尽、被中止）现在记为 `error` 并显示 `subagent_error` 标记；此前被记为成功，显示"(subagent produced no text output)"——pi 不靠 `prompt()` 拒绝来表达失败，失败只记录在会话分支上。
    - 距今超过约 24.8 天的一次性任务此前在启动时立即触发并被消耗（Node 把超过 2^31−1 ms 的定时器截成 1 ms）；现在分段等待，到期触发一次。间隔任务的周期上限为 24 天，超出时校验报错并建议改用 cron。
    - 会话结束或重载时的自动清理只删除**已触发过的一次性任务**；被禁用的任务（暂停的循环任务、推迟的一次性任务）保留，直到手动删除或运行 `cleanup`。
- pi-batch-runner：汇总报告的表格对任务标题里的 `|` 转义（此前只有错误列转义）。

打包与仓库：

- 离线包新增根目录的 `LICENSE`：此前包内没有针对本仓库自身代码的许可文本，`THIRD_PARTY_LICENSES.md` 里的链接是悬空的。
- `verify-bundle.mjs` 按路径段匹配扩展入口：此前只用正斜杠，Windows 上 7 个扩展会全部被判为"未发现"。
- nanoid 5.1.11 → 5.1.16（GHSA-28wg-ghj8-5hjv，同主版本）。
- 新增 `.gitattributes`（`* text=auto eol=lf`）：Windows 上按默认 `core.autocrlf=true` 的克隆不再把全部文件变成 CRLF，`format:check` 与钩子在那里才能用。
- pre-commit 钩子：暂存文件与工作区内容不一致时拒绝提交并说明原因。它检查的是工作区，只有两者一致时检查的才是要提交的内容——此前既能放过未格式化的提交，也会错拦合格的提交。
- `noExplicitAny` 对源码设为 error、对测试关闭；删掉 `noEmptyInterface` 与 `noControlCharactersInRegex` 两条例外；`vitest.config.ts` 纳入 `tsc`；`@earendil-works/pi-agent-core` 由 pi-schedule-prompt 的 peer 依赖改为 devDependency（只有测试的类型导入在用）；CI 的 action 升到 v7（Node 24 运行时）并加 `permissions: contents: read` 与 `concurrency`；`.gitignore` 补 `.pi/schedule-prompts.json.tmp`。
- 删除死代码：调度器里永远观察不到的 `runningIds` / `isRunning()`、重复的 `"fire"` 事件、`isTerminalStatus`、`attemptOnce` 的未用参数、`pack.mjs` 里不可达的三个文件名分支、pi-batch-runner 重复的铃声实现。
- 测试：`jobs-view.test.ts` 的共享夹具改为工厂函数（此前乱序执行会互相污染）；新增 `.gitattributes`、pre-commit 钩子、`isExtensionEntry` 的测试，以及 `/diff` 的真实 git 用例和子代理失败的集成用例。

## [1.1.0] - 2026-12-02

1.0.0 之后的行为修复；打包脚本的修正见下文"打包与仓库"。扩展目录的 `package.json` 版本随本次打包递增（均为 patch）：

| 扩展               | 1.0.0 | 1.1.0 |
| ------------------ | ----- | ----- |
| codex-tools        | 0.1.0 | 0.1.1 |
| commit             | 0.1.0 | 0.1.1 |
| pi-batch-runner    | 1.2.0 | 1.2.1 |
| pi-schedule-prompt | 0.7.0 | 0.7.1 |

ask-user-question、shell-timeout、todo 保持 0.1.0。验证环境不变：pi 1.7.0（已安装 release）、Node.js ≥ 22.19.0。

行为修复：

- codex-tools
    - `/review base` 对比自动检测的默认分支（origin/HEAD → main → master）；此前 "base" 被当成一个分支名。`/review commit` 缺少 SHA 时给出明确错误。
    - `/diff` 的 2 MB 上限只作用于 TUI 查看器；print 模式的输出与 `.patch` 文件不再被截断。
- commit
    - 不再暂存或提交 `.git-credentials`、`.npmrc`、`.pypirc`、`.envrc`、`secrets.*`、`service-account*.json`；`env.ts` 这类源码文件不再被误判为 dotenv 文件。
    - `git commit` 失败时的输出不再夹带空行。
- pi-batch-runner
    - Windows：会话文件名正确取路径末段（此前显示整条反斜杠路径）；`PI_BATCH_DEBUG` 日志写到系统临时目录（此前硬编码 `/tmp`，在 Windows 上从未写出）。
    - `--start` / `--retries` 只接受整数；此前 `1.5` 被静默截成 `1`。
- pi-schedule-prompt
    - 校验 cron 表达式不再留下一个永不停止的定时器。
    - `src/ui/*` 的构造函数参数属性改为显式字段（1.0.0 记录过这一改动，当时的包里实际没有）。

打包与仓库：

- `npm run pack`：`manifest.json` 的文件数与包内容一致（此前有子目录的扩展被重复计数，三个根文件漏算）；扩展自身的进度 / 报告文件不再进包；依赖解析到的版本与声明不符时打包失败；macOS 上 `COPYFILE_DISABLE` 真正传给了 tar。
- `.gitignore` 补回 `.DS_Store`、`Thumbs.db`、`.vscode/*.local`，并忽略扩展自身的状态文件。
- CI 在 Linux / Windows / macOS × Node 22 / 24 / 26 上运行；新增仓库级测试 `test/`（打包脚本、`.gitignore`、跨扩展的约定）；`tsc` 开启 `erasableSyntaxOnly`、`noUnusedLocals`、`noUnusedParameters`，脚本带 `@ts-check`；引入 knip（`npm run knip`）并清理了它报出的未使用导出。
- 补上 commit、codex-tools、ask-user-question 的测试，以及 pi-batch-runner / pi-schedule-prompt 针对上述修复的回归用例。

## [1.0.0] - 2026-12-01

首个离线包。把原先分散在三个仓库的 7 个扩展合并到一个 npm workspaces 仓库，统一格式（tab、双引号、printWidth 150）、统一相对导入后缀为 `.ts`，并提供 `npm run link` / `verify` / `pack`。

导入基线：

| 扩展                                                        | 来源                                       | 导入时版本                                                 |
| ----------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------- |
| ask-user-question、shell-timeout、todo、codex-tools、commit | `pi-config/extensions`（commit `66261a7`） | 原为散文件 / 目录，现为「目录 + package.json」，版本 0.1.0 |
| pi-batch-runner                                             | 独立仓库 `main`（commit `a941e7e`）        | 1.2.0                                                      |
| pi-schedule-prompt                                          | 独立仓库 fork（commit `a6da451`）          | 0.7.0                                                      |

验证环境：pi 1.7.0（已安装 release）、Node.js ≥ 22.19.0。

随合并做的小改动（行为不变）：

- `codex-tools/diff.ts`、`pi-batch-runner/lib/types.ts` 的构造函数参数属性改为显式字段；`pi-batch-runner/lib/types.ts` 的 `BatchSend` 由 interface 改为等价的函数类型别名。
- `pi-schedule-prompt/test/integration.test.ts` 的 `describe.sequential` 改为 `describe`（vitest 5 已移除该修饰符；describe 内默认顺序执行）。
- `ask-user-question` 去掉一个未使用的参数名，`todo` 的渲染字符串改为模板字面量。
