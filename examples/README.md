# Examples

## mcp-notify-server.mjs — an MCP server that pushes into pi-loops

This dependency-free Node server registers the `demo_status` tool and pushes a
`notifications/pi/demo/heartbeat` event every 10 seconds. Each push has a unique
`_meta.pi_dedup_key` and a readable `_meta.pi_summary`.

From the repository root, start pi with a temporary loops directory so the example does not replace
your user settings:

```sh
demo_dir=$(mktemp -d)
cp examples/mcp.toml "$demo_dir/mcp.toml"
PI_LOOPS_DIR="$demo_dir" PI_LOOPS_HOST=off pi --no-extensions -e .
```

Run pi from the checkout root because the example starts the server by relative path.
`PI_LOOPS_HOST=off` keeps this session from starting a background process.

1. In pi, enter `/triggers sources`. Find the `mcp:notify-demo` entry. It should show `connected` and the tool `demo_status`.
2. Wait at least ten seconds after connection, then enter `/triggers sources` again. A timestamp in `last_event` shows that pi received a notification. No rule or model call is needed for this check.
3. Exit pi to stop the example server.

If the server stays disconnected, check its [connection diagnostics](../docs/troubleshooting.md#an-mcp-server-shows-disconnected-or-auth_failed).
To use it outside the demo, merge its `[[server]]` block into your [MCP configuration](../docs/mcp.md#configuration)
and use the absolute path to `mcp-notify-server.mjs`. Then [choose how to handle notifications](../docs/mcp.md#notifications--triggers).

## version-watch — a local recipe

See the [recipe authoring tutorial](../docs/recipes.md#try-a-local-recipe) to copy this two-file
recipe, preview it, and create its scheduled job from pi.
