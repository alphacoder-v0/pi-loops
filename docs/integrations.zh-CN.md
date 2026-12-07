# 用条件和外部事件触发任务

| 什么时候需要运行？ | 选择 |
| --- | --- |
| 文件出现，或项目满足某个条件 | 触发规则 |
| MCP 服务器发来通知 | 配置 MCP 通知源，用规则处理通知 |
| 工具调用、会话轮次或自动化运行结束 | 生命周期 hook |

## 文件出现时运行一次

在项目里的 pi 会话中输入：

```text
/new-trigger when ~/build.done exists, run cargo test and show me the result
/triggers rules
```

第二条命令列出本项目的规则。默认匹配一次后停用。如果要立即检查，输入 `/triggers run <id>`，把 `<id>` 换成列表里的规则 ID。用 `/triggers audit` 查看检查和执行记录。轮询间隔由 `[triggers] poll_interval_secs` 控制；只等待文件出现的规则可以先检查路径，省去无变化时的模型调用。[规则与检查条件](triggers.md#rules)

## 收到 MCP 通知时运行

在用户级 `~/.pi/agent/loops/mcp.toml` 配置服务器。已获 pi 信任的项目也可以使用 `.pi/mcp.toml`。在 pi 中输入 `/triggers sources`，检查连接状态和最近的错误。要在本机走通一次通知到规则的完整过程，可使用[仓库附带的示例服务器](../examples/README.md)。

对自定义通知，发送方需要提供 `_meta.pi_dedup_key`。缺少这个字段时，`/triggers sources` 会记录丢弃原因。服务器也可以向 pi 提供工具；连接配置、凭据来源和工具重名时的规则见 [MCP 配置](mcp.md#configuration)。

## 工具调用结束时写一条日志

将以下片段加入用户级 `~/.pi/agent/loops/hooks.toml`。在 pi 中调用一次 bash 工具后，到当前进程的 `logs/pi-<pid>.log` 查看 hook 输出。后台进程的输出写到 `host.log`。

```toml
[[hook]]
event = "tool_end"
tool = "bash"
command = 'echo "$PI_TOOL_NAME error=$PI_TOOL_IS_ERROR"'
```

要检查加载了哪些 hook，在 pi 中输入 `/triggers hooks`。项目级 hook 还需要开启项目 hook 并取得 pi 的项目信任。可用事件、配置路径和调用顺序见[生命周期 hooks](hooks.md)。
