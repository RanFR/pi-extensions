# handoff

上下文交接扩展，迁移自 [earendil-works/pi](https://github.com/earendil-works/pi) 的 `examples/extensions/handoff.ts`（MIT，见本目录 [LICENSE](LICENSE) 与仓库根 `THIRD_PARTY_LICENSES.md`）。

## 命令 `/handoff <goal>`

只要一份"刚才讲到哪了"的速览、不换会话，用 codex-tools 的 `/recap`；`/handoff` 是换会话接着干的那一半。

与其使用有损压缩（compact），`/handoff` 根据你给出的下一阶段目标，从模型当前看到的对话上下文（与 pi 发给模型的内容一致：含压缩摘要与保留条目，也已应用上下文编辑）中提炼关键决策、涉及文件与后续任务，生成一份自包含的提示词：

```
/handoff now implement this for teams as well
/handoff execute phase one of the plan
/handoff check other places that need this fix
/handoff help                # 显示完整帮助（--help、-h 同样可用）
```

参数、帮助（`help` / `--help` / `-h`）与 Tab 补全遵循仓库统一的[命令规范](../../README.md#命令规范)。

生成后会先在编辑器中展示，供审阅和微调；确认后自动创建一个关联父会话的新会话，并将提示词填入输入框等待发送。

- 生成失败（模型报错、请求被拒）会以错误通知说明原因，不会打开编辑器，也不会创建新会话；按 `Esc` 取消仍提示 Cancelled。
- 对话记录最多占模型上下文窗口的四分之一，超出时从最早的部分截断并在提示词里注明。
