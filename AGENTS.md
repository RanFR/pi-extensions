# 仓库指南

[pi](https://github.com/earendil-works/pi) 扩展合集：npm workspaces 单仓，一个扩展一个目录，统一检查并打成离线包。

## 项目结构

- `extensions/<name>/`：一个扩展一个 workspace，含 `package.json`（声明 `"pi": { "extensions": ["./src/index.ts"] }`）、`src/index.ts`（默认导出 `function (pi: ExtensionAPI)`）、`test/`、`README.md`；移植来的代码另附 `LICENSE` / `NOTICE`。`.ts` 只放在 `src/` 和 `test/` 里。
- `packages/<name>/`：扩展共用的本仓库包（目前有 `command-kit` 与 `common`），布局同扩展，`"exports"` 指向 `./src/index.ts`；扩展以精确版本的 `dependencies` 引用它，打包时随扩展进离线包。
- `test/`：仓库级测试，覆盖 `pack` / `link` 脚本、`.gitignore`、跨扩展约定与命令契约。
- `scripts/`：带 `// @ts-check` 的 `.mjs`：`link.mjs`、`pack.mjs`、`verify-bundle.mjs`；`lib/` 是它们共用的，其中 `lib/bundle-surface.mjs` 的 `EXPECTED` 是每个扩展注册的工具与命令的唯一清单。
- `dist/`：`npm run pack` 的产物，不入库。

## 常用命令

```bash
npm install        # 安装工具链与运行时依赖（需 Node >= 22.19.0）
npm run link       # 把扩展 symlink 到 ~/.pi/agent/extensions/，在 pi 里 /reload 即生效
npm run check      # format:check -> lint -> typecheck -> knip -> test，推送前必须全绿
npm test           # vitest run；只跑一个文件用 npm test -- parser
npm run format     # prettier --write .
npm run pack       # 生成离线包到 dist/，含真实加载验证
```

## 代码风格

- prettier：Tab 缩进、双引号、`printWidth: 150`、LF 换行；YAML 用 2 空格。lint 用 biome（`biome check`，含 import 排序），显式 `any` 为 error（测试除外）；不带 `await` 的 `async`、认知复杂度超过 25 的函数是 error（九个历史超标的文件上限 110，见 `biome.json`），超过 4 个参数是 warning。
- `tsc` 开启 `strict`、`noUncheckedIndexedAccess` 与 `erasableSyntaxOnly`：不用 `enum`、参数属性、`namespace`；未使用的局部变量会让 `npm run typecheck` 失败。
- 相对导入带 `.ts` 后缀：`import { RESPONSE_LANGUAGE } from "../language.ts";`。
- 命名：函数与变量 `camelCase`，类型 `PascalCase`，常量 `UPPER_SNAKE_CASE`，多词文件 `kebab-case`（`cron-widget.ts`）。
- 注释、命令描述与通知用英文，README 用中文。
- 路径只用 `fileURLToPath(new URL(...))` 取，不读 `URL.pathname`；只给有使用方的符号加 `export`。

## 命令

- 斜杠命令一律用 `@pi-extensions/command-kit` 定义：`command(pi, name, { summary, flags, params, rest, subs, run })`，子命令用 `sub({ ... })` 包。不要手写参数解析、用法文本或 `getArgumentCompletions`，写法见 `packages/command-kit/README.md`。
- 所有命令对用户是同一套规则：不带参数执行默认动作；`help` / `--help` / `-h` 显示帮助；子命令是单词，选项以 `--` 开头，自由文本放最后；写错了报"原因 + Usage"。完整说明在根 README 的「命令规范」，扩展 README 只写具体形式。
- `test/command-contract.test.ts` 加载全部扩展核对以上规则与 `/` 菜单格式；绕开 kit 的命令会让它失败。

## 测试

- vitest 自动发现 `extensions/*/test/**/*.test.ts`、`packages/*/test/**/*.test.ts` 与 `test/**/*.test.ts`，文件名与源码模块同名（`parser.ts` -> `parser.test.ts`）。
- 用假的 `pi`、TUI 和模型驱动（如 `codex-tools/test/fake-host.ts`），不联网、不需密钥；未设覆盖率门槛。

## 提交与 PR

- Conventional Commits，英文主题行，scope 用扩展名：`feat(codex-tools): ...`、`fix: ...`、`refactor(batch-runner): ...`、`test(schedule-prompt): ...`；正文写动机与行为变化，不复述 diff。
- 克隆后启用钩子：`git config core.hooksPath .githooks`。
- 无 PR 模板：写明动机与验证方式，有关联 issue 则带编号。CI 在 Linux / Windows / macOS × Node 22 / 24 / 26 上跑 `npm run check` 与打包，必须全绿。
- 工具或命令增删改名、命令的参数形式变化时，同步更新 `scripts/lib/bundle-surface.mjs` 的 `EXPECTED`（仅增删改名）与扩展 README 的用法。

## 依赖与新增扩展

- pi 提供的包（`@earendil-works/pi-*`、`typebox`）写 `peerDependencies`（范围 `*`），不写 `dependencies`；运行时依赖用精确版本写 `dependencies`，不得含原生二进制或限定 `os` / `cpu`。本仓库自己的 `packages/` 也是精确版本的 `dependencies`，版本须等于该包 `package.json` 的版本（`npm run pack` 与 `test/command-contract.test.ts` 都会核对）。
- 新扩展须在 `EXPECTED` 登记工具与命令，否则 `npm test` 与 `npm run pack` 失败；带命令的扩展要声明 `@pi-extensions/command-kit`。
- `package-lock.json` 只靠 `npm install` 更新（CI 用 `npm ci`）；`*.progress.json*`、`*.report.md` 等本地状态已 gitignore。
- pi 源代码位于：`~/repos/pi` 下，仅考虑适配最新的稳定版本的 pi。
