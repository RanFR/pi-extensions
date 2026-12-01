# shell-timeout

钩子扩展：通过 `tool_call` 事件给内置 `bash` / `powershell` 工具的 `timeout` 设定默认值与上限，防止模型发起的命令无限挂起。

- 模型未传 `timeout` 或传入非正数 → 使用默认 **300 s**
- 传入值超过上限 **600 s** → 钳制到 600 s
- 只改写内置 shell 工具的调用，其它工具原样放行

`tool_call` 在工具执行前触发，因此就地修改 `event.input.timeout` 对模型透明，无需改动工具本身。不注册任何工具或命令。
