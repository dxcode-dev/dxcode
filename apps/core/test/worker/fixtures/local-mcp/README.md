# Local MCP

An example dx plugin that runs MCP servers that only work on a machine, such as an `npx` or `uvx` package or a single binary, on a plugin Orb of its own that keeps running.

- **Configured where MCP servers live.** Install it for a workspace (or for yourself), then open Settings → Integrations & MCP at the same scope. Add MCP Server offers Run on Local MCP, and its presets (Grafana, Memory) show under Suggested. Each server takes a name, a command, arguments, environment values, and secrets. It lists with the other MCP servers, marked Runs on Local MCP, and is edited, turned off, and deleted there.
- **No address or token to copy.** dx gives each server an address under the plugin's `service.http` URL and a bearer token it keeps itself. Tools are discovered and approved as for any MCP server, and agents call them through Code.
- **Secrets stay names.** A server reads a secret through a `VARIABLE=SECRET` line, where `SECRET` is one the manifest lists in `permissions.secrets` (`GRAFANA_SERVICE_ACCOUNT_TOKEN`, `LOCAL_MCP_SECRET_1` to `8`). Set the value in Secrets & Env Vars at the install's scope.
- **The program.** `service/main.mjs` gets the server list from dx at start (`GET /mcp/servers`) and after every change (`POST /mcp/servers`). It starts each enabled server with `service/mcp-process.mjs`, restarts it when its command, environment, or secrets change, and stops it when it is turned off or deleted. A request to `/mcp/<server id>` on its address goes to that server's process.
- **Status page.** Open Local MCP from Plugins to see each server's state, recent log lines, and tools.

`$LOCAL_MCP_BIN` (on the `PATH`) and `$LOCAL_MCP_DATA` (the server's own folder) are set for install commands and servers.

Install it from Settings → Plugins → Import with a ZIP of this folder.
