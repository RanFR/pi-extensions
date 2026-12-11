# 仓库指南

[pi](https://github.com/earendil-works/pi) 扩展合集：npm workspaces 单仓，一个扩展一个目录，统一检查并打成离线包。

## 项目结构

- `extensions/<name>/`：一个扩展一个 workspace，含 `package.json`（声明 `"pi": { "extensions": ["./src/index.ts"] }`）、`src/index.ts`（默认导出 `function (pi: ExtensionAPI)`）、`test/`、`README.md`；移植来的代码另附 `LICENSE` / `NOTICE`。`.ts` 只放在 `src/` 和 `test/` 里。
- `test/`：仓库级测试，覆盖 `pack` / `link` 脚本、`.gitignore` 与跨扩展约定。
- `scripts/`：带 `// @ts-check` 的 `.mjs`：`link.mjs`、`pack.mjs`、`verify-bundle.mjs`。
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

- prettier：Tab 缩进、双引号、`printWidth: 150`、LF 换行；YAML 用 2 空格。lint 用 biome，显式 `any` 为 error（测试除外）。
- `tsc` 开启 `strict` 与 `erasableSyntaxOnly`：不用 `enum`、参数属性、`namespace`；未使用的局部变量会让 `npm run typecheck` 失败。
- 相对导入带 `.ts` 后缀：`import { RESPONSE_LANGUAGE } from "../language.ts";`。
- 命名：函数与变量 `camelCase`，类型 `PascalCase`，常量 `UPPER_SNAKE_CASE`，多词文件 `kebab-case`（`cron-widget.ts`）。
- 注释、命令描述与通知用英文，README 用中文。
- 路径只用 `fileURLToPath(new URL(...))` 取，不读 `URL.pathname`；只给有使用方的符号加 `export`。

## 测试

- vitest 自动发现 `extensions/*/test/**/*.test.ts` 与 `test/**/*.test.ts`，文件名与源码模块同名（`parser.ts` -> `parser.test.ts`）。
- 用假的 `pi`、TUI 和模型驱动（如 `codex-tools/test/fake-host.ts`），不联网、不需密钥；未设覆盖率门槛。

## 提交与 PR

- Conventional Commits，英文主题行，scope 用扩展名：`feat(codex-tools): ...`、`fix: ...`、`refactor(batch-runner): ...`、`test(schedule-prompt): ...`；正文写动机与行为变化，不复述 diff。
- 克隆后启用钩子：`git config core.hooksPath .githooks`。
- 无 PR 模板：写明动机与验证方式，有关联 issue 则带编号。CI 在 Linux / Windows / macOS × Node 22 / 24 / 26 上跑 `npm run check` 与打包，必须全绿。
- 工具或命令增删改名时，同步更新 `scripts/verify-bundle.mjs` 的 `EXPECTED` 与扩展 README。

## 依赖与新增扩展

- pi 提供的包（`@earendil-works/pi-*`、`typebox`）写 `peerDependencies`（范围 `*`），不写 `dependencies`；运行时依赖用精确版本写 `dependencies`，不得含原生二进制或限定 `os` / `cpu`。
- 新扩展须在 `EXPECTED` 登记工具与命令，否则 `npm run pack` 失败。
- `package-lock.json` 只靠 `npm install` 更新（CI 用 `npm ci`）；`*.progress.json*`、`*.report.md` 等本地状态已 gitignore。
- pi 源代码位于：`~/repos/pi` 下，仅考虑适配最新的稳定版本的 pi。
