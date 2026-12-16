# commit

`/commit`：用一次模型调用为当前变更生成 Conventional Commits 格式的提交信息并提交。

```
/commit [说明]         生成信息并提交
/commit check [说明]   先审阅：直接提交 / 手动编辑 / 带反馈重写 / 取消
/commit help           显示完整帮助（--help、-h 同样可用）
```

参数、帮助（`help` / `--help` / `-h`）与 Tab 补全遵循仓库统一的[命令规范](../../README.md#命令规范)。

## 行为

- diff 直接送给模型，不写入会话上下文；只用一次低推理（`reasoning: low`）调用
- 参考仓库最近 15 条提交的语言、scope 与详细程度；`[说明]` 会作为附加指令交给模型
- 已暂存内容原样提交；未暂存时自动暂存全部变更，疑似密钥的文件（`.env*`、`*.pem` / `*.key`、`id_rsa`、`.netrc`、`.git-credentials`、`.npmrc`、`secrets.*`、`service-account*.json` 等）永不提交，需要的话请手动提交
- diff 超出预算时裁剪：省略锁文件、每文件最多 200 行、总量约 48k 字符
- 底部状态栏实时显示当前阶段（等待模型 → 已接收 N 字符 → 执行 git commit）与耗时
- 模型调用沿用 pi 会话轮次的超时与重试策略（settings 的 `retry.*` / `httpIdleTimeoutMs`），瞬时错误按退避自动重试并显示倒计时
- 按中断键（默认 Esc）随时取消模型调用，不会提交
- `/commit check` 需要交互式会话

## 文件

```
src/index.ts    入口：命令注册、模型调用、重试与取消、审阅流程
src/message.ts  提示词构造、diff 裁剪、模型回复解析
src/git.ts      git 辅助：暂存文件、diff、最近提交、提交执行、密钥路径判定
src/progress.ts 底部状态栏与中断监听
test/           单元测试（命令端到端、git 辅助、提示词与解析、状态栏）
```
