# todo

任务跟踪扩展，改编自 pi 自带的 `examples/extensions/todo.ts`（MIT，见仓库根 `THIRD_PARTY_LICENSES.md`）。

## 工具 `todo`

| action   | 参数              | 说明                               |
| -------- | ----------------- | ---------------------------------- |
| `list`   | —                 | 查看当前列表                       |
| `add`    | `text`            | 追加一项                           |
| `set`    | `items: string[]` | 一次替换整个计划，id 从 1 重新编号 |
| `toggle` | `id`              | 切换完成状态                       |
| `clear`  | —                 | 清空                               |

每次调用都返回完整列表。状态保存在工具结果的 `details` 中（session entries），而不是外部文件：分支 / 重载后自动重建到对应时间点的状态；压缩（compaction）或分支摘要后，扩展会把当前列表重新同步进模型上下文。

## 命令 `/todos`

在会话中查看当前任务列表。命令不带参数，多写的词会被拒绝；`/todos help` 查看说明。

参数、帮助（`help` / `--help` / `-h`）与 Tab 补全遵循仓库统一的[命令规范](../../README.md#命令规范)。
