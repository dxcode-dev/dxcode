-- An MCP server a plugin's program runs (`service.mcp`): someone added it in
-- the MCP servers settings, and this holds how the program starts it (its
-- command, arguments, environment, secret names, and install command) as
-- JSON. NULL for every other server, including servers a plugin's manifest
-- declares. Such a row also has plugin_id set to the install that runs it.
ALTER TABLE mcp_server ADD COLUMN plugin_run_json TEXT
  CHECK (
    plugin_run_json IS NULL
      OR (json_valid(plugin_run_json) AND length(plugin_run_json) <= 65536)
  );
