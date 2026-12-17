# pi-extensions

自用的 [pi coding agent](https://github.com/earendil-works/pi) 扩展合集：在一个仓库里开发、检查，并用一条命令打成可带进无网环境的离线包。目标版本 **pi 1.10.0**。

## 扩展一览

| 目录                                                   | 注册                                                           | 功能                                                                                                                                                                              | 运行时依赖                        |
| ------------------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| [ask-user-question](extensions/ask-user-question/)     | 工具 `ask_user_question`                                       | TUI 弹窗向用户提一个问题（自由输入 / 单选 / 多选），暂停 agent 直到回答；结构化输出供 codemode 读取                                                                               | 无                                |
| [shell-timeout](extensions/shell-timeout/)             | 钩子                                                           | 给内置 bash / powershell 工具的 `timeout` 设默认 300 s、上限 600 s                                                                                                                | 无                                |
| [todo](extensions/todo/)                               | 工具 `todo`、命令 `/todos`                                     | 任务列表（list / add / set / toggle / clear），状态存于 session entries，分支 / 重载后自动重建                                                                                    | `command-kit`                     |
| [codex-tools](extensions/codex-tools/)                 | 命令 `/init` `/diff` `/review` `/recap`                        | 从 codex CLI 移植：生成 AGENTS.md、工作区 diff 查看器、P0–P3 结构化审查、会话速览。Apache-2.0                                                                                     | `command-kit`                     |
| [commit](extensions/commit/)                           | 命令 `/commit`                                                 | 一次低推理模型调用生成 Conventional Commits 消息并提交；`/commit check` 先审阅                                                                                                    | `command-kit`                     |
| [batch-runner](extensions/batch-runner/)               | 命令 `/batch`                                                  | 按清单文件顺序执行多个提示词任务：会话隔离 / 续用、自动重试、断点续跑、汇总报告                                                                                                   | `command-kit`                     |
| [schedule-prompt](extensions/schedule-prompt/)         | 工具 `schedule_prompt`、命令 `/schedule-prompt`、状态栏 widget | 让 agent 自己安排定时 / 一次性提示词（cron、interval、ISO、相对时间），可在子会话中运行                                                                                           | `croner`、`nanoid`、`command-kit` |
| [prompt-loop](extensions/prompt-loop/)                 | 命令 `/loop`                                                   | 按固定间隔检测会话是否空闲，空闲时重复发送给定提示词（次数 / 时长上限、温和收尾、`--new` 开新会话）                                                                               | `command-kit`                     |
| [plan-mode](extensions/plan-mode/)                     | 命令 `/plan` `/steps`、快捷键 `Ctrl+Alt+P`                     | 只读探索与计划执行模式：禁用写入工具与 bash 白名单、提取计划步骤、`[DONE:n]` 进度追踪与 widget                                                                                    | `command-kit`                     |
| [handoff](extensions/handoff/)                         | 命令 `/handoff`                                                | 从当前会话分支提炼上下文与下一步目标，生成自包含提示词并切换到关联父会话的新会话                                                                                                  | `command-kit`                     |
| [session-name](extensions/session-name/)               | 钩子、命令 `/session-name`                                     | 新会话首条提示词后，在后台用一次模型调用总结内容并命名（短提示词原样作名）；`/session-name` 按已有对话重新命名或临时开关                                                          | `command-kit`                     |
| [session-clear](extensions/session-clear/)             | 命令 `/clear`（`--purge`）                                     | 清空当前会话的对话与上下文，保留会话文件、ID 与名称，旧对话留在会话树里可用 `/tree` 找回；`--purge` 彻底删除并新开一个继承名称的会话                                              | `command-kit`                     |
| [compaction-progress](extensions/compaction-progress/) | 钩子、命令 `/compact-progress`                                 | 在 footer 用一行显示上下文压缩的进度：已用时、阶段、重试次数；`detailed` 模式由扩展接管摘要调用，实时显示已生成的字符数与速度，并可选让摘要不带 thinking、压缩期间暂停 cache 预热 | `command-kit`                     |

每个目录是一个 npm workspace（有自己的 `package.json`，`pi.extensions` 声明入口），也是离线包里的一个文件夹。带命令的扩展都依赖本仓库的 `command-kit`（见下）。

## 命令规范

所有扩展命令用同一个包 [`packages/command-kit`](packages/command-kit/) 定义：每个命令只写一份声明式定义，参数解析、帮助、出错提示、Tab 补全和 `/` 菜单里的描述都由它生成。用户只需要记住这一套规则，对全部 15 个命令都成立：

1. **`/<命令>` 不带参数 = 执行默认动作**（切换、运行或打开选择界面），永远不会是帮助；只有缺必填参数才报错。
2. **`/<命令> help`、`--help`、`-h` 显示同一份帮助**。`--help`、`-h` 可出现在任何选项位置；`help` 只在它是唯一的一个词时才算，因为它也可能是自由文本的开头。
3. **子命令是普通单词，选项以 `--` 开头**：`/batch stop --now`、`/commit check`、`/clear --purge`。带值的选项取下一个词为值；选项放在子命令或第一个位置参数之后，顺序随意。
4. **自由文本放在最后**：从第一个既非选项、也非位置参数的词开始，原样到行尾（`/loop 5m --count 10 检查构建`）。要以 `-` 开头先写 `--`；整段只有一对引号包着一个词时，引号被去掉。引号只在词首有意义，反斜杠是普通字符（Windows 路径原样保留），词首的 `@`（pi 文件补全插入的）被去掉。
5. **写错了：一行原因 + `Usage:` 摘要**（红字）；`--help` 才给完整的参数说明和示例。没有界面可通知的模式（print / JSON）下，这些文字写到 stderr。
6. **补全由同一份定义生成**：敲 `-` 弹出选项（含 `--help`），敲首字母弹出子命令，取值固定的选项（如 `--on-exhaust`）弹出候选值。选中后替换命令名之后已输入的全部内容，词尾带一个空格。

`/` 菜单里的描述沿用 pi 内置命令的格式 `[参数提示] — 简介`，例如 `[--purge] — Empty the conversation; the session and its name stay`。

扩展自己不解析参数、不写用法、不写补全。`test/command-contract.test.ts` 加载全部扩展，对每个命令验证第 2、5、6 条和菜单格式，并要求带命令的扩展以当前版本依赖 command-kit；新命令不合规时 `npm test` 直接失败。各扩展 README 的用法说明是这套规则在具体命令上的形式。

## 目录结构

```
├── package.json / package-lock.json   workspaces: extensions/* 与 packages/*；devDependencies 精确锁定 pi 与工具链
├── tsconfig.json                      全部扩展、测试与脚本的类型检查（erasableSyntaxOnly, noUnusedLocals/Parameters, allowImportingTsExtensions）
├── biome.json / .prettierrc.json      lint 与 import 排序（biome check：不带 await 的 async、认知复杂度上限 25 等规则在此）与格式（prettier：tab、双引号、printWidth 150）
├── knip.jsonc                         未使用的文件 / 依赖 / 导出（npm run knip）
├── vitest.config.ts                   extensions/*/test/**/*.test.ts、packages/*/test/**/*.test.ts 与 test/**/*.test.ts
├── test/                              仓库级测试：打包与 link 脚本、.gitignore、跨扩展的约定、命令契约（command-contract.test.ts）
├── packages/command-kit/              斜杠命令的定义方式（声明式定义 → 解析 / 帮助 / 出错提示 / 补全 / 菜单描述），布局与扩展相同，随每个带命令的扩展进离线包
├── packages/common/                   多个扩展共用的小件：时长的读法与写法、文本截断、计时、错误消息、git 调用约定、pi 发送一轮对话所用的设置；随依赖它的扩展进离线包
├── extensions/<name>/                 一个扩展一个目录：package.json（pi.extensions 声明入口 ./src/index.ts）、src/（源码）、test/、README；改编自他人代码的另带 LICENSE / NOTICE
├── scripts/                           带 // @ts-check 的 .mjs（lib/ 是它们共用的），由 npm run typecheck 一并检查
│   ├── link.mjs                       开发期：把 extensions/* symlink 到 ~/.pi/agent/extensions/
│   ├── verify-bundle.mjs              用 pi 真实的扩展加载器加载暂存产物，断言 0 错误 + 期望的工具 / 命令
│   ├── pack.mjs                       暂存 → 拷贝运行时依赖 → 跨平台检查 → 导入检查 → verify → tar.gz / zip / sha256 / manifest
│   ├── lib/pi-package.mjs             定位用来验证的 pi（已安装的 release 优先，其次 node_modules）
│   ├── lib/bundle-surface.mjs        每个扩展注册的工具与命令——唯一一份清单：verify 据此核对产物，INSTALL.md 据此写可用命令，command-contract 测试据此核对源码
│   └── lib/legacy-layout.mjs         旧布局的残留（散文件、改名前的目录名）：link.mjs 与 pack.mjs 都要认；离线机装过一次新布局后连同类测试一起删
├── LICENSE / THIRD_PARTY_LICENSES.md  本仓库自身的 MIT 许可 / 随包的第三方许可声明（两个文件都进离线包）
└── dist/                              npm run pack 的产物（gitignore）
```

## 环境要求

- Node.js ≥ 22.19.0（与 pi 1.10 一致）、npm
- 本机安装 pi（`pi --version` 为 1.10.0）。`npm run pack` 默认用 `~/.pi/agent/install/releases/<version>/` 下**已安装的 pi** 做最终验证，和离线机实际运行的运行时一致；没有安装时退回到 `node_modules` 里的 npm 包，或用 `--pi <dir>` 指定。

## 开发

```bash
npm install            # 安装 pi 类型/运行时、vitest、prettier、biome、各扩展声明的运行时依赖（croner、nanoid），并把 packages/ 链接进 node_modules/
npm run link           # symlink 13 个扩展到 ~/.pi/agent/extensions/（旧的拷贝与散文件移到 extensions-backup/<时间戳>/）
# 在 pi 会话里 /reload；改代码后即时生效，不需要复制
npm run check          # format:check → lint → typecheck → knip → test，推送前必须全绿
```

`npm run link -- --agent-dir <dir>` 可以指向一个临时的 agent 目录（例如测试不同 pi 版本时），`--dry-run` 只打印将要做的动作，`npm run unlink` 移除指向本仓库的 symlink。link 只动与本仓库同名、或改名前同名且指向本仓库的条目，其它扩展不受影响；同名的旧散文件（如 `todo.ts`）会被移走，因为它和 `todo/` 目录会注册同一个工具，pi 会拒绝加载其中一个。扩展改名前的旧目录名（`pi-batch-runner`、`pi-schedule-prompt`）同理：指向本仓库的旧链接在 link 时移到备份目录，在 unlink 时移除；不是指向本仓库的旧目录（例如别人同名扩展的拷贝）不动，只提示手动删除。

其它命令：

| 命令                        | 作用                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run typecheck`         | `tsc --noEmit`（全部源码与脚本；`noUncheckedIndexedAccess` 对所有包开启）                                                                                                                                          |
| `npm test` / `npm run test` | vitest；`schedule-prompt/test/integration.test.ts` 会用真实 pi 加载器 + 本地假模型跑一遍，`test/pack.test.ts` 会在仓库副本上跑一遍打包（不带加载验证），`test/command-contract.test.ts` 会加载全部扩展核对命令规范 |
| `npm run knip`              | 未使用的文件、依赖、导出（配置在 `knip.jsonc`）                                                                                                                                                                    |
| `npm run format`            | prettier 写入                                                                                                                                                                                                      |
| `npm run pack`              | 生成离线包（见下）                                                                                                                                                                                                 |
| `npm run verify`            | 对 `npm run pack -- --keep-stage` 留下的 `dist/stage` 单独跑加载验证                                                                                                                                               |

提交前钩子（对暂存文件跑 prettier + biome；暂存内容与工作区不一致时拒绝提交——它读的是工作区，只有两者一致时检查的才是要提交的内容）：`git config core.hooksPath .githooks`，每个 clone 设置一次。

CI（`.github/workflows/ci.yml`）在 Linux / Windows / macOS × Node 22 / 24 / 26 上各跑一遍 `npm run check` 和打包：包要交付三个系统，只在一个系统上测不到另一系统的路径分隔符、`/tmp` 这类问题。

## 打包与离线安装

```bash
npm run check && npm run pack
```

产物在 `dist/`：`pi-extensions-<版本>.tar.gz`（Windows 11 自带的 `tar` 可直接解压）、同内容的 `.zip`（装了 `zip` 时）、各自的 `.sha256`、`manifest.json`（记录验证所用的 pi 版本）。包内是 8 个扩展目录 + `INSTALL.md` + `LICENSE` + `THIRD_PARTY_LICENSES.md` + `manifest.json`，解压到 `%USERPROFILE%\.pi\agent\extensions\` 即完成安装，不需要 npm、网络或改 `settings.json`。完整的 Windows 11 / Linux / macOS 步骤、旧布局清理与排错见包内 `INSTALL.md`。

`npm run pack` 在打包前做的事，任何一项失败都不会产出包：

1. **暂存**：只拷贝 pi 会读取的文件（去掉 `test/`、工具配置、点文件，以及扩展自身工具留在源码目录里的产物：`*.progress.json*`、`*.report.md`），并写出精简的 `package.json`（名称、版本、描述、许可、运行时依赖、`pi.extensions`）。
2. **运行时依赖**：按 `dependencies` 声明拷贝 npm 包（含传递依赖，去掉 `.d.ts`、source map、文档、测试）到扩展自己的 `node_modules/`；同一包出现两个版本则报错；解析到的版本与声明不一致（例如嵌套的 `node_modules` 丢了，向上找到了别的版本）也报错。本仓库自己的 `packages/` 也是这样声明的依赖：`npm install` 把它链接进根 `node_modules/`，打包时复制它的文件（不含测试和文档）。`manifest.json` 里每个扩展和整个包的文件数就是包里的实际文件数（`test/pack.test.ts` 守着这一点）。
3. **跨平台检查**（目标是 Windows 11 x64，而打包机通常是 Linux）：依赖不得限定 `os` / `cpu`、不得含 `.node` / `.dll` / `.so` 等二进制；路径不得含 Windows 非法字符、保留设备名、结尾点或空格；不得有仅大小写不同的重名；不得有 symlink。
4. **导入检查**：源码里的每个裸导入必须是 Node 内置模块、pi 提供的包（`@earendil-works/pi-ai` / `pi-agent-core` / `pi-coding-agent` / `pi-tui`、`typebox`）或能在扩展自己的 `node_modules/` 里找到——防止开发期靠 npm 提升的邻居依赖蒙混过关。
5. **加载验证**：把暂存目录复制到系统临时目录下的一个 scratch agent 目录，用 pi 的 `DefaultResourceLoader` 加载：0 error、0 warning，每个扩展都被发现，注册的工具 / 命令与 `scripts/verify-bundle.mjs` 里的 `EXPECTED` 完全一致，且没有命令遮蔽 pi 内置命令。
6. **归档**：`tar -czf`、`zip -9 -r -X`，计算 sha256，写 `manifest.json`。

## 跟进 pi 新版本

1. 把根 `package.json` 里的 `@earendil-works/pi-coding-agent` 改成新的精确版本，`npm install`。
2. 根 `package.json` 的 `overrides` 把 pi 依赖的 `minimatch` 钉在 `11.0.12`：pi 1.10.0 精确依赖 `minimatch@11.0.9`，而 11.0.9 命中三条低危通告（GHSA-3924-r96c-gp9w、GHSA-2mvf-44v5-7m6v、GHSA-49wm-jrhm-7jr8，都是匹配器缓存的键碰撞，修复分别在 11.0.10 / 11.0.11 / 11.0.12）。pi 自己的依赖升到 `>= 11.0.12` 那天（看 `node_modules/@earendil-works/pi-coding-agent/package.json`）就删掉这条 override，并 `npm install` 让 lockfile 跟着变。
3. 本机 `pi update` 到同一版本（`npm run pack` 默认用它做最终验证）。
4. `npm run check`：类型错误和 `integration.test.ts` 会最先暴露 API 变化；按 pi 的 `CHANGELOG.md` 里 Breaking Changes 修。
5. 顺手核对 `scripts/verify-bundle.mjs` 里的 `PI_BUILT_IN_COMMANDS`（pi 内置斜杠命令列表，来自 pi 源码 `packages/coding-agent/src/core/slash-commands.ts`），避免扩展命令遮蔽新内置命令。
6. 核对 `packages/common/src/pi-defaults.ts` 里手抄自 pi 的常量：`NO_TIMEOUT_MS`（空闲超时关闭时 pi 传给请求的超时值，common 的测试拿它和已安装 pi 的文本比对）、`PI_DEFAULT_THINKING_LEVEL`（session-clear 的集成测试把关）、`SPINNER_FRAMES` / `SPINNER_FRAME_MS`（pi-tui 的 loader，靠眼睛）。这些值 pi 没有导出，变了不会报类型错误；`conversationTurn()` 的重试与超时默认值经 pi 自己的 `SettingsManager` 读取，不用核对。
7. 更新 README 顶部的"目标版本"，改根 `package.json` 的 `version`（离线包的版本，跟进一次 pi 新版本算 minor），上次打包后有变化的扩展递增各自 `package.json` 的 `version`，`npm run pack`，把新包和同版本的 pi 一起带到离线机。

## 新增扩展

1. 按统一布局建目录（13 个扩展一致，`test/conventions.test.ts` 守着它）：`package.json`、`README.md`、`src/`（源码；入口固定为 `src/index.ts`，默认导出 `function (pi: ExtensionAPI)`）、`test/`（测试与测试辅助）；改编自他人代码的另带 `LICENSE` / `NOTICE`。入口在 `package.json` 里声明：`"pi": { "extensions": ["./src/index.ts"] }`——pi 先读这个字段，找不到才回退到目录顶层的 `index.ts`，而它不会自动发现 `src/`，所以这条声明不能省。模块多的扩展按职责分子目录（codex-tools 的 `src/commands/`、schedule-prompt 的 `src/ui/`），其余模块与 `index.ts` 平级放在 `src/` 下；扩展目录下不直接放 `.ts` 文件。
2. `package.json`：`name`、`version`、`description`、`license`、`type: "module"`；用到的 pi 包写进 `peerDependencies`（范围 `*`），**不要**写进 `dependencies`（pi 会在加载时映射到自己的副本，带一份会造成重复模块并收到警告）；真正的运行时依赖用精确版本写进 `dependencies`：开发期 `npm install` 会把它们装到根 `node_modules/`（与其它依赖版本冲突时嵌套在扩展自己的 `node_modules/` 下，目前 nanoid 5 与 vite 带的 nanoid 3 就是这样），jiti 从扩展文件向上查找就能解析；打包时 `pack.mjs` 再把它们收回扩展目录。
3. 在 `scripts/lib/bundle-surface.mjs` 的 `EXPECTED` 里登记它注册的工具与命令——没有登记的扩展会让 `npm test`（command-contract）和 `npm run pack` 失败。
4. 命令一律用 `@pi-extensions/command-kit` 的 `command(pi, name, { … })` 定义，并把 `"@pi-extensions/command-kit": "<当前版本>"` 写进 `dependencies`（精确版本，`npm run pack` 会核对；`test/command-contract.test.ts` 会核对它等于 `packages/command-kit/package.json` 的版本）。不要手写参数解析、用法文本或 `getArgumentCompletions`：规则见上面的[命令规范](#命令规范)，写法见 [packages/command-kit/README.md](packages/command-kit/README.md)。
5. 测试放在 `extensions/<name>/test/*.test.ts`，vitest 自动发现；跨扩展的约定、脚本和仓库配置的测试放根目录 `test/`。`noUncheckedIndexedAccess` 对全部包开启：按下标取到的元素是 `T | undefined`，要么检查，要么在确定存在的地方用 `!`（断言写在取值那一行，不要散到每个用到处）。
6. 本仓库的约定：相对导入带 `.ts` 后缀（与 pi 自身一致，jiti 直接加载）；只用可擦除的 TypeScript 语法（不用 `enum`、参数属性、`namespace`；`tsc` 的 `erasableSyntaxOnly` 会拒绝），这样将来 pi 若改用 Node 原生类型剥离也能加载；按键不要自己比较转义序列——可配置的键位（上下、确认、取消、中断）走 `KeybindingsManager` 的 `tui.select.*` / `app.interrupt`，查看器类固定的单字母快捷键直接比较字符或用 pi-tui 的 `matchesKey`。
7. 导出给别的模块用的符号才加 `export`。`npm run knip` 报告没人用的文件、依赖和导出，但测试文件也算入口，所以只被测试使用的导出它不报；`npm run knip:prod` 把这些列出来（只报告，不影响退出码）——为测试留的缝越少越好，留了就在注释里写明。

## 与 pi-config 的关系

`pi-config` 仓库继续存放**非扩展**配置（`settings.json` / `models.json` / `mcp.json` / `prompts/` / `themes/` / `AGENTS.md`），同步到 `~/.pi/agent/` 根目录；扩展统一在本仓库维护，不要再复制回 `pi-config/extensions/`。离线机的 `settings.json` 不要保留 `packages` 字段（`pi install git:` / `npm:` 来源在离线机无法安装，pi 每次启动都会警告并重试）。

## 许可

[MIT](LICENSE) © 2026 RanFR。例外：`extensions/codex-tools/` 为 OpenAI Codex 的衍生作品，Apache-2.0（目录内附 `LICENSE` 与 `NOTICE`）；`extensions/schedule-prompt/` 为 tintinweb 的 MIT 作品之分支（目录内附 `LICENSE`）；`extensions/todo/`、`extensions/plan-mode/`、`extensions/handoff/` 改编/迁移自 pi 的示例（MIT）。汇总见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
