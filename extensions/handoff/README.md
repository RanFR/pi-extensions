# handoff

上下文交接扩展，迁移自 [earendil-works/pi](https://github.com/earendil-works/pi) 的 `examples/extensions/handoff.ts`（MIT，见本目录 [LICENSE](LICENSE) 与仓库根 `THIRD_PARTY_LICENSES.md`）。

## 命令 `/handoff <goal>`

与其使用有损压缩（compact），`/handoff` 根据你给出的下一阶段目标，从当前分支的对话历史（若已压缩则自动从最近一次压缩摘要及保留条目开始）中提炼关键决策、涉及文件与后续任务，生成一份自包含的提示词：

```
/handoff now implement this for teams as well
/handoff execute phase one of the plan
/handoff check other places that need this fix
```

生成后会先在编辑器中展示，供审阅和微调；确认后自动创建一个关联父会话的新会话，并将提示词填入输入框等待发送。
