# plan-mode

只读探索与计划执行模式扩展，迁移自 [earendil-works/pi](https://github.com/earendil-works/pi) 的 `examples/extensions/plan-mode/`（MIT，见本目录 [LICENSE](LICENSE) 与仓库根 `THIRD_PARTY_LICENSES.md`）。

为避免与本仓库 `todo` 扩展的 `/todos` 命令冲突，原版的 `/todos` 命令已重命名为 `/steps`。

## 功能

- **禁用内置写入工具**：进入计划模式时禁用 `edit` / `write`，同时保留其它已激活的工具。
- **Shell 只读白名单**：计划模式下仅允许 `bash` / `powershell` 执行白名单内的只读命令，拦截写文件、git 写操作、包安装等破坏性命令。
- **自动提取计划步骤**：从模型回复的 `Plan:` 段落中提取编号步骤，并在回复结束后提示选择「执行计划 / 留在计划模式 / 细化计划」。
- **执行进度追踪**：执行阶段恢复完整工具权限，通过 `[DONE:n]` 标记（及常见自然语言完成短语）更新步骤状态，并在状态栏与 widget 显示进度。
- **会话持久化**：状态写入 session entries，恢复会话时自动重建当前状态与已完成步骤。

## 命令与快捷键

- `/plan`：切换计划模式（也支持启动参数 `--plan`）
- `/steps`：查看当前计划的步骤与完成进度

两个命令都不带参数，多写的词会被拒绝；`/plan help` 查看说明。参数、帮助（`help` / `--help` / `-h`）与 Tab 补全遵循仓库统一的[命令规范](../../README.md#命令规范)。

- `Ctrl+Alt+P`：切换计划模式快捷键
