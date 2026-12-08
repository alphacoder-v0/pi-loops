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

先用[仓库里的心跳示例](../examples/README.md)检查连接。在 pi 里输入 `/triggers sources`，找到 `mcp:notify-demo`。连接后等至少十秒，再查一次。`last_event` 显示时间就说明 pi 收到了通知。

要接入自己的服务器，在用户级 `~/.pi/agent/loops/mcp.toml` 或已获信任项目的 `.pi/mcp.toml` 中添加配置。自定义通知需要在 `params._meta.pi_dedup_key` 中提供字符串，pi-loops 才会处理它。接下来可以[用触发规则处理通知](triggers.md#rules)，或[将通知摘要直接发到会话](mcp.md#notifications--triggers)。服务器连接和凭据的配置见 [MCP 指南](mcp.md#configuration)。

## 工具调用结束时写一条日志

将以下片段加入用户级 `~/.pi/agent/loops/hooks.toml`。在 pi 中调用一次 bash 工具后，到当前进程的 `logs/pi-<pid>.log` 查看 hook 输出。后台进程的输出写到 `host.log`。

```toml
[[hook]]
event = "tool_end"
tool = "bash"
command = 'echo "$PI_TOOL_NAME error=$PI_TOOL_IS_ERROR"'
```

要检查加载了哪些 hook，在 pi 中输入 `/triggers hooks`。项目级 hook 还需要开启项目 hook 并取得 pi 的项目信任。可用事件、配置路径和调用顺序见[生命周期 hooks](hooks.md)。
