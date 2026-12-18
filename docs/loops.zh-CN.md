# 编写和检查循环任务

第一次使用时，先[运行第一个 loop](../README.zh-CN.md#第一个-loop)。下面的命令都在项目的 pi 会话中输入。循环任务每次使用新的子会话，笔记让下一次运行知道哪些内容已经检查过。

## 跟踪公开 API 的变化

```text
/cron add --stateful --name main-watch "0 9 * * *" 读取 main 上自上次记录以来的提交，只报告影响公开 API 的改动，并把最新提交记入笔记。
```

这里笔记保存的是提交号。如果要检查遗漏了哪段历史，用 `/cron state main-watch` 查看上次记下的位置。
每次运行都会收到上次的短笔记，保存下一次要用的笔记也无需审批。没有列出长笔记时，任务会收到提示，无需查找目录。
循环任务默认可以操作自己的长笔记。用 `head`、`tail`、`wc -l` 读取笔记或用重定向写入笔记，无需审批。
任务会根据可用工具收到读写提示。短笔记仍通过 `<loop-state>` 保存。
递归强制删除、访问其他任务的笔记或 pi-loops 的其他私有文件仍受限制。
详见[笔记规则](loops.md#a-loops-notes)。

跟踪依赖漏洞时，可以用已报告的公告 ID 去重：

```text
/cron add --stateful --name deps "0 8 * * 1" 运行 npm audit，只报告笔记中没有的公告 ID，并把新报告的 ID 记入笔记。
```

## 给测试结果加一道复核

```text
/cron add --verify --name ci every 30m 运行测试，只报告与笔记相比结果发生变化的测试。
```

`--verify` 会启用循环笔记，并让第二个子代理核查发现。用 `/cron trace ci 1 checker` 查看最近一次复核记录。复核失败或超时时，报告仍会进入收件箱，并标为未经验证。详见[复核规则](loops.md#makerchecker---verify)。

## 检查或暂停一个任务

| 想知道什么 | 在 pi 里输入 |
| --- | --- |
| 当前项目有哪些任务，何时再跑 | `/cron` |
| 上一次是否成功，有几条发现 | `/cron runs main-watch` |
| 模型读了什么、调用了哪些工具 | `/cron trace main-watch` |
| 下一次会读到哪些笔记 | `/cron state main-watch` |
| 本项目有哪些新发现和待决定事项 | `/inbox` |
| 暂停这个任务，保留笔记 | `/cron disable main-watch` |
| 查看今天的自动化花费 | `/cron cost` |

报告不符合预期时，先查运行记录，再看那一次的笔记和对话。要改时间或提示，用 `/cron set` 更新原任务，这样能保留任务 ID 和笔记。[编辑任务](loops.md#changing-a-job-in-place) · [排查缺失的发现](troubleshooting.md#a-loop-finished-without-the-expected-finding)

## 在 pi 中处理收件箱

输入 `/inbox` 查看本项目的发现。按当前列表中的编号选择条目，也可以使用它的 ID。

| 你要做什么 | 命令与结果 |
| --- | --- |
| 跟进一条普通报告 | `/inbox claim <n>` 请 pi 继续处理这条发现。 |
| 答复一个待决定事项 | `/inbox claim <n>` 表示同意。如果是工具审批，这次同意只授权卡片上显示的那一次调用。 |
| 拒绝或忽略 | `/inbox dismiss <n> [理由]` 关闭该条目。对于循环报告，下一次运行会看到你填写的理由。 |
| 收回尚未开始的答复 | 用 `/inbox cancel` 查看答复，再用 `/inbox cancel <id>` 撤回等待中的那一条。 |

从 shell 运行 `pi-loops inbox claim` 只把条目标为已认领，后续操作由调用方完成。[命令行收件箱](cli.md#inbox)

## 选择运行时间

| 需求 | 写法 |
| --- | --- |
| 本机时间每天早上九点 | `"0 9 * * *"` 或 `daily` |
| 每隔半小时 | `every 30m` |
| 45 分钟后提醒一次 | `/cron add in 45m 提醒我查看发布结果` |

cron 表达式按机器的本地时区匹配。夏令时向前跳过的时刻不会匹配，回拨后重复出现的时刻可以匹配两次。需要按绝对时刻运行一次时，使用 `at` 并在时间中写明时区偏移。[时区与夏令时](loops.md#time-and-which-clock-it-is)

## 使用现成的任务

在 pi 里输入 `/recipe list` 查看随包提供的任务组合。例如，`/recipe show daily-digest` 可以先查看它会做什么，`/recipe add daily-digest` 才开始安装。安装后可以编辑项目里的操作说明。[安装和更新 recipe](recipes.md)

按条件运行的任务见[触发规则和通知](integrations.zh-CN.md)。从 shell 或其他程序处理发现，见[命令行收件箱](cli.md#inbox)。
