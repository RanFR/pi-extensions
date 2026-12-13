# 第三方许可声明

本仓库自身内容以 [MIT](LICENSE) 授权（© 2026 RanFR）。以下是随分发包一起发布、需要保留声明的部分。本文件由 `npm run pack` 原样放入离线包。

## 目录级许可

- `extensions/codex-tools/` 整体改编自 [openai/codex](https://github.com/openai/codex)，以 **Apache License 2.0** 授权，不适用本仓库的 MIT 协议。目录内附有独立的 `LICENSE` 与 `NOTICE`，改编对应关系与改动说明见其 `README.md` 的「来源与许可」。
- `extensions/schedule-prompt/` 是 [tintinweb/pi-schedule-prompt](https://github.com/tintinweb/pi-schedule-prompt)（v0.4.1 起）的独立分支，MIT 许可，Copyright (c) 2026 tintinweb；目录内附有原 `LICENSE`。
- `extensions/todo/`、`extensions/plan-mode/`、`extensions/handoff/` 改编/迁移自 [earendil-works/pi](https://github.com/earendil-works/pi) 的扩展示例（`examples/extensions/todo.ts`、`examples/extensions/plan-mode/`、`examples/extensions/handoff.ts`），MIT 许可（`plan-mode` 与 `handoff` 目录内另附原 `LICENSE`）：

```
MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 随包的运行时依赖

`extensions/schedule-prompt/node_modules/` 内含以下 npm 包，各自的许可全文位于对应目录的 `LICENSE` 文件：

| 包                                          | 许可 | 用途                      |
| ------------------------------------------- | ---- | ------------------------- |
| [croner](https://github.com/hexagon/croner) | MIT  | cron 表达式解析与定时触发 |
| [nanoid](https://github.com/ai/nanoid)      | MIT  | 任务 ID 生成              |

## 致谢

`extensions/commit/` 在流程思路上参考了 [github/awesome-copilot](https://github.com/github/awesome-copilot) 的 git-commit skill（MIT，Copyright GitHub, Inc.）；代码为独立实现，不包含其文字。
