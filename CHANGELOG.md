# Changelog

本文件记录离线包（根 `package.json` 的 `version`）的变化；各扩展目录的 `package.json` 版本独立递增，在对应条目里注明。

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

- `codex-tools/diff.ts`、`pi-batch-runner/lib/types.ts`、`pi-schedule-prompt/src/ui/*` 的构造函数参数属性改为显式字段；`pi-batch-runner/lib/types.ts` 的 `BatchSend` 由 interface 改为等价的函数类型别名。
- `pi-schedule-prompt/test/integration.test.ts` 的 `describe.sequential` 改为 `describe`（vitest 5 已移除该修饰符；describe 内默认顺序执行）。
- `ask-user-question` 去掉一个未使用的参数名，`todo` 的渲染字符串改为模板字面量。
