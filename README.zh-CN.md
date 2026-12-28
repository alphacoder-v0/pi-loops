# pi-loops

[English](README.md) · 中文

给 [pi](https://github.com/earendil-works/pi) 安排定时任务。带笔记的循环任务（loop）记得上次查到哪里，把新发现放进项目收件箱；普通定时任务则把提示发回创建它的会话。

[安装](#上手) · [运行第一个 loop](#第一个-loop) · [更多任务示例](docs/loops.zh-CN.md) · [排查问题](docs/troubleshooting.md)

![pi 会话旁的项目收件箱，里面有一个待决定事项和两份报告](docs/screenshot.png)

## 上手

需要 PATH 中的 Node ≥ 22.6、pi ≥ 0.84.3 和可用的模型服务。先打开 pi 发一条消息，确认能收到回复。在终端安装扩展：

```bash
pi install npm:@alphacoder-v0/pi-loops
```

在项目目录重新打开交互式 pi 会话，就能使用斜杠命令。扩展也会尝试把 `pi-loops` 启动器放到 PATH。如果终端找不到它，参阅[启动器安装说明](docs/cli.md#getting-the-command-onto-your-path)。从源码试用时，在仓库里运行 `pi -e .` 即可。加载两份扩展会导致工具重名。

## 第一个 loop

在项目的 `TODO.md` 中加一项，例如 `- [ ] 核对发布说明`。在 pi 会话里逐条输入：

```text
/cron add --stateful --name todo-watch "0 9 * * *" 读取 TODO.md，报告笔记中还没有的未勾选事项，并把这些事项记入笔记。
/cron run todo-watch
```

这个任务按本机时间每天 09:00 运行。第二条命令让它现在就跑一次。结束后，用 `/cron runs todo-watch` 查看运行记录，`/cron state todo-watch` 查看笔记，`/inbox` 查看新发现。文件不变时再运行一次，预期它能从笔记里认出同一事项，不再重复报告。结果不符合预期时，可以[查看这次运行的对话记录](docs/troubleshooting.md#a-loop-finished-without-the-expected-finding)。

在 pi 里运行 `/pi-loops web` 打开浏览器，然后到项目收件箱的 **News** 中阅读报告。
在报告卡片上选择 **Ask pi to investigate** 让 pi 跟进，或选择 **Dismiss…** 填写忽略原因。
需要你决定的问题和工具审批列在 **Needs you**。
在 pi 会话中也可以[跟进、拒绝或撤回答复](docs/loops.zh-CN.md#在-pi-中处理收件箱)。
连续失败显示在任务状态中。循环和触发器检查默认没有运行时限。要暂停示例，在 pi 里输入 `/cron disable todo-watch`。

循环任务用 `head`、`tail`、`wc -l` 读取[自己的长笔记](docs/loops.md#a-loops-notes)时无需审批。
危险命令和其他任务的笔记仍受保护。如果 `/cron runs` 显示 `delivery pending`，
pi-loops 会用已保存的结果[自动重试](docs/loops.md#if-a-run-stops-or-cannot-save-its-result)，
不会再次调用模型。如需降级，请先等结果送达。

## 打开会话

| 想做什么 | 在哪里操作 |
| --- | --- |
| 新开或继续会话 | 在本地终端输入 `pi-loops` 打开浏览器。用 `pi-loops --continue` 继续本目录最近的会话。[终端、SSH 和脚本用法](docs/cli.md#open-a-conversation) |
| 在浏览器打开当前会话 | 在 pi 里输入 `/pi-loops web`，打开它给出的一次性登录链接。 |
| 让手机访问 | 从已登录的浏览器[配对新设备](docs/cli.md#from-a-phone)。 |
| 关闭窗口后检查任务 | 在终端运行 `pi-loops status` 查看后台状态。在 pi 里用 `/cron cost` 查看今日开销。[设置每日预算](docs/loops.md#what-it-costs-and-capping-it) |

在 **Loops → Automation queue** 或 `/cron queue` 里查看正在运行和等待的自动化任务。
循环已在等待时点 **Run**，会保留原来的位置，完成后在当前对话收到一张结果卡。连点也只执行一次。
用 `/cron queue cancel <run_id>` 取消一次等待，或者点 **Stop this run** 停止本次后台运行。
顶部的消息队列只属于当前会话，清空它不会取消自动化任务。
使用同一个 `PI_LOOPS_DIR` 的进程[共享并发上限](docs/configuration.md#queue-max_active_runs)。
默认一次只运行一个自动化任务。需要并行执行时，在 `config.toml` 的 `[queue]` 下设置 `max_active_runs`。
配置 `[queue]` 后，有状态循环在运行期间多次到期，也只会再排队一次。
未配置时仍会跳过并计数。

## 升级

用 `pi-loops upgrade --check` 检查新版本，`pi-loops upgrade` 安装。后台如何切换版本、正在运行的任务何时结束，见[升级指南](docs/cli.md#upgrading)。

**升级到 0.30.0 后，请先重启已打开的 pi 窗口。** 这些窗口仍在使用旧版扩展。

- 要为已安装的内置配方补上新技能，请在 pi 中运行
  [`/recipe update <配方名>`](docs/recipes.md#editing-updating-removing)，再在已信任的项目里新开会话。
  更新配方会保留现有任务的提示词。
- 如果有状态的周期循环还在调用 `wake_me`，请删去这条调用指令。
  在提示词开头写上 [`/skill:loop-follow-up`](docs/loops.md#a-loop-wakes-itself)，再说明何时复查、检查什么。
  指定日期时要写明 UTC 偏移量或 `Z`。循环需要有 Bash 权限，且能在 PATH 中找到同版本的 `pi-loops`。

## 卸载

从 npm 安装时，依次在终端执行：

```bash
pi-loops stop
pi-loops uninstall-launcher
pi remove npm:@alphacoder-v0/pi-loops
```

如果用 `--dir` 自选了启动器目录，卸载启动器时指定同一目录。从 Git 或本地目录安装时，给 `pi remove` 传入对应的安装来源。卸载后数据仍保存在 `~/.pi/agent/loops/`。要退回 0.22.8，请先阅读[旧版任务文件的恢复步骤](docs/cli.md#return-to-0228)。

## 文档

| 任务 | 从这里开始 |
| --- | --- |
| 编写循环、检查运行或选用现成任务 | [循环任务示例与会话内命令](docs/loops.zh-CN.md) |
| 把自己的检查步骤做成定时任务 | [用两个文件编写本地配方](docs/recipes.md#try-a-local-recipe) |
| 在条件满足或收到通知时工作 | [触发规则、MCP 通知和 hooks](docs/integrations.zh-CN.md)，或[在本机接收一条示例通知](examples/README.md) |
| 查看配置、花费和本地数据 | [配置与文件](docs/configuration.md)、[每日预算](docs/loops.md#what-it-costs-and-capping-it) |
| 诊断任务漏跑、收不到报告或浏览器无法连接 | [按症状排查](docs/troubleshooting.md) |
| 理解关闭窗口后的运行方式 | [窗口和后台进程如何分工](docs/design.md#2-work-in-a-window-and-in-the-background) |
| 修改 pi-loops | [贡献者指南](https://github.com/alphacoder-v0/pi-loops/blob/main/AGENTS.md) |

更多用法见[指南索引](docs/README.md)，版本变化见[变更记录](CHANGELOG.md)。

## 迁移会话

在 pi 中运行 `/session-export`，把会话、任务、规则和循环笔记导出到一个 `.pisession` 文件。在目标项目中运行 `/session-import <path>` 导入。导入时可以选择是否重新启用原有的自动化；若要让任务保持停用，使用 `--activate-triggers=off`。可用 `pi-loops inspect <path>` 在导入前检查归档。详见[会话归档](docs/session-archive.md)。

## 致谢

灵感与重写来源：[pie](https://github.com/c4pt0r/pie)。

## 许可

MIT
