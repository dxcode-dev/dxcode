import {
  CLAUDE_CODE_DX_CALL_LINE,
  CLAUDE_CODE_DX_CALL_PICKUP_SECONDS,
  CLAUDE_CODE_DX_CALL_STALE_SECONDS,
  CLAUDE_CODE_DX_CALL_WAIT_SECONDS,
} from "./dx-calls.js";
import {
  CLAUDE_CODE_HOOK_WAIT_SECONDS,
  CLAUDE_CODE_RESULT_HOOK_WAIT_SECONDS,
} from "./tool-gate.js";

/**
 * The dx tool bridge: the program between the Claude Code CLI and the run's
 * output chunks. Claude reads its input, and every answer from dx, from the
 * run's control pipe; the bridge writes both. It serves dx's tools to Claude
 * as an in-process ("SDK") MCP server over Claude Code's stream-json control
 * protocol, so Claude needs no separate MCP server
 * process:
 *
 * 1. It announces the server with `initialize` (`sdkMcpServers: ["dx"]`),
 *    then writes the run's input once Claude acknowledges.
 * 2. Claude sends each MCP message as a `control_request` of subtype
 *    `mcp_message`; the bridge answers `initialize` and `tools/list` itself
 *    and each `tools/call` with the result dx's own tool wrote: Flue runs
 *    the real tool when the call's segment reaches it, then writes
 *    `results/<tool_use id>.json`. Claude names the call's tool_use id in
 *    `_meta`, so no request needs matching by content. The bridge prints
 *    each call as a `dx_tool_call` line, so dx also sees the calls of
 *    subagents whose messages Claude never prints, and fails a call dx
 *    did not start, or stopped marking alive, within minutes (dx-calls.ts).
 * 3. Every other line of Claude's output passes through to the chunker
 *    unchanged; control traffic does not. After Claude's `result` the bridge
 *    closes the pipe, and Claude exits.
 *
 * The runner starts Claude with `CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1`, which
 * drops the `mcp__dx__` prefix for an SDK server's tools: Claude sees dx's
 * tools under the names dx's own loop uses. Each tool is listed with
 * `anthropic/alwaysLoad`, so Claude calls it without a tool search, except
 * the tools the agent tool catalog lists by name (`deferred` in the tools
 * file): those get `anthropic/alwaysLoad` false, Claude Code lists only
 * their names, and Claude loads one with ToolSearch before calling it.
 *
 * When dx rewrites the tools file mid-turn (a draft plugin loaded, reloaded,
 * or kept), the bridge lists the new tools and sends Claude Code
 * `notifications/tools/list_changed` as an `mcp_message` control request;
 * Claude Code then asks `tools/list` again. `plugin_tool`, a fixed dx tool,
 * reaches a new plugin tool before Claude Code refreshes.
 *
 * 4. When the run's directory holds `dx-hooks.json`, installed plugins
 *    gate tool calls: the bridge registers a PreToolUse hook, prints each of
 *    Claude's own tool calls as a `dx_hook` line for dx, and answers the
 *    hook with dx's decision from `hooks/<tool_use id>.json`, denying the
 *    call when none arrives in time (tool-gate.ts). When plugins observe
 *    tool results, it also registers a PostToolUse hook, prints each of
 *    Claude's own finished calls as a `dx_hook_result` line, and answers
 *    with `updatedToolOutput` when dx's `hooks/<tool_use id>.result.json`
 *    holds a replacement; with no answer in time Claude gets the tool's own
 *    output.
 *
 * Python's standard library only: it also runs where the local runtime's
 * namespace hides the developer's home-directory Node.js. Each call waits in
 * its own thread so other messages keep flowing.
 */
export const CLAUDE_CODE_TOOL_BRIDGE = `import json, os, sys, threading, time

tools_path, mcp_dir, input_path = sys.argv[1], sys.argv[2], sys.argv[3]
results = os.path.join(mcp_dir, "results")
hook_answers = os.path.join(mcp_dir, "hooks")
hooks_path = os.path.join(os.path.dirname(tools_path), "dx-hooks.json")
try:
    hooks_config = json.load(open(hooks_path)) if os.path.exists(hooks_path) else None
except ValueError:
    hooks_config = {}
if not isinstance(hooks_config, dict) and hooks_config is not None:
    hooks_config = {}
# An empty file, as older dx wrote, gates tool calls.
gate_tools = hooks_config is not None and hooks_config.get("toolCall", True) is not False
observe_results = hooks_config is not None and hooks_config.get("toolResult") is True
HOOK_SECONDS = ${CLAUDE_CODE_HOOK_WAIT_SECONDS}
RESULT_SECONDS = ${CLAUDE_CODE_RESULT_HOOK_WAIT_SECONDS}
def load_tools():
    loaded = json.load(open(tools_path))
    for tool in loaded:
        deferred = tool.pop("deferred", False) is True
        tool.setdefault("_meta", {})["anthropic/alwaysLoad"] = not deferred
    return loaded


tools = load_tools()
dx_tool_names = set(tool.get("name") for tool in tools)
to_claude = os.fdopen(4, "w")
lock = threading.Lock()
cancelled = set()
state = {"input": False, "closed": False, "tools": tools}
WAIT_SECONDS = ${CLAUDE_CODE_DX_CALL_WAIT_SECONDS}
PICKUP_SECONDS = ${CLAUDE_CODE_DX_CALL_PICKUP_SECONDS}
STALE_SECONDS = ${CLAUDE_CODE_DX_CALL_STALE_SECONDS}
INSTRUCTIONS = "Tools from dx, the harness running this session. They run in dx, and their results are shown in the dx thread."


def send(message):
    with lock:
        if state["closed"]:
            return
        try:
            to_claude.write(json.dumps(message) + "\\n")
            to_claude.flush()
        except (BrokenPipeError, ValueError):
            state["closed"] = True


def close():
    with lock:
        if not state["closed"]:
            state["closed"] = True
            try:
                to_claude.close()
            except OSError:
                pass


def write_input():
    if state["input"]:
        return
    state["input"] = True
    with open(input_path) as handle:
        for line in handle:
            if line.strip():
                send(json.loads(line))


def reply(request_id, response):
    send({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": response}})


def refuse(request_id, error):
    send({"type": "control_response", "response": {"subtype": "error", "request_id": request_id, "error": error}})


def mcp(request_id, message):
    reply(request_id, {"mcp_response": message})


def text_result(text, error=False):
    return {"content": [{"type": "text", "text": text}], "isError": error}


def wait_for(rpc_id, tool_use):
    path = os.path.join(results, tool_use + ".json")
    alive = os.path.join(results, tool_use + ".alive")
    started = last = time.monotonic()
    # The latest beat dx wrote, and when the bridge saw it change.
    beat, beat_at = None, started
    while True:
        if rpc_id in cancelled:
            return None
        if os.path.exists(path):
            try:
                with open(path) as handle:
                    return json.load(handle)
            except ValueError:
                pass  # dx is still writing it
        now = time.monotonic()
        if now - last > 10:
            beat_at = now  # the Orb slept: nothing could beat meanwhile
        last = now
        try:
            with open(alive) as handle:
                current = handle.read()
        except OSError:
            current = None
        if current and current != beat:
            beat, beat_at = current, now
        if now - started > WAIT_SECONDS:
            return text_result("dx did not finish this tool call in time.", True)
        if beat is None and now - beat_at > PICKUP_SECONDS:
            return text_result("dx did not start this tool call within %d seconds, so it did not run. Call it again." % PICKUP_SECONDS, True)
        if beat is not None and now - beat_at > STALE_SECONDS:
            return text_result("dx stopped working on this tool call before it finished, so its result is lost; it may have taken effect. Check before calling it again.", True)
        time.sleep(0.2)


def call(request_id, rpc_id, params):
    try:
        tool_use = str((params.get("_meta") or {}).get("claudecode/toolUseId", ""))
        if not tool_use.replace("_", "").replace("-", "").isalnum():
            result = text_result("dx received this call without its tool_use id.", True)
        else:
            # dx reads the call here: Claude prints no messages for a
            # subagent's own subagents, so their calls appear nowhere else.
            with lock:
                sys.stdout.write(json.dumps({"type": "${CLAUDE_CODE_DX_CALL_LINE}", "tool_use_id": tool_use, "tool_name": str(params.get("name", "")), "input": params.get("arguments") or {}}) + "\\n")
                sys.stdout.flush()
            result = wait_for(rpc_id, tool_use)
        if result is not None:
            mcp(request_id, {"jsonrpc": "2.0", "id": rpc_id, "result": result})
    except Exception as error:  # every call gets an answer
        mcp(request_id, {"jsonrpc": "2.0", "id": rpc_id, "result": text_result("dx could not return this tool call: %s" % error, True)})


def mcp_message(request_id, message):
    method, rpc_id = message.get("method"), message.get("id")
    params = message.get("params") or {}
    if method == "initialize":
        mcp(request_id, {"jsonrpc": "2.0", "id": rpc_id, "result": {
            "protocolVersion": params.get("protocolVersion", "2025-06-18"),
            "capabilities": {"tools": {"listChanged": True}},
            "serverInfo": {"name": "dx", "version": "1"},
            "instructions": INSTRUCTIONS}})
    elif method == "tools/list":
        mcp(request_id, {"jsonrpc": "2.0", "id": rpc_id, "result": {"tools": state["tools"]}})
    elif method == "tools/call":
        threading.Thread(target=call, args=(request_id, rpc_id, params), daemon=True).start()
    elif method == "notifications/cancelled":
        cancelled.add(params.get("requestId"))
        mcp(request_id, {"jsonrpc": "2.0", "result": {}})
    elif rpc_id is None:
        mcp(request_id, {"jsonrpc": "2.0", "result": {}})
    else:
        mcp(request_id, {"jsonrpc": "2.0", "id": rpc_id, "result": {}})


def watch_tools():
    # dx rewrites the tools file when the Thread's dx tools change mid-turn
    # (a draft plugin loaded or kept): list them again and tell Claude.
    global dx_tool_names
    try:
        seen = os.stat(tools_path).st_mtime_ns
    except OSError:
        seen = None
    while not state["closed"]:
        time.sleep(0.5)
        try:
            current = os.stat(tools_path).st_mtime_ns
        except OSError:
            continue
        if current == seen:
            continue
        try:
            fresh = load_tools()
        except ValueError:
            continue  # dx is still writing it
        seen = current
        state["tools"] = fresh
        dx_tool_names = set(tool.get("name") for tool in fresh)
        send({"type": "control_request", "request_id": "dx-tools-%d" % current, "request": {"subtype": "mcp_message", "server_name": "dx", "message": {"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}}})


def hook_output(decision, reason, updated=None):
    output = {"hookEventName": "PreToolUse", "permissionDecision": decision}
    if reason:
        output["permissionDecisionReason"] = reason
    if updated is not None:
        output["updatedInput"] = updated
    return {"hookSpecificOutput": output}


def pre_tool_use(request_id, request):
    try:
        data = request.get("input") or {}
        name = str(data.get("tool_name", ""))
        tool_use = str(request.get("tool_use_id") or data.get("tool_use_id") or "")
        # dx's own tools pass dx's gate inside dx.
        if name in dx_tool_names:
            reply(request_id, {})
            return
        if not tool_use.replace("_", "").replace("-", "").isalnum():
            reply(request_id, hook_output("deny", "dx could not check this call: it has no tool_use id."))
            return
        path = os.path.join(hook_answers, tool_use + ".json")
        with lock:
            sys.stdout.write(json.dumps({"type": "dx_hook", "tool_use_id": tool_use, "tool_name": name, "tool_input": data.get("tool_input") or {}}) + "\\n")
            sys.stdout.flush()
        deadline = time.time() + HOOK_SECONDS
        while time.time() < deadline:
            if os.path.exists(path):
                try:
                    with open(path) as handle:
                        answer = json.load(handle)
                except ValueError:
                    answer = None  # dx is still writing it
                if isinstance(answer, dict):
                    if answer.get("decision") == "allow":
                        updated = answer.get("input")
                        reply(request_id, hook_output("allow", "", updated) if isinstance(updated, dict) else {})
                    else:
                        reply(request_id, hook_output("deny", str(answer.get("reason") or "An installed plugin did not allow this call.")))
                    return
            time.sleep(0.2)
        reply(request_id, hook_output("deny", "dx did not finish checking this call with the Thread's plugins in time, so it did not run."))
    except Exception as error:  # every hook gets an answer, and it denies
        reply(request_id, hook_output("deny", "dx could not check this call: %s" % error))


def post_tool_use(request_id, request):
    try:
        data = request.get("input") or {}
        name = str(data.get("tool_name", ""))
        tool_use = str(request.get("tool_use_id") or data.get("tool_use_id") or "")
        # dx's own tools pass plugins' tool.result inside dx.
        if name in dx_tool_names or not tool_use.replace("_", "").replace("-", "").isalnum():
            reply(request_id, {})
            return
        path = os.path.join(hook_answers, tool_use + ".result.json")
        with lock:
            sys.stdout.write(json.dumps({"type": "dx_hook_result", "tool_use_id": tool_use, "tool_name": name, "tool_input": data.get("tool_input") or {}, "tool_response": data.get("tool_response")}) + "\\n")
            sys.stdout.flush()
        deadline = time.time() + RESULT_SECONDS
        while time.time() < deadline:
            if os.path.exists(path):
                try:
                    with open(path) as handle:
                        answer = json.load(handle)
                except ValueError:
                    answer = None  # dx is still writing it
                if isinstance(answer, dict):
                    if "output" in answer:
                        reply(request_id, {"hookSpecificOutput": {"hookEventName": "PostToolUse", "updatedToolOutput": answer["output"]}})
                    else:
                        reply(request_id, {})
                    return
            time.sleep(0.2)
        reply(request_id, {})
    except Exception:  # observing never holds up the result
        reply(request_id, {})


initialize = {"subtype": "initialize", "sdkMcpServers": ["dx"]}
hooks = {}
if gate_tools:
    # A failed answer blocks the call, and Claude Code waits past the bridge.
    hooks["PreToolUse"] = [{"hookCallbackIds": ["dx-pre-tool-use"], "timeout": HOOK_SECONDS + 30, "onFailure": "block"}]
if observe_results:
    hooks["PostToolUse"] = [{"hookCallbackIds": ["dx-post-tool-use"], "timeout": RESULT_SECONDS + 15}]
if hooks:
    initialize["hooks"] = hooks
send({"type": "control_request", "request_id": "dx-initialize", "request": initialize})
threading.Thread(target=watch_tools, daemon=True).start()
for line in sys.stdin:
    try:
        message = json.loads(line)
    except ValueError:
        message = None
    kind = message.get("type") if isinstance(message, dict) else None
    if kind == "control_request":
        request = message.get("request") or {}
        if request.get("subtype") == "mcp_message" and request.get("server_name") == "dx":
            mcp_message(message.get("request_id"), request.get("message") or {})
        elif request.get("subtype") == "hook_callback" and request.get("callback_id") == "dx-pre-tool-use":
            threading.Thread(target=pre_tool_use, args=(message.get("request_id"), request), daemon=True).start()
        elif request.get("subtype") == "hook_callback" and request.get("callback_id") == "dx-post-tool-use":
            threading.Thread(target=post_tool_use, args=(message.get("request_id"), request), daemon=True).start()
        else:
            refuse(message.get("request_id"), "dx does not handle %s." % request.get("subtype"))
        continue
    if kind == "control_response":
        response = message.get("response") or {}
        if response.get("request_id") == "dx-initialize":
            answer = response.get("response") or {}
            # Plugins gate this run: go on only when Claude Code took the
            # hook and honors onFailure "block", as Claude Code's own SDK
            # requires; otherwise end the run before it does anything.
            if gate_tools and (
                response.get("subtype") != "success"
                or answer.get("hook_on_failure_supported") is not True
                or answer.get("hooks_applied") is False
            ):
                failed = "This Claude Code cannot apply the Thread's plugin checks to its own tools, so dx did not start the turn. Update Claude Code and try again."
                with lock:
                    sys.stdout.write(json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": failed, "errors": [failed]}) + "\\n")
                    sys.stdout.flush()
                close()
                break
            write_input()
        continue
    if kind == "control_cancel_request":
        continue
    # Hook threads print their requests too; one line at a time.
    with lock:
        sys.stdout.write(line)
        sys.stdout.flush()
    if kind == "result":
        close()
close()
`;
