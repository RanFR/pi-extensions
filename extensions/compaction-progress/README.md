# compaction-progress

在 footer 用一行显示上下文压缩（compaction）的进度。pi 自带的提示只有一个转圈和一句固定文案，摘要写多久它就转多久，在慢模型上可能是几个小时。这个扩展在 footer 里多放一行：已经用了多久、处在哪个阶段，可选再显示模型已经写了多少、写得多快。

## 行为

- **只占 footer 一行**：写在扩展状态那一行，和其它扩展的状态并排，pi 自己的压缩转圈仍在原处。终端界面里每秒刷新一次已用时。
- **observe（默认）**：摘要仍由 pi 自己调用，扩展只听周围的事件——何时开始、请求何时发出、如何结束。显示：已用时、触发方式（`manual` / `auto` / `overflow`）、阶段、压缩前的上下文大小。pi 不把摘要请求的重试告诉扩展，所以这一行在 observe 模式下看不出重试。
- **detailed**：摘要改由扩展调用，经 pi 自己的 `compact()` 和模型注册表发出，途中旁路监听流。这一行额外显示：正在思考还是在写摘要、已生成的字符数、最近 30 秒的速度、超过 1 分钟没有数据时的提示、重试倒计时；`/compact-progress` 的报告里另有首个输出等了多久。
- **没有百分比**：摘要会有多长，要等模型写完才知道。这一行回答的是四件事：还活着吗（有没有新输出）、多快、时间花在哪（等模型 / 思考 / 写摘要 / 等重试）、重来了几次。
- **结束**：最后一行写明结果（`done in …` / `failed after … · 原因` / `cancelled after …`），保留 15 秒后清掉。
- **回退**：detailed 模式下扩展的调用失败、模型什么都没写、或被取消时，压缩交还给 pi 自己的调用，这一行按 observe 的方式继续；原因记在 `/compact-progress` 的报告里。
- **RPC 模式**只在阶段变化时写状态（每次 `setStatus` 都是一条消息）；print / JSON 模式不显示，但 detailed 的调用照常进行。
- 手动 `/compact`、阈值触发的自动压缩、上下文溢出后的恢复压缩都覆盖。`/tree` 的分支摘要不在范围内。

## 这一行的样子

```
compaction 0s · auto · 86.3k tok
compaction 12m34s · auto · waiting for the model · 86.3k tok
compaction 2h03m · auto · step 1/2 · thinking · 1,204 ch · 6.3 ch/s
compaction 2h10m · auto · step 2/2 · writing the summary · 1,842 ch · 6.1 ch/s · no data for 1m20s (timeout 5m)
compaction 2h14m · auto · retry 2/3 in 4s · 503 Service Unavailable
compaction 2h20m · auto · waiting for the model · 86.3k tok · attempt 2
compaction done in 2h21m · 86.3k tok → summary 2,081 ch · 530 tok out
```

前两行是 observe 模式会出现的全部形态；从第三行起只有 detailed 模式有。`step n/2` 表示切点把一轮对话拆开了，摘要是两次串行请求；`attempt 2` 表示当前等待的是重试后的请求。

## detailed 模式与 pi 默认调用的差异

摘要本身由 pi 公开导出的 `compact()` 生成：提示词、切点、拆分一轮的两次请求、文件列表都和 pi 自己调用时一样。不同的是谁提供流，以及 pi 在自己的调用周围做、而扩展做不到的那几件事：

- **文件列表由扩展接力**。pi 会把上一次摘要的 `<read-files>` / `<modified-files>` 并进下一次摘要，但上一轮是扩展产出的（会话条目上 `fromHook: true`）时不并。扩展在调用前自己并进去，所以连续几轮 detailed 的文件列表是累积的。**切回 observe 之后的那一轮不会继承 detailed 轮次的文件列表**——这是 pi 对扩展产出摘要的既有规则。
- 摘要请求不经过 `before_provider_headers`：其它扩展靠它注入的追踪头，在 detailed 模式的摘要请求上不存在。
- 请求上没有 pi 的客户端身份标识，也没有 `websocketConnectTimeoutMs`。
- 虚拟模型的 thinking 级别取会话当前的，而不是 pi 路由后得到的。

重试策略、provider 层的重试次数与延迟、空闲超时都按 settings.json 复刻，`test/parity.test.ts` 用 pi 自己的 `SettingsManager` 核对，pi 改默认值时测试会失败。

## 两个可选的加速项

都默认关闭，对压缩慢的原因是推断而非诊断，先用 observe 模式跑一次、看 `/compact-progress` 的报告再决定。

- **`thinking off`**：pi 默认让摘要请求带上会话的 thinking 级别，推理模型在慢卡上光思考就可能花掉大部分时间。关闭后摘要不带 thinking，只在 detailed 模式生效。
- **`warming stop`**：压缩进行期间不让 cache 预热的刷新请求发出去，避免它和摘要抢同一个模型。两种模式都生效；已经在途的刷新不会被中断。

## 命令 `/compact-progress`

```
/compact-progress                 当前或上一次压缩的报告，以及生效的配置
/compact-progress mode observe    只显示时间和阶段（默认）
/compact-progress mode detailed   同时显示模型已写的内容和速度
/compact-progress thinking off    摘要不带 thinking（detailed 模式）
/compact-progress thinking on     恢复
/compact-progress warming stop    压缩期间暂停 cache 预热
/compact-progress warming allow   恢复
/compact-progress help            显示完整帮助（--help、-h 同样可用）
```

参数、帮助（`help` / `--help` / `-h`）与 Tab 补全遵循仓库统一的[命令规范](../../README.md#命令规范)。

- 子命令改的是进程内的覆盖值：`/new`、`/resume`、`/fork` 之后仍然有效，pi 退出或 `/reload` 后恢复为 settings.json 的值。报告里会标出哪一项是 `set by /compact-progress`。
- `mode` 对下一次压缩生效；正在进行的压缩按它开始时的模式走完。

## 配置（settings.json）

```json
{
	"compactionProgress": {
		"mode": "observe",
		"summaryThinking": true,
		"stopWarming": false
	}
}
```

| 字段              | 默认      | 说明                                                             |
| ----------------- | --------- | ---------------------------------------------------------------- |
| `mode`            | `observe` | `observe` 或 `detailed`，其它值按 `observe`                      |
| `summaryThinking` | `true`    | 摘要是否带会话的 thinking 级别；`false` 只在 `detailed` 模式生效 |
| `stopWarming`     | `false`   | 压缩期间是否暂停 cache 预热                                      |

字段缺失或类型不对时取默认值；全局与项目 settings 的合并规则同 pi 的其它设置。

## 压缩为什么可能要几个小时

从 pi 的源码看，一次压缩是一到两次普通的模型请求，时间可能花在这几处（都没有实测，报告会告诉你）：

- **思考**：见上面的 `thinking off`。
- **重试从头来**：流中断后 pi 整个重发摘要请求，默认最多 3 次（`retry.maxRetries`、`retry.baseDelayMs`）。内置界面只闪一下 `Retrying (n/m)`；这里会显示 `retry n/m in Xs · 原因` 和之后的 `attempt n`。
- **空闲超时**：模型 `httpIdleTimeoutMs`（默认 5 分钟）内不吐任何字节，请求被判死再重试。detailed 模式下超过 1 分钟没数据就提示 `no data for Xm (timeout 5m)`，能看出是不是在等这个超时。
- **输入规模**：`compaction.keepRecentTokens`（默认 20000）决定留多少、摘要多少；一轮对话本身就超过这个数时会被拆成两次串行请求。
- **别的东西在抢模型**：见上面的 `warming stop`。

## 文件

```
src/index.ts      入口：事件接线、footer 的显示与清理、cache 预热、命令
src/monitor.ts    状态机与一行文本：阶段、计时、字符数与速度、报告
src/tap.ts        流的旁路：转发 provider 的事件并计数
src/takeover.ts   detailed 模式：调用 pi 的 compact()，对齐重试与超时，合并文件列表，失败回退
src/settings.ts   settings.json 的 compactionProgress 块与命令的进程内覆盖
test/             单元测试：规则、流、与 pi 默认结果等价、与 pi 默认值对齐、接线
```
