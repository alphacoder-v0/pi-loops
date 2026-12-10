# pi-loops guides

To schedule a loop and see its first finding, follow [Your first loop](../README.md#your-first-loop).

For Chinese instructions, see [编写和检查循环任务](loops.zh-CN.md) and [用条件和外部事件触发任务](integrations.zh-CN.md).

## Set up automation

| What do you want pi to do? | Start here |
| --- | --- |
| Send a prompt on a schedule | [Plain cron jobs](loops.md#plain-cron-jobs) |
| Remember what changed between runs and report findings | [Stateful loops](loops.md#stateful-loops) and [examples for commits, dependencies, and CI](loop-examples.md) |
| Run when a condition changes | [Trigger rules](triggers.md#rules) |
| Check an MCP connection and notification | [Run the heartbeat example](../examples/README.md) |
| Connect your own MCP server | [Choose a configuration file](mcp.md#configuration) and [set how notifications are handled](mcp.md#notifications--triggers) |
| Run a hook when a loop starts or ends | [Hook events and where they fire](hooks.md#exactly-when-hooks-fire) |
| Keep a conversation working until it meets a stop condition | [Goals and their limits](goal.md#what-bounds-it) |
| Install a set of loops and playbooks for a project | [Packaged recipes](recipes.md) |

## Operate and troubleshoot

- To handle a finding, [read and answer in the browser](loops.md#read-and-answer-in-the-browser) or [use the inbox in pi](loops.md#list-and-answer-in-pi).
- Look up a [slash command for a pi conversation](commands.md), [choose a launcher command](cli.md#open-a-conversation), or find a [shell command](cli.md). Shell scripts can [claim a finding](cli.md#inbox) and handle it themselves.
- [Export or import a session](session-archive.md) to move a conversation and its automation.
- Look up [configuration files and settings](configuration.md) or [set a daily budget](loops.md#what-it-costs-and-capping-it).
- If a job misses a run or the inbox stays empty, [check the job and its run history](troubleshooting.md#jobs-and-findings). For other failures, [find the symptom](troubleshooting.md).

## Integrate or understand pi-loops

- [Write a recipe](recipes.md#writing-a-recipe), starting with the [local recipe tutorial](recipes.md#try-a-local-recipe), or [use pi-loops from another program](downstream.md). The [public contract](../CONTRACT.md) defines what an integration can depend on.
- Read how [a process holds a conversation's lease](design.md#1-jobs-rules-and-conversation-leases) and [a window or the background process delivers queued work](design.md#2-work-in-a-window-and-in-the-background). The [design decisions](design.md) explain the trade-offs. See [browser behaviour](web-ui-parity.md) for the actions the page supports.
- Contributors run the [regression-aware quality gate](agents/quality-gates.md) before finishing a code change.
