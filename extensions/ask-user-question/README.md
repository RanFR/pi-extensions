# ask-user-question

为 pi 注册 `ask_user_question` 工具：暂停 agent，在 TUI 中弹窗向用户提一个问题，直到用户回答。适合需求有歧义、需要用户偏好、决策会显著影响实现、或动手前需要确认的场景。

## 参数

| 参数          | 类型                                        | 说明                                     |
| ------------- | ------------------------------------------- | ---------------------------------------- |
| `question`    | string                                      | 要问的唯一问题；一次工具调用只问一个问题 |
| `details`     | string（可选）                              | 显示在问题下方的补充上下文               |
| `options`     | `{ label, value?, description? }[]`（可选） | 选项；不给则为自由输入                   |
| `multiSelect` | boolean（可选）                             | 允许多选（仅在有 `options` 时有意义）    |

由参数派生三种交互：

- **text**：无 `options`，内联编辑器自由输入
- **single-select**：方向键单选列表，始终附带 "Other" 自由输入
- **multi-select**：复选框列表 + "Submit" 动作，同样附带 "Other"

## 行为

- `executionMode: "sequential"`：弹窗与其它工具调用串行，避免多个对话框叠加
- `outputSchema` 输出结构化结果（`status` / `mode` / `answers`），codemode 脚本可直接读取
- 自由输入模式在 RPC 模式下也可用；非交互且非 RPC 模式返回 `status: "unavailable"`；带选项的弹窗需要 TUI 模式
- 被中断（signal abort）或用户取消时返回 `status: "cancelled"`

## 使用

```text
You:  重构数据层之前先问一下用哪种方案
      ask_user_question   数据层重构方案？
        1. 仓库模式 (Recommended)
        2. 直接调用 SDK
        Other
```
