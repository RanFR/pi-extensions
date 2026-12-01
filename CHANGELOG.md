# Changelog

本文件记录离线包（根 `package.json` 的 `version`）的变化；各扩展目录的 `package.json` 版本独立递增，在对应条目里注明。

## [未发布]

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
