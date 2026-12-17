# @pi-extensions/common

多个扩展都需要的零碎函数放在一个地方。它们曾从一个扩展抄到另一个扩展，抄着抄着就不一样了：同一段时间有过四种写法，`httpIdleTimeoutMs` 的解析有三份，其中两份对非法值的处理还不相同。

## 内容

| 模块             | 导出                                                                                                                                   | 约定                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format.ts`      | `formatDuration(ms)`                                                                                                                   | `45s` / `12m34s` / `2h03m` / `1d02h`：整秒、向下取整，从第一个不为 0 的单位写起。非有限或负数按 `0s`；负时长要显示成什么（如 `-`）由调用方决定。 |
|                  | `oneLine(text)`、`firstLine(text)`                                                                                                     | 折叠空白并去两端；取第一行有内容的行，没有则 `""`。                                                                                              |
|                  | `truncate(text, max, ellipsis = "…")`                                                                                                  | 按字符截断到 `max`，省略号计入长度；按需在截断之后再补齐宽度。                                                                                   |
|                  | `formatInt(n)`、`formatTokens(n)`                                                                                                      | `2,081`；`999` / `86.3k` / `1.2M`。                                                                                                              |
| `time.ts`        | `sleep(ms)`、`pause(ms, signal)`                                                                                                       | 等待；`pause` 在 `signal` 中止时提前结束。计时器 `unref`，不会拖住 pi 退出。                                                                     |
| `error.ts`       | `messageOf(error)`                                                                                                                     | `Error` 取 `message`，其它值 `String()`。                                                                                                        |
| `git.ts`         | `ExecFn`、`READ_TIMEOUT_MS`、`UNQUOTED_PATHS`、`DIFF_FLAGS`                                                                            | 通过 `pi.exec` 调 git 的公共约定：`ExecFn` 是 `pi.exec` 的形状，测试里可以塞一个记录调用的替身。                                                 |
| `pi-defaults.ts` | `conversationTurn(settings)`、`Turn`、`PiSettings`、`NO_TIMEOUT_MS`、`PI_DEFAULT_THINKING_LEVEL`、`SPINNER_FRAMES`、`SPINNER_FRAME_MS` | pi 发送一轮对话所用的重试策略与请求超时，由 pi 自己的 `SettingsManager` 读取，默认值即 pi 的默认值。                                             |

## 跟进 pi 新版本

`pi-defaults.ts` 里手抄自 pi、pi 没有导出的东西，升级 pi 时要对照 `~/repos/pi`：

- `NO_TIMEOUT_MS`：空闲超时关闭时 pi 传给请求的超时值。compaction-progress 的 parity 测试拿它和 pi 实际发出的请求比对。
- `PI_DEFAULT_THINKING_LEVEL`：没有记录时 pi 新会话的思考等级。session-clear 的集成测试会起一个真实会话，pi 改了它测试就失败。
- `SPINNER_FRAMES` / `SPINNER_FRAME_MS`：pi-tui 的 loader 的帧与节奏，commit 的状态栏用它们。没有测试把关，靠眼睛。

`conversationTurn()` 本身不手抄任何默认值：重试与超时全部经 `SettingsManager.inMemory(settings)` 读取，pi 改默认值时这里自动跟着改。

## 依赖方式

扩展以精确版本写入 `dependencies`（与 `command-kit` 相同），版本须等于本包 `package.json` 的版本；`npm run pack` 与 `test/command-contract.test.ts` 都会核对。打包时随扩展进入离线包。
