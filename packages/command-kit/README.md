# @pi-extensions/command-kit

本仓库所有扩展的斜杠命令共用的一套定义方式：每个命令写**一份声明式定义**，参数解析、帮助文本、出错提示、Tab 补全和 `/` 菜单里的描述全部由它生成。扩展自己不再手写解析、用法或补全。

## 用户要记的规则

对任何一个扩展命令都成立：

1. `/<命令>` 不带参数 = 执行默认动作，永远不会是帮助；只有缺必填参数才报错。
2. `/<命令> help`、`--help`、`-h` 显示同一份帮助。`--help`、`-h` 可出现在任何选项位置。
3. 子命令是普通单词（`/batch stop`），选项以 `--` 开头（`--purge`、`--now`）；带值的选项取下一个词为值。
4. 自由文本（提示词、目标、说明）放在最后，从第一个"既不是选项也非位置参数"的词开始，原样到行尾；要以 `-` 开头先写 `--`。整段只有一对引号包着一个词时，引号被去掉。
5. 写错了：一行原因 + `Usage:` 摘要（红字）；`--help` 才给完整的参数说明与示例。补全由同一份定义生成：敲 `-` 弹选项，敲首字母弹子命令。

`/` 菜单里的描述沿用 pi 内置命令的格式：`[参数提示] — 简介`。

## 用法

```ts
import { command, sub } from "@pi-extensions/command-kit";

command(pi, "clear", {
	summary: "Empty the conversation; the session and its name stay",
	flags: { purge: "Delete every message and branch for good" },
	needsUI: "any", // "tui"：只在终端界面里运行；缺省不限
	run: ({ flags }, ctx) => (flags.purge ? purge(ctx) : clear(pi, ctx)),
});

command(pi, "batch", {
	summary: "Run the prompt tasks of a manifest one after another",
	params: { manifest: { description: "The file that lists the tasks", complete: files(() => process.cwd(), { extensions: [".md", ".txt"] }) } },
	flags: {
		dryRun: "List the tasks and run none of them", // 字符串 = 开关，命令行上写作 --dry-run
		start: { description: "Begin with task N", placeholder: "N", parse: wholeNumber(1) }, // 对象 = 带值选项
		onExhaust: { description: "What happens when the retries are used up", choices: ["pause", "skip", "abort"] },
	},
	rest: { name: "prompt", description: "What to send", optional: true }, // 自由文本
	validate: ({ flags, rest }) => (flags.start === 7 && !rest ? "--start 7 needs a prompt." : undefined),
	subs: {
		stop: sub({ summary: "End the running batch", flags: { now: "At once" }, run: ({ flags }, ctx) => stopBatch(ctx, flags.now) }),
		status: sub({ summary: "Show the progress of the batch", run: (_args, ctx) => showStatus(ctx) }),
	},
	details: ["Only in the interactive terminal."],
	examples: ["/batch tasks.md --dry-run", "/batch stop --now"],
	run: ({ params, flags }, ctx) => start(ctx, params.manifest, flags),
});
```

- 键用 camelCase（`onExhaust`），命令行上自动变成 kebab-case（`--on-exhaust`）；别名用 `aliases: ["-n"]`。
- `run` 的参数类型由定义推断：开关是 `boolean`（缺省 `false`），带值选项是 `值 | undefined`，可选参数同样可能为 `undefined`，必填自由文本是 `string`。
- 参数与带值选项都可以写 `choices: ["on", "off"]`：补全给出候选，其它值被拒绝，`run` 里收到的就是这些字面量的联合类型。
- `parse` 要用固定签名的函数（`readDuration`、`wholeNumber(1)` 都可以）；泛型工厂产出的 `parse` 推断不出返回类型，读“几个词之一”请用 `choices`。
- `parse` / `validate` 里抛 `UsageError`（或返回一条消息）即视为用法错误，统一显示为"原因 + Usage"。
- `run` 里抛出的其他异常交给 pi 上报，与未使用本包时一致。
- 子命令必须用 `sub(...)` 包起来，这样各自的 `run` 才有正确的类型。

## 开发

```bash
npm test -- packages/command-kit   # 单元测试
npm run check                      # 格式、lint、类型、knip、测试
```

源码在 `src/`：`types.ts`（对外类型）、`model.ts`（把定义读成内部结构）、`tokenize.ts`（分词）、`parse.ts`（解析）、`synopsis.ts` / `help.ts`（用法行与帮助文本）、`complete.ts`（补全）、`files.ts` / `values.ts`（取值辅助）。`erasableSyntaxOnly` 与 `noUncheckedIndexedAccess` 下保持零错误。
