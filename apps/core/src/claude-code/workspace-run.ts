import type { Sandbox } from "@flue/runtime";
import { BUILT_IN_SKILL_NAMES } from "../agents/built-in-skill-names.js";
import { encodeBase64 } from "../encoding/base64.js";
import {
  isDiskFullText,
  parseWorkspaceDiskReading,
  withoutWorkspaceDiskReading,
  workspaceDiskFullFailure,
  workspaceDiskGuard,
} from "../orb-disk/guard.js";
import {
  isDiskFailingText,
  workspaceReadOnlyFailure,
} from "../orb-disk/read-only.js";
import { classifyRunFailure, markRunFailure } from "../runtime/run-failure.js";
import { environmentMaskerOf } from "../settings/environment-variables/sandbox.js";
import type { ClaudeCodeDxCallServer } from "./dx-calls.js";
import { CLAUDE_CODE_DOWNLOADS, CLAUDE_CODE_RELEASE } from "./release.js";
import { CHUNK_END_LINE, ClaudeCodeStream } from "./stream.js";
import { CLAUDE_CODE_TOOL_BRIDGE } from "./tool-bridge.js";
import type {
  ClaudeCodeHookDecision,
  ClaudeCodeResultAnswer,
  ClaudeCodeToolGate,
  ClaudeCodeToolResultObserver,
} from "./tool-gate.js";

/**
 * One attempt at answering one user turn with the Claude Code CLI in the
 * Thread workspace. An attempt is `<turn>.<n>`: it starts at Flue segment
 * `base` of the turn, so a failed, stopped, or lost attempt is followed by
 * the next one resuming Claude's session from that segment. The CLI runs
 * detached, so a Durable Object restart, a Flue retry, or a tool batch never
 * starts an attempt twice; it reads one stream-json user message and exits
 * after its `result`. Its stdout is split into line-aligned chunk files read
 * with `readFile`, which bypasses the per-command activity and Changes
 * wrappers that every `exec` pays.
 */
const STATE_ROOT = "/home/user/.local/state/dx-claude-code";
export const claudeCodeRunsRoot = `${STATE_ROOT}/runs`;
/** Title answers, each in its own directory; see `claudeCodeAnswer`. */
const claudeCodeAnswersRoot = `${STATE_ROOT}/answers`;

/** Where dx writes its PreToolUse decision for the bridge (tool-gate.ts). */
export const claudeCodeHookDecisionPath = (toolUseId: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(toolUseId))
    throw new Error("Invalid Claude Code tool call id.");
  return `${STATE_ROOT}/mcp/hooks/${toolUseId}.json`;
};

/** Where dx writes its PostToolUse answer for the bridge (tool-gate.ts). */
export const claudeCodeHookResultPath = (toolUseId: string) =>
  claudeCodeHookDecisionPath(toolUseId).replace(/\.json$/, ".result.json");

/** Where dx writes a dx tool's result for the \`dx\` MCP server to return. */
export const claudeCodeToolResultPath = (toolCallId: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(toolCallId))
    throw new Error("Invalid Claude Code tool call id.");
  return `${STATE_ROOT}/mcp/results/${toolCallId}.json`;
};

/** Where dx marks a dx tool call it is running as alive (dx-calls.ts). */
export const claudeCodeToolAlivePath = (toolCallId: string) =>
  claudeCodeToolResultPath(toolCallId).replace(/\.json$/, ".alive");
const WORKSPACE = "/home/user/workspace/repo";
const CHUNK_BYTES = 65_536;
const POLL_MS = 250;
/** The runner rewrites its heartbeat every 5 s while the CLI lives. */
const HEARTBEAT_CHECK_MS = 5_000;
const HEARTBEAT_STALE_SECONDS = 90;
const HEARTBEAT_OBSERVED_MS = 15_000;
/**
 * The CLI prints its result before it exits, and the runner writes the exit
 * marker only after that: how long a finished run's marker may take.
 */
const EXIT_MARKER_MS = 15_000;
/**
 * Reads skip the activity wrapper, so a live run writes this often to keep
 * the sandbox from pausing under Claude while it works: within half the
 * shortest idle deadline a deployment allows (one minute).
 */
const KEEP_ALIVE_MS = 30_000;
/** Settled run directories kept for tool-call lookups after a restart. */
const KEPT_RUNS = 20;
/**
 * A failed read of a run's status says nothing about the run; this long
 * without one that succeeds fails its reader.
 */
const UNREADABLE_MS = 60_000;
/** A read that has not answered by then counts as failed. */
const READ_TIMEOUT_MS = 30_000;
/**
 * A command line is one argument of at most 128 KiB, so a launch whose files
 * are larger writes them as one file first.
 */
const INLINE_LAUNCH_BYTES = 96 * 1024;

export const CLAUDE_CODE_DISALLOWED_TOOLS = [
  "AskUserQuestion",
  "TodoWrite",
  "EnterPlanMode",
  "ExitPlanMode",
  "NotebookEdit",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  "DesignSync",
  "SendMessage",
  "ListAgents",
  "PushNotification",
  "ShareOnboardingGuide",
];

/**
 * Command-line settings outrank a repository's `.claude` settings, whose
 * `env` could otherwise send the plan token to another endpoint, through an
 * intercepting proxy, or to another provider, or run the turn on a token of
 * its own, and whose `apiKeyHelper`, which Claude Code ranks above the plan
 * token, would run the turn on the helper's key. Claude Code drops some of
 * these variables from project settings itself; they are pinned here too so
 * dx does not depend on that. The plan token is read from descriptor 3 (see
 * the runner).
 */
const CLI_SETTINGS = JSON.stringify({
  apiKeyHelper: "",
  // Claude Code never credits itself: no Co-Authored-By trailer in a commit
  // and no "Generated with Claude Code" line in a pull request. dx adds its
  // own co-author through Git when the project asks for it (#1303).
  attribution: { commit: "", pr: "" },
  env: {
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
    CLAUDE_CODE_CUSTOM_OAUTH_URL: "",
    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    ANTHROPIC_UNIX_SOCKET: "",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_USE_BEDROCK: "",
    CLAUDE_CODE_USE_VERTEX: "",
    CLAUDE_CODE_USE_FOUNDRY: "",
    CLAUDE_CODE_USE_GATEWAY: "",
    CLAUDE_CODE_USE_MANTLE: "",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "",
    HTTPS_PROXY: "",
    HTTP_PROXY: "",
    ALL_PROXY: "",
    https_proxy: "",
    http_proxy: "",
    all_proxy: "",
    NODE_EXTRA_CA_CERTS: "",
    NODE_TLS_REJECT_UNAUTHORIZED: "1",
  },
});

/** Claude Code settings pinned for unattended runs. */
const CLI_ENVIRONMENT = {
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  CLAUDE_CODE_AUTO_CONNECT_IDE: "false",
  CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  // A run ends with its turn, so subagents run in the foreground: the Agent
  // call returns the subagent's report, and its steps stream with the run.
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  // Claude Code refuses unattended permissions as root outside a sandbox.
  IS_SANDBOX: "1",
  // A dx tool may run as long as the turn; the dx MCP server bounds the wait.
  MCP_TOOL_TIMEOUT: String(31 * 60_000),
  MCP_TIMEOUT: "30000",
  // Claude Code cuts an MCP tool's description at 4096 characters by
  // default. Several dx tools describe more than that (artifact's board
  // format sits past it), so a cut would hide part of their contract.
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "32768",
};

/**
 * The oldest Claude Code dx runs, the latest release when it was set. dx
 * relies on Claude Code loading instruction files itself: a repository's
 * root AGENTS.md when it has no CLAUDE.md, a subdirectory's as it opens a
 * file there (2.1.277), and ~/.claude/CLAUDE.md for the person's own.
 */
const CLAUDE_CODE_MIN_VERSION = "2.1.310";

/** The pinned build's SHA-256 for each platform, as `case` arms. */
const claudeCodeSums = () =>
  Object.entries(CLAUDE_CODE_RELEASE.sha256)
    .map(([platform, sum]) => `    ${platform}) SUM=${sum} ;;`)
    .join("\n");

const isWorkspaceReset = (error: unknown) =>
  classifyRunFailure({
    message: error instanceof Error ? error.message : String(error),
  }).code === "WORKSPACE_RESET";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The read's answer, or a failure once it has waited READ_TIMEOUT_MS. */
const bounded = <A>(read: Promise<A>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("The workspace did not answer a read.")),
        READ_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });

export type ClaudeCodeInputBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly source: {
        readonly type: "base64";
        readonly media_type: string;
        readonly data: string;
      };
    };

/** A dx tool as the \`dx\` MCP server lists it. */
export interface ClaudeCodeDxTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  /**
   * Claude Code defers the tool: Claude sees its name and loads it with
   * ToolSearch before calling it. The bridge lists every other dx tool with
   * `anthropic/alwaysLoad`.
   */
  readonly deferred?: true;
}

/** A skill of a repository plugin, by its folder in the workspace. */
export interface ClaudeCodeRepositorySkill {
  readonly name: string;
  readonly directory: string;
}

const safeSkillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The skills to link, one `name<TAB>target` line each, the target relative
 * to ~/.claude/skills so it resolves inside the local runtime's namespace
 * too. A skill outside the repository checkout, or with a name or path the
 * shell could misread, is left out.
 */
export const repositorySkillLinks = (
  skills: ReadonlyArray<ClaudeCodeRepositorySkill>,
) =>
  skills
    .flatMap(({ name, directory }) => {
      const path = directory.replace(/\/+$/, "");
      if (
        !safeSkillName.test(name) ||
        !path.startsWith(`${WORKSPACE}/`) ||
        !/^[A-Za-z0-9._/-]+$/.test(path) ||
        path.split("/").some((segment) => segment === "..")
      )
        return [];
      // Every line ends in a newline: \`read\` drops an unterminated last line.
      return [
        `${name}\t../../workspace/repo/${path.slice(WORKSPACE.length + 1)}\n`,
      ];
    })
    .join("");

export interface ClaudeCodeLaunch {
  readonly model: string;
  readonly effort: string;
  readonly systemPrompt: string;
  /**
   * The person's instructions from dx Settings, which Claude Code reads from
   * its user-level ~/.claude/CLAUDE.md; empty removes that file, and
   * undefined, for a prompt not rendered in this isolate, leaves it.
   */
  readonly personalInstructions?: string;
  /**
   * Skills of the repository's plugins this submission loads, linked into
   * ~/.claude/skills like the dx agent mounts them; undefined, for a prompt
   * not rendered in this isolate, leaves the last launch's links.
   */
  readonly repositorySkills?: ReadonlyArray<ClaudeCodeRepositorySkill>;
  readonly input: ReadonlyArray<ClaudeCodeInputBlock>;
  /**
   * The input when no session is resumed: the conversation so far, then the
   * turn's input, so a new session knows what came before. Absent for a
   * Thread's first turn.
   */
  readonly freshInput?: ReadonlyArray<ClaudeCodeInputBlock>;
  readonly token: string;
  /** dx's own tools, served to Claude by the \`dx\` MCP server. */
  readonly tools: ReadonlyArray<ClaudeCodeDxTool>;
  /**
   * Installed plugins gate tool calls: the bridge asks dx before each of
   * Claude's own tools runs (tool-gate.ts).
   */
  readonly gateTools?: boolean;
  /**
   * Installed plugins observe tool results: the bridge reports each of
   * Claude's own tools after it runs (tool-gate.ts).
   */
  readonly observeToolResults?: boolean;
  /**
   * Claude's own tools to offer (\`--tools\`), or all of them when absent.
   * A Thread on its Claude host has no workspace for Bash or the file tools.
   */
  readonly builtInTools?: ReadonlyArray<string>;
}

export const claudeCodeRunKey = (value: string) =>
  value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);

export const claudeCodeAttemptKey = (turn: string, attempt: number) =>
  `${turn}.${attempt}`;

/** `<turn>.<n>` → n, for directory names of the given turn. */
export const claudeCodeAttemptNumber = (turn: string, name: string) => {
  if (!name.startsWith(`${turn}.`)) return undefined;
  const value = name.slice(turn.length + 1);
  return /^\d{1,4}$/.test(value) ? Number(value) : undefined;
};

const chunkName = (index: number) => `c${String(index).padStart(6, "0")}`;

/**
 * Shell that writes each file into the attempt directory `$D`; base64, so
 * no content is ever read as shell or rewritten by the local runtime's
 * command-text path mapping.
 */
const launchFiles = (files: Readonly<Record<string, string>>) =>
  Object.entries(files)
    .map(
      ([name, content]) =>
        `base64 -d > "$D/${name}" <<'DX_FILE'\n${(
          encodeBase64(new TextEncoder().encode(content)).match(/.{1,76}/g) ??
            []
        ).join("\n")}\nDX_FILE`,
    )
    .join("\n");

const LAUNCH_FILES = "launch-files.sh";

/**
 * Added to an attempt's system prompt when its launch found the disk full:
 * a Claude Code run that died of it is restarted mid-turn, before the next
 * turn's note can tell it.
 */
const CLAUDE_CODE_DISK_FULL_NOTE = `dx note: this Orb's disk filled up completely during this turn, which stopped Claude Code. dx freed its own emergency space so it could restart. Before anything else, free regenerable space (build outputs and caches such as node_modules, target, dist, build, .cache, and package manager caches; find them with \`du -xh -d 2 ~ 2>/dev/null | sort -h | tail -n 20\`), never source files or uncommitted work, then continue the task.`;

/**
 * Moves the plan token from the file named by `$1` to descriptor 3. The token
 * never travels in a command's environment or text: providers run commands
 * under `bash -l`, whose profile the repository or the agent can edit, and
 * every process of the workspace user can read a live process's environment
 * through /proc. dx writes the file with `writeFile`, which runs no login
 * shell, only after the process waiting here has started; the wait deletes
 * it as soon as it is complete (it ends with a newline) and keeps the token
 * in a pipe the CLI alone reads, once.
 */
/**
 * `command_of <pid>` prints a live process's command line: from /proc on
 * Linux, from ps where there is no /proc (a Mac runner), so a run's
 * recorded PID is checked, and stopped, the same way on both.
 */
const PROCESS_COMMAND = `command_of() {
  if [ -d /proc/self ]; then tr '\\0' ' ' < "/proc/$1/cmdline" 2>/dev/null
  else ps -p "$1" -o command= 2>/dev/null; fi
}`;

const TOKEN_FROM_FILE = `token_to_descriptor() {
  local waited=0 token
  until [ -s "$1" ] && [ -z "$(tail -c 1 "$1")" ]; do
    waited=$((waited + 1))
    if [ "$waited" -gt 600 ]; then rm -f "$1"; return 1; fi
    sleep 0.1
  done
  token="$(cat "$1")"
  rm -f "$1"
  exec 3< <(printf '%s\\n' "$token")
}`;

/** The plan token as `writeFile` delivers it to `token_to_descriptor`. */
const tokenFileContents = (token: string) => {
  if (token.length === 0 || /[\r\n\0]/.test(token))
    throw new Error("The Claude plan token is malformed.");
  return `${token}\n`;
};

const SCRUB_CREDENTIALS = `# The plan token is the only credential Claude Code may use. Workspace
# variables could otherwise switch it to an API key or another provider, or
# send the token to another endpoint.
for name in $(env | sed -n 's/^\\(ANTHROPIC_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(CLAUDE_CODE_USE_[A-Za-z0-9_]*\\)=.*/\\1/p'); do
  unset "$name"
done
unset NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS CLAUDE_CONFIG_DIR
# Claude Code prefers a stored /login over the descriptor's plan token. On a
# runner that login is the person's own, in the macOS Keychain, so the run
# would bill their plan instead of the one the Thread chose. Pointing its
# credential store at an empty folder of the Thread hides every stored login
# and saved key, while settings, skills, and sessions stay in ~/.claude.
export CLAUDE_SECURESTORAGE_CONFIG_DIR="$HOME/.claude/dx-plan-only"`;

const launchScript = (
  dir: string,
  launch: ClaudeCodeLaunch,
  /** The files' shell, or undefined when it was written to LAUNCH_FILES. */
  files: string | undefined,
  /** Where dx writes the plan token once the runner is waiting for it. */
  tokenFile: string,
) => {
  const args = [
    "--output-format",
    "stream-json",
    "--verbose",
    "--input-format",
    "stream-json",
    "--include-partial-messages",
    "--model",
    launch.model,
    "--effort",
    launch.effort,
    "--permission-mode",
    "bypassPermissions",
    "--allow-dangerously-skip-permissions",
    "--setting-sources",
    "user,project,local",
    "--disallowedTools",
    CLAUDE_CODE_DISALLOWED_TOOLS.join(","),
    "--settings",
    CLI_SETTINGS,
    ...(launch.builtInTools === undefined
      ? []
      : ["--tools", launch.builtInTools.join(",")]),
  ]
    .map(quote)
    .join(" ");
  return `set -eu
# A runner installs Claude Code once for the machine before this runs, when
# the person has none of their own (apps/dxd/src/runner/tools.rs):
# dx-runner-needs: claude>=${CLAUDE_CODE_MIN_VERSION}
# A full disk must not keep Claude Code from starting: the guard frees dx's
# reserve and leftovers first, and the agent is told to free space.
${workspaceDiskGuard(false)}D=${quote(dir)}
S=${quote(STATE_ROOT)}
mkdir -p "$D"
chmod 700 "$D"
if [ -e "$D/pid" ]; then echo running; exit 0; fi
# Stopped before it started: never start it.
if [ -e "$D/exit" ]; then echo stopped; exit 0; fi
# A launch that fails before the CLI starts records its exit code, so the
# next call starts another attempt instead of waiting on this one.
launched=""
finish() {
  code=$?
  if [ -z "$launched" ] && [ "$code" -ne 0 ] && [ ! -e "$D/exit" ]; then echo "$code" > "$D/exit"; fi
}
trap finish EXIT
${files ?? `. "$D/${LAUNCH_FILES}"`}
if [ "$dx_disk_full" = 1 ]; then printf '\n\n%s\n' ${quote(CLAUDE_CODE_DISK_FULL_NOTE)} >> "$D/prompt.txt"; fi
# A recorded PID is killed only while it is still that run's runner: after a
# container restart the number can belong to any process.
${PROCESS_COMMAND}
ours() { command_of "$2" | grep -qF "$1/runner.sh"; }
# One Claude run per Thread: a new turn or attempt ends any other live run,
# including one a restarted Durable Object no longer knows about.
for other in "$S"/runs/*/; do
  o="\${other%/}"
  [ "$o" = "$D" ] && continue
  if [ -f "$o/pid" ] && [ ! -f "$o/exit" ]; then
    : > "$o/stopped"
    p="$(cat "$o/pid")"
    if ours "$o" "$p"; then kill -TERM -- "-$p" 2>/dev/null || true; fi
    [ -f "$o/exit" ] || echo 143 > "$o/exit"
  fi
  # A token a stopped runner never took.
  rm -f "$o"/token-*
done
# Keep the newest settled runs; older ones only cost disk and lookups.
ls -1t "$S/runs" 2>/dev/null | tail -n +${KEPT_RUNS + 1} | while read -r n; do
  [ -f "$S/runs/$n/exit" ] && rm -rf "$S/runs/$n"
done
# A workspace image or a repository's setup can carry an older Claude Code;
# one older than ${CLAUDE_CODE_MIN_VERSION} is replaced as a missing one is installed, with
# the build dx pins (${CLAUDE_CODE_RELEASE.version}, at least that minimum).
version() { "$1" --version 2>/dev/null < /dev/null | sed -n '1s/^\\([0-9][0-9.]*\\).*/\\1/p'; }
current() {
  v="$(version "$1")"
  # Numeric keys rather than sort -V, which older macOS sort lacks.
  [ -n "$v" ] && [ "$(printf '%s\\n%s\\n' ${CLAUDE_CODE_MIN_VERSION} "$v" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = ${CLAUDE_CODE_MIN_VERSION} ]
}
# The CLI runs from where its installer puts it, never from PATH, which a
# login profile can change: a \`claude\` earlier on PATH would be handed the
# plan token on descriptor 3.
CLAUDE="$HOME/.local/bin/claude"
if ! current "$CLAUDE"; then
  OUTDATED=""
  UPDATE=""
  if [ -e "$CLAUDE" ]; then
    OUTDATED="$(version "$CLAUDE")"
    OUTDATED="Claude Code \${OUTDATED:-of an unknown version} is older than ${CLAUDE_CODE_MIN_VERSION}, the oldest dx can run, and could not be updated."
    UPDATE="Run \\\`claude update\\\` in the workspace's terminal, then retry."
  fi
  # Where Anthropic does not serve the Orb's network, claude.ai answers
  # with its "unavailable in region" page (thr_05ddbf21, an Orb in Hong
  # Kong). That page is never run, and \`claude update\` fetches from the
  # same place, so the person is told where it ran instead.
  # A runner (DX_RUNNER_TOOLS) installed or updated the machine's copy
  # before this ran; it never installs one into the Thread's folder.
  if [ -n "\${DX_RUNNER_TOOLS:-}" ]; then
    echo "\${OUTDATED:-Claude Code could not be installed on this runner.}\${DX_RUNNER_CLAUDE_ERROR:+ $DX_RUNNER_CLAUDE_ERROR}\${UPDATE:+ $UPDATE}" | tee "$D/stderr.log" >&2
    exit 3
  fi
  REFUSED=""
  # The pinned build for this machine, never claude.ai's installer, which
  # fetches the latest build before anything is checked. Bytes that do not
  # match the pinned SHA-256 never run.
  P=""
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) P=linux-x64 ;;
    Linux-aarch64 | Linux-arm64) P=linux-arm64 ;;
    Darwin-arm64) P=darwin-arm64 ;;
    Darwin-x86_64) P=darwin-x64 ;;
  esac
  case "$P" in linux-*) if [ -f /lib/libc.musl-x86_64.so.1 ] || [ -f /lib/libc.musl-aarch64.so.1 ]; then P="$P-musl"; fi ;; esac
  case "$P" in
${claudeCodeSums()}
    *) SUM="" ;;
  esac
  sha() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1; }
  BUILD="$D/claude-${CLAUDE_CODE_RELEASE.version}"
  if [ -z "$SUM" ]; then
    echo "dx pins no Claude Code build for $(uname -sm)." > "$D/install.log"
  elif curl -fsSL --retry 3 --connect-timeout 20 -o "$BUILD" "${CLAUDE_CODE_DOWNLOADS}/${CLAUDE_CODE_RELEASE.version}/$P/claude" 2> "$D/install.log"; then
    if [ "$(head -c 64 "$BUILD" | tr -d ' \\t\\r\\n' | head -c 1)" = "<" ]; then
      REFUSED="claude.ai answered with a web page instead of Claude Code, as it does where Anthropic does not serve Claude\${CLOUDFLARE_COUNTRY_A2:+ (this Orb runs in $CLOUDFLARE_COUNTRY_A2)}. Start a new Thread for an Orb in another place."
    elif [ "$(sha "$BUILD")" != "$SUM" ]; then
      echo "The Claude Code ${CLAUDE_CODE_RELEASE.version} download for $P did not match its pinned SHA-256, so dx did not install it." >> "$D/install.log"
    else
      # Where the native installer keeps each version: its own install
      # finds it there and only links ~/.local/bin/claude to it.
      mkdir -p "$HOME/.local/share/claude/versions"
      chmod 755 "$BUILD"
      mv -f "$BUILD" "$HOME/.local/share/claude/versions/${CLAUDE_CODE_RELEASE.version}"
      (cd "$HOME" && DISABLE_AUTOUPDATER=1 "$HOME/.local/share/claude/versions/${CLAUDE_CODE_RELEASE.version}" install ${CLAUDE_CODE_RELEASE.version}) >> "$D/install.log" 2>&1 || true
      if [ "$(sha "$CLAUDE" 2> /dev/null)" != "$SUM" ]; then
        REFUSED="Claude Code at ~/.local/bin/claude is not the pinned ${CLAUDE_CODE_RELEASE.version} build dx installed."
      fi
    fi
  fi
  rm -f "$BUILD"
  if [ -n "$REFUSED" ]; then
    echo "\${OUTDATED:-Claude Code could not be installed.} $REFUSED" | tee "$D/stderr.log" >&2
    exit 3
  fi
  if ! current "$CLAUDE"; then
    { echo "\${OUTDATED:-Claude Code could not be installed.}\${UPDATE:+ $UPDATE}"; tail -n 20 "$D/install.log"; } | tee "$D/stderr.log" >&2
    exit 3
  fi
fi
# The session pointer names the session to resume, or a session and one of
# its messages: an edit forks that session at the message, so the
# conversation up to it reaches Claude as it was sent before and its prompt
# cache still holds. A fork whose session file is gone starts a new session.
mkdir -p "$S/turns"
RESUME=""
SESSION_PATH=new
SID=""
AT=""
if [ -s "$S/session" ]; then read -r SID AT < "$S/session" || true; fi
if [ -n "$SID" ] && [ -n "$AT" ]; then
  if compgen -G "$HOME/.claude/projects/*/$SID.jsonl" > /dev/null; then
    RESUME="--resume $SID --resume-session-at $AT --fork-session"
    SESSION_PATH=fork
  else
    : > "$S/session"
    SESSION_PATH=fork-session-gone
  fi
elif [ -n "$SID" ]; then
  RESUME="--resume $SID"
  SESSION_PATH=resume
fi
if [ -n "$RESUME" ]; then : > "$D/resumed"
# A new session gets the conversation so far ahead of the turn's input.
elif [ -f "$D/input-fresh.jsonl" ]; then
  mv -f "$D/input-fresh.jsonl" "$D/input.jsonl"
  [ "$SESSION_PATH" = new ] && SESSION_PATH=seeded
fi
# The person's instructions from dx Settings are Claude Code's user-level
# instructions; it reads the repository's AGENTS.md or CLAUDE.md itself.
if [ -f "$D/user-instructions.md" ]; then
  mkdir -p "$HOME/.claude"
  if [ -s "$D/user-instructions.md" ]; then cp "$D/user-instructions.md" "$HOME/.claude/CLAUDE.md"
  else rm -f "$HOME/.claude/CLAUDE.md"; fi
fi
# Claude Code reads skills from ~/.claude/skills, not the repository's .agents
# or ~/.agents/skills, where dx writes its built-in skills and the Thread's
# settings skills. As for the dx agent, dx's built-in skills win, then the
# repository's skills and its plugins', then ~/.agents/skills: the settings
# skills and the person's own. Links are relative, so they resolve inside the
# local runtime's namespace too.
mkdir -p "$HOME/.claude/skills"
# Broken links go (portable: macOS's find has no -xtype).
for link in "$HOME/.claude/skills"/* "$HOME/.claude/skills"/.[!.]*; do
  if [ -L "$link" ] && [ ! -e "$link" ]; then rm -f "$link"; fi
done
# Repository plugin skills the last launch linked go first, so a plugin the
# repository dropped stops loading.
REPO_SKILLS="$HOME/.claude/skills/.dx-repository-plugin-skills"
if [ -f "$D/repository-skills.tsv" ] && [ -f "$REPO_SKILLS" ]; then
  while IFS= read -r name; do
    [ -n "$name" ] && [ -L "$HOME/.claude/skills/$name" ] && rm -f "$HOME/.claude/skills/$name"
  done < "$REPO_SKILLS"
  rm -f "$REPO_SKILLS"
fi
for name in ${[...BUILT_IN_SKILL_NAMES].join(" ")}; do
  [ -f "$HOME/.agents/skills/$name/SKILL.md" ] && ln -sfn "../../.agents/skills/$name" "$HOME/.claude/skills/$name"
done
if [ -d ${quote(`${WORKSPACE}/.agents/skills`)} ]; then
  for skill in ${quote(`${WORKSPACE}/.agents/skills`)}/*/; do
    name=$(basename "$skill")
    case " ${[...BUILT_IN_SKILL_NAMES].join(" ")} " in *" $name "*) continue ;; esac
    [ -f "$skill/SKILL.md" ] && ln -sfn "../../workspace/repo/.agents/skills/$name" "$HOME/.claude/skills/$name"
  done
fi
# Skills of the repository's plugins (.agents/plugins) this submission
# loads, after the repository's own skills; dx already left out any name
# those or dx's built-in skills have.
if [ -f "$D/repository-skills.tsv" ]; then
  : > "$REPO_SKILLS"
  while IFS=$'\t' read -r name target || [ -n "$name" ]; do
    [ -n "$name" ] && [ -n "$target" ] || continue
    # A settings skill linked by an earlier launch gives way.
    case "$(readlink "$HOME/.claude/skills/$name" 2>/dev/null)" in
      ../../.agents/skills/*) case " ${[...BUILT_IN_SKILL_NAMES].join(" ")} " in *" $name "*) continue ;; esac ;;
      *) [ -e "$HOME/.claude/skills/$name" ] && continue ;;
    esac
    [ -f "$HOME/.claude/skills/$target/SKILL.md" ] || continue
    ln -sfn "$target" "$HOME/.claude/skills/$name"
    echo "$name" >> "$REPO_SKILLS"
  done < "$D/repository-skills.tsv"
fi
# A name a built-in or repository skill took stays theirs; a link dx made
# to ~/.agents/skills (or its old copy under ~/.local/share/dx) is renewed.
for skill in "$HOME/.agents/skills"/*/; do
  name=$(basename "$skill")
  case " ${[...BUILT_IN_SKILL_NAMES].join(" ")} " in *" $name "*) continue ;; esac
  link="$HOME/.claude/skills/$name"
  if [ -L "$link" ]; then
    case "$(readlink "$link")" in ../../.agents/skills/*|../../.local/share/dx/*) ;; *) continue ;; esac
  elif [ -e "$link" ]; then
    continue
  fi
  [ -f "$skill/SKILL.md" ] && ln -sfn "../../.agents/skills/$name" "$link"
done
${SCRUB_CREDENTIALS}
cd ${quote(WORKSPACE)}
# The runner waits for the plan token, which dx writes once this command,
# and the login profile it ran under, have finished.
TOKEN=${quote(tokenFile)}
(umask 077 && : > "$TOKEN")
setsid nohup bash "$D/runner.sh" "$CLAUDE" "$TOKEN" ${args} $RESUME > /dev/null 2>&1 < /dev/null &
echo $! > "$D/pid"
launched=1
echo "session=$SESSION_PATH"
echo started`;
};

/**
 * One print-mode answer from the Claude Code CLI with no tools, MCP servers,
 * settings, skills, or session, beside the Thread's run: it runs from an
 * empty directory outside `runs/`, so it never ends that run or touches its
 * session. The CLI installed for the run answers it; it never installs one.
 */
export const claudeCodeAnswer = async (
  sandbox: Sandbox,
  request: {
    readonly model: string;
    readonly token: string;
    readonly input: string;
    /**
     * `stream-json`: `input` is one JSON line of Claude's user message, which
     * can carry image and document blocks.
     */
    readonly inputFormat?: "stream-json";
    readonly appendSystemPrompt?: string;
  },
) => {
  const args = [
    "-p",
    "--model",
    request.model,
    ...(request.inputFormat === undefined
      ? []
      : ["--input-format", request.inputFormat]),
    ...(request.appendSystemPrompt === undefined
      ? []
      : ["--append-system-prompt", request.appendSystemPrompt]),
    "--tools",
    "",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--output-format",
    "stream-json",
    "--verbose",
    "--settings",
    CLI_SETTINGS,
  ]
    .map(quote)
    .join(" ");
  const dir = `${claudeCodeAnswersRoot}/${crypto.randomUUID()}`;
  // A command line holds at most 128 KiB, so a larger input, such as an
  // image, is written as a file first.
  const inline = request.input.length <= 32_000;
  if (!inline) await sandbox.writeFile(`${dir}/input`, request.input);
  const input = inline
    ? `base64 -d > "$A/input" <<'DX_FILE'
${(
  encodeBase64(new TextEncoder().encode(request.input)).match(/.{1,76}/g) ?? []
).join("\n")}
DX_FILE`
    : "";
  const token = tokenFileContents(request.token);
  const script = `set -eu
CLAUDE="$HOME/.local/bin/claude"
if [ ! -x "$CLAUDE" ]; then echo "Claude Code is not installed." >&2; exit 3; fi
${SCRUB_CREDENTIALS}
A=${quote(dir)}
# Answers dx never collected, such as one whose Durable Object restarted.
find "\${A%/*}" -mindepth 1 -maxdepth 1 -mmin +10 -exec rm -rf {} + 2> /dev/null || true
mkdir -p "$A/cwd"
chmod 700 "$A"
(umask 077 && : > "$A/token")
${input}
cd "$A/cwd"
setsid nohup bash -c ${quote(ANSWER_RUNNER)} answer "$CLAUDE" "$A" ${args} > /dev/null 2>&1 < /dev/null &
echo started`;
  const started = await sandbox.exec(`bash -c ${quote(script)}`, {
    env: CLI_ENVIRONMENT,
    timeoutMs: 30_000,
  });
  const stream = new ClaudeCodeStream();
  if (started.exitCode === 0 && /^started$/m.test(started.stdout)) {
    await sandbox.writeFile(`${dir}/token`, token);
    const deadline = Date.now() + 60_000;
    while (
      Date.now() < deadline &&
      !(await sandbox.exists(`${dir}/done`).catch(() => false))
    )
      await sleep(POLL_MS);
    const stdout = await sandbox.readFile(`${dir}/out`).catch(() => "");
    for (const line of stdout.split("\n")) stream.push(line);
  }
  return {
    text:
      stream.result === undefined || stream.result.isError
        ? undefined
        : stream.result.text,
    reading: stream.planReading,
    readingAt: stream.planReadingAt,
  };
};

/**
 * Answers one print-mode request in the background, from an empty directory:
 * `$1` is the CLI and `$2` the answer's directory, which holds its input and
 * receives its output and a `done` marker. The rest are the CLI's arguments.
 */
const ANSWER_RUNNER = `CLAUDE="$1"
A="$2"
shift 2
trap 'rm -f "$A/token"; : > "$A/done"' EXIT
${TOKEN_FROM_FILE}
token_to_descriptor "$A/token" || exit 1
CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3 timeout 50 "$CLAUDE" "$@" < "$A/input" > "$A/out" 2> /dev/null || true`;

/**
 * Runs the CLI, keeps a heartbeat while it lives, and splits its stdout into
 * chunks; every full chunk ends with a marker line. It is written as a file,
 * so the local development runtime's command-text path mapping never
 * rewrites it. That runtime maps the guest home onto a directory of the
 * checkout; there the CLI runs in a private mount namespace with the
 * Thread's home bound at /home/user, so Claude sees and touches exactly the
 * paths it would on a guest.
 */
const RUNNER = `#!/bin/bash
set -o pipefail
D="$(cd "$(dirname "$0")" && pwd)"
CLAUDE="$1"
TOKEN="$2"
shift 2
( while :; do date +%s > "$D/alive.tmp" && mv "$D/alive.tmp" "$D/alive"; sleep 5; done ) &
HEARTBEAT=$!
trap 'kill "$HEARTBEAT" 2>/dev/null; rm -f "$TOKEN"' EXIT
${TOKEN_FROM_FILE}
# Descriptor 3 holds the plan token for the CLI; nothing else keeps it.
if ! token_to_descriptor "$TOKEN"; then
  echo "Claude Code did not receive the plan token." > "$D/stderr.log"
  echo 1 > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"
  exit 1
fi
GUEST=/home/user
# Paths as Claude sees them: inside the local runtime's namespace the
# Thread's home is /home/user. A runner (DX_RUNNER, a person's own machine)
# has no /home/user to mount over, so Claude sees the Thread's real paths.
SEEN="$D"
if [ "$HOME" != "$GUEST" ] && [ -z "\${DX_RUNNER:-}" ] && unshare --user --map-root-user --mount true 2>/dev/null; then
  if [ ! -d "$GUEST" ]; then
    echo "Local Claude Code mode needs a $GUEST directory on this machine to mount the Thread's home." > "$D/stderr.log"
    echo 1 > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"
    exit 1
  fi
  SEEN="$GUEST\${D#"$HOME"}"
fi
# dx's own tools, through the dx tool bridge (tool-bridge.ts): it runs
# beside the CLI, outside the local runtime's namespace, so it reads the
# run's files by their real paths.
PYTHON=""
PYTHON_ERROR=""
if [ -n "\${DX_RUNNER:-}" ]; then
  # A person's machine: the python3 on its PATH, and only one that runs.
  # macOS's /usr/bin/python3 without the Command Line Tools is a stub that
  # opens Apple's installer; the runner's own python3 shim says so instead.
  candidate="$(command -v python3 || true)"
  if [ -n "$candidate" ]; then
    if PYTHON_ERROR="$("$candidate" -c '' 2>&1 < /dev/null)"; then PYTHON="$candidate"; PYTHON_ERROR=""; fi
  fi
else
  for candidate in /usr/bin/python3 /usr/local/bin/python3 "$(command -v python3 || true)"; do
    [ -n "$candidate" ] || continue
    if [ -x "$candidate" ]; then PYTHON="$candidate"; break; fi
  done
fi
BRIDGE=""
NO_PREFIX=""
# Plugins gate this run's tools through the bridge: without Python there is
# no bridge, so the run fails instead of running ungated. Plugins that only
# observe results do not stop the run.
if [ -e "$D/dx-hooks.json" ] && ! grep -q '"toolCall":false' "$D/dx-hooks.json" && [ -z "$PYTHON" ]; then
  echo "dx needs python3 in the workspace to check Claude Code's tools with the Thread's plugins.\${PYTHON_ERROR:+ $PYTHON_ERROR}" > "$D/stderr.log"
  echo 1 > "$D/exit.tmp"
  mv "$D/exit.tmp" "$D/exit"
  exit 1
fi
if [ -s "$D/dx-tools.json" ] && [ -n "$PYTHON" ]; then
  rm -f "$D/control"
  mkfifo -m 600 "$D/control"
  BRIDGE=1
  # dx's tools keep the names dx's own loop uses: no mcp__dx__ prefix.
  NO_PREFIX=1
fi
if [ "$SEEN" != "$D" ]; then
  PROMPT="$SEEN/prompt.txt"
  run() {
    CLAUDE_AGENT_SDK_MCP_NO_PREFIX="$NO_PREFIX" CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3 unshare --user --map-root-user --mount bash -c '
      bin="$HOME/.local/state/dx-claude-code/bin" &&
        mkdir -p "$bin" &&
        { [ -f "$bin/claude" ] || : > "$bin/claude"; } &&
        mount --bind "$0" "$bin/claude" &&
        mount --rbind "$HOME" /home/user &&
        export HOME=/home/user &&
        cd /home/user/workspace/repo &&
        exec /home/user/.local/state/dx-claude-code/bin/claude "$@"
    ' "$(readlink -f "$CLAUDE")" "$@" --append-system-prompt-file "$PROMPT"
  }
else
  run() { CLAUDE_AGENT_SDK_MCP_NO_PREFIX="$NO_PREFIX" CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3 "$CLAUDE" "$@" --append-system-prompt-file "$D/prompt.txt"; }
fi
# mawk, the sandbox image's awk, reads a pipe in large blocks unless
# interactive; Claude's output would then arrive only when the run exits.
# The banner is read whole: under pipefail, \`grep -q\` stopping at its first
# line can fail the version command with SIGPIPE and miss mawk.
AWK=(awk)
case "$(awk -W version 2>&1)" in *mawk*) AWK=(awk -W interactive) ;; esac
chunks() {
  "\${AWK[@]}" -v dir="$D" -v end='${CHUNK_END_LINE}' 'BEGIN { n = 0; size = 0; f = sprintf("%s/c%06d", dir, n) }
    { print > f; fflush(f); size += length($0) + 1
      if (size >= ${CHUNK_BYTES}) { print end > f; close(f); n++; size = 0; f = sprintf("%s/c%06d", dir, n) } }' 3<&-
}
if [ -n "$BRIDGE" ]; then
  # Claude reads its input and dx's answers from the control pipe, which
  # the bridge writes; the bridge passes Claude's own output on. cat hands
  # them to Claude through an anonymous pipe: on macOS Claude Code reading
  # the named pipe itself stops draining it after a write larger than its
  # buffer (dx's tool list) and never sees it close, so the run hung.
  cat "$D/control" 3<&- | run "$@" 2> "$D/stderr.log" |
    "$PYTHON" -I "$D/dx-bridge.py" "$D/dx-tools.json" "\${D%/runs/*}/mcp" "$D/input.jsonl" 4> "$D/control" 3<&- |
    chunks
else
  run "$@" < "$D/input.jsonl" 2> "$D/stderr.log" | chunks
fi
echo $? > "$D/exit.tmp"
mv "$D/exit.tmp" "$D/exit"
`;

/** One stream-json user line: the CLI's input. */
const inputLine = (content: ReadonlyArray<ClaudeCodeInputBlock>) =>
  `${JSON.stringify({
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    session_id: "",
  })}\n`;

/**
 * Forgets the Thread's Claude session, so the next run starts a new one.
 * An edit of the Thread's first message does this: the session remembers
 * only turns the edit removed.
 */
export const forgetClaudeCodeSession = (sandbox: Sandbox) =>
  sandbox.writeFile(`${STATE_ROOT}/session`, "");

/**
 * Where Claude's session stood when a turn ended: the session and the uuid
 * of its last message. One small file per turn, kept with the session (the
 * executor saves it too), since run directories are pruned.
 */
export interface ClaudeCodeTurnEnd {
  readonly session: string;
  readonly message: string;
}

const turnEndPath = (turn: string) => `${STATE_ROOT}/turns/${turn}`;
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;

/** The turn's end, when a run of it finished and Claude named both. */
export const claudeCodeTurnEnd = async (
  sandbox: Sandbox,
  turn: string,
): Promise<ClaudeCodeTurnEnd | undefined> => {
  const recorded = await sandbox
    .readFile(turnEndPath(turn))
    .catch(() => undefined);
  const [session, message] = recorded?.trim().split(" ") ?? [];
  return session !== undefined &&
    message !== undefined &&
    SESSION_ID.test(session) &&
    SESSION_ID.test(message)
    ? { session, message }
    : undefined;
};

/**
 * Points the Thread's next run at a fork of `at.session` that keeps its
 * messages up to and including `at.message`: what an edit keeps of the
 * conversation. The run's own session replaces the pointer once Claude
 * names it; a fork Claude cannot make leaves a new session instead.
 */
export const forkClaudeCodeSession = (
  sandbox: Sandbox,
  at: ClaudeCodeTurnEnd,
) => sandbox.writeFile(`${STATE_ROOT}/session`, `${at.session} ${at.message}`);

/** How a launch's session started, as its launch script reports it. */
export type ClaudeCodeSessionPath =
  | "new"
  | "resume"
  | "fork"
  | "seeded"
  | "fork-session-gone";

/** PreToolUse requests being decided in this isolate, by tool_use id. */
const decidingHooks = new Set<string>();
const observingHooks = new Set<string>();

export class ClaudeCodeRun {
  readonly stream = new ClaudeCodeStream();
  readonly dir: string;
  #base: number | undefined;
  #chunk = 0;
  /** Complete lines of the current chunk already consumed. */
  #lines = 0;
  #exited = false;
  #dead = false;
  #sessionRecorded = false;
  #endRecorded = false;
  #polling: Promise<boolean> | undefined;
  #beat: string | undefined;
  #beatChangedAt = Date.now();
  #beatCheckedAt = 0;
  #keptAliveAt = 0;
  /** When the current run of failed status reads began. */
  #unreadableSince: number | undefined;
  /** The current run of failed reads already reconnected the sandbox. */
  #reconnected = false;
  #sandbox: Sandbox;
  #reconnecting: Promise<Sandbox> | undefined;

  constructor(
    readonly key: string,
    sandbox: Sandbox,
    base?: number,
    /** Opens a new handle on the Thread's sandbox, when one can be opened. */
    private readonly reconnect?: () => Promise<Sandbox | undefined>,
    /** The Thread's plugin gate for Claude Code's own tools (tool-gate.ts). */
    private readonly gate?: () => ClaudeCodeToolGate | undefined,
    /** The Thread's plugins' tool.result for Claude Code's own tools. */
    private readonly observer?: () => ClaudeCodeToolResultObserver | undefined,
    /** Answers subagents' dx tool calls (dx-calls.ts). */
    private readonly dxCalls?: () => ClaudeCodeDxCallServer | undefined,
  ) {
    this.dir = `${claudeCodeRunsRoot}/${key}`;
    this.#sandbox = sandbox;
    this.#base = base;
  }

  /**
   * Decides each PreToolUse request the bridge printed and writes the
   * answer it waits for. A request with no gate, or whose gate fails, is
   * denied: the bridge also denies on its own when no answer arrives.
   */
  #answerHooks() {
    const requests = this.stream.hookRequests.splice(0);
    for (const request of requests) {
      // Shared across readers: a reader rebuilt while a plugin still waits
      // on a person must not ask again.
      if (decidingHooks.has(request.toolUseId)) continue;
      decidingHooks.add(request.toolUseId);
      const path = claudeCodeHookDecisionPath(request.toolUseId);
      void (async () => {
        // A re-read after a restart finds requests it already answered.
        if (await this.#sandbox.exists(path).catch(() => false)) return;
        const gate = this.gate?.();
        const decision: ClaudeCodeHookDecision =
          gate === undefined
            ? {
                decision: "deny",
                reason:
                  "dx could not check this call with the Thread's plugins, so it did not run.",
              }
            : await gate(request).catch(
                (error: unknown): ClaudeCodeHookDecision => ({
                  decision: "deny",
                  reason: `dx could not check this call with the Thread's plugins (${error instanceof Error ? error.message : String(error)}).`,
                }),
              );
        await this.#sandbox.writeFile(path, JSON.stringify(decision));
      })()
        .catch(() => {
          // An unwritten answer lets the bridge deny the call on its own.
        })
        .finally(() => decidingHooks.delete(request.toolUseId));
    }
  }

  /**
   * Answers each dx tool call the bridge printed that Flue does not run:
   * every call but the main agent's, at any subagent depth. The server
   * skips a call already answered or started, so a re-read after a
   * restart runs nothing twice.
   */
  #answerDxCalls() {
    // Kept until the Thread's dx tools are mounted to run them.
    const serve = this.dxCalls?.();
    if (serve === undefined) return;
    for (const call of this.stream.dxCalls.splice(0)) {
      // The main agent's call printed after its tool_use block streamed.
      if (this.stream.isMainCall(call.id)) continue;
      void serve(call, this, this.#serving.signal).catch(() => {
        // Logged by the server; the bridge fails the call on its own.
      });
    }
  }

  /** Aborts the subagent dx calls this reader runs when the run stops. */
  readonly #serving = new AbortController();

  /**
   * Runs plugins' tool.result for each finished call the bridge printed and
   * writes the answer it waits for. Observing fails open: an unwritten or
   * failed answer leaves Claude the tool's own output.
   */
  #answerResults() {
    const results = this.stream.hookResults.splice(0);
    for (const result of results) {
      if (observingHooks.has(result.toolUseId)) continue;
      observingHooks.add(result.toolUseId);
      const path = claudeCodeHookResultPath(result.toolUseId);
      void (async () => {
        if (await this.#sandbox.exists(path).catch(() => false)) return;
        const observer = this.observer?.();
        const answer: ClaudeCodeResultAnswer =
          observer === undefined
            ? { replace: false }
            : await observer(result).catch(
                (): ClaudeCodeResultAnswer => ({ replace: false }),
              );
        await this.#sandbox.writeFile(
          path,
          JSON.stringify(answer.replace ? { output: answer.output } : {}),
        );
      })()
        .catch(() => {
          // The bridge gives Claude the tool's own output on its own.
        })
        .finally(() => observingHooks.delete(result.toolUseId));
    }
  }

  /**
   * The handle this reader reads the run through. It replaces a handle that
   * stopped answering, so work done for the run, such as answering a
   * subagent's dx calls, goes through it rather than an older one (#2282).
   */
  get sandbox(): Sandbox {
    return this.#sandbox;
  }

  /**
   * A new handle for this reader, after a write through it failed. Calls
   * that fail together share one reconnect.
   */
  reconnectSandbox(): Promise<Sandbox> {
    this.#reconnecting ??= (async () => {
      const next = await this.reconnect?.().catch(() => undefined);
      if (next !== undefined) this.#sandbox = next;
      return this.#sandbox;
    })().finally(() => {
      this.#reconnecting = undefined;
    });
    return this.#reconnecting;
  }

  #forgetReadFailures() {
    this.#unreadableSince = undefined;
    this.#reconnected = false;
  }

  /** Nothing of this run has been read yet. */
  get unread() {
    return this.#chunk === 0 && this.#lines === 0;
  }

  /**
   * A separate reader of this run that starts at chunk `index`, for a
   * lookup that needs only what Claude wrote from there on.
   */
  readerFrom(index: number) {
    // It answers no dx calls: starting mid-run, it could miss the main
    // agent's tool_use block and take the main agent's call for a
    // subagent's.
    const reader = new ClaudeCodeRun(
      this.key,
      this.#sandbox,
      this.#base,
      this.reconnect,
      this.gate,
      this.observer,
    );
    reader.#chunk = index;
    return reader;
  }

  /** The turn's Flue segment this attempt's first segment answers. */
  async base() {
    if (this.#base === undefined) {
      const recorded = Number(
        await this.#sandbox.readFile(`${this.dir}/base`).catch(() => "0"),
      );
      this.#base = Number.isInteger(recorded) && recorded >= 0 ? recorded : 0;
    }
    return this.#base;
  }

  /** The process is gone: it wrote its exit marker or stopped beating. */
  get exited() {
    return this.#exited;
  }

  /**
   * Replaces the dx tools the run's bridge lists: it notices the file
   * change, lists them again, and tells Claude Code its tool list changed.
   */
  async writeDxTools(tools: ReadonlyArray<ClaudeCodeDxTool>) {
    await this.#sandbox.writeFile(
      `${this.dir}/dx-tools.json`,
      JSON.stringify(tools),
    );
  }

  get dead() {
    return this.#dead;
  }

  /**
   * Writes the attempt's files and starts the CLI in one command; an attempt
   * an earlier call already launched is left alone. Returns how the started
   * run's session began, or undefined when it started none.
   */
  async launch(
    launch: ClaudeCodeLaunch,
    signal?: AbortSignal,
  ): Promise<ClaudeCodeSessionPath | undefined> {
    let files: string | undefined = launchFiles({
      base: String(this.#base ?? 0),
      "prompt.txt": launch.systemPrompt,
      "runner.sh": RUNNER,
      ...(launch.personalInstructions === undefined
        ? {}
        : { "user-instructions.md": launch.personalInstructions }),
      ...(launch.repositorySkills === undefined
        ? {}
        : {
            "repository-skills.tsv": repositorySkillLinks(
              launch.repositorySkills,
            ),
          }),
      ...(launch.tools.length > 0 ||
      launch.gateTools === true ||
      launch.observeToolResults === true
        ? {
            "dx-tools.json": JSON.stringify(launch.tools),
            "dx-bridge.py": CLAUDE_CODE_TOOL_BRIDGE,
          }
        : {}),
      // The bridge registers its PreToolUse and PostToolUse hooks from it.
      ...(launch.gateTools === true || launch.observeToolResults === true
        ? {
            "dx-hooks.json": JSON.stringify({
              toolCall: launch.gateTools === true,
              toolResult: launch.observeToolResults === true,
            }),
          }
        : {}),
      "input.jsonl": inputLine(launch.input),
      ...(launch.freshInput === undefined
        ? {}
        : { "input-fresh.jsonl": inputLine(launch.freshInput) }),
    });
    if (files.length > INLINE_LAUNCH_BYTES) {
      await this.#sandbox.writeFile(`${this.dir}/${LAUNCH_FILES}`, files);
      files = undefined;
    }
    const tokenFile = `${this.dir}/token-${crypto.randomUUID()}`;
    const token = tokenFileContents(launch.token);
    const result = await this.#sandbox.exec(
      `bash -c ${quote(launchScript(this.dir, launch, files, tokenFile))}`,
      {
        env: CLI_ENVIRONMENT,
        timeoutMs: 180_000,
        signal,
      },
    );
    if (result.exitCode !== 0) {
      const stderr = withoutWorkspaceDiskReading(result.stderr).trim();
      const disk = parseWorkspaceDiskReading(result.stderr);
      // Retrying frees nothing: the person or the agent must.
      if (isDiskFullText(`${stderr}\n${result.stdout}`))
        throw new Error(workspaceDiskFullFailure(disk?.totalBytes));
      // A disk returning I/O errors or read-only: the next activation's disk
      // guard finds it and restarts the Orb, so Retry repairs it (#1843).
      if (isDiskFailingText(`${result.stderr}\n${result.stdout}`))
        throw new Error(workspaceReadOnlyFailure());
      throw new Error(
        stderr || result.stdout.trim() || "Claude Code could not start.",
      );
    }
    // A launch that found its attempt already running or stopped started no
    // runner to take the token.
    if (!/^started$/m.test(result.stdout)) return undefined;
    if (signal?.aborted !== true)
      await this.#sandbox.writeFile(tokenFile, token);
    return /^session=([a-z-]+)$/m.exec(result.stdout)?.[1] as
      | ClaudeCodeSessionPath
      | undefined;
  }

  async #read(path: string) {
    try {
      return await bounded(this.#sandbox.readFileBuffer(path));
    } catch {
      return undefined;
    }
  }

  /**
   * Reads newly written output; true when anything was consumed. The model
   * stream and every waiting tool share one reader, so reads never overlap.
   */
  poll(): Promise<boolean> {
    this.#polling ??= this.#poll().finally(() => {
      this.#polling = undefined;
    });
    return this.#polling;
  }

  async #poll(): Promise<boolean> {
    let progressed = false;
    for (;;) {
      const bytes = await this.#read(`${this.dir}/${chunkName(this.#chunk)}`);
      if (bytes === undefined) break;
      this.stream.masker = await environmentMaskerOf(this.#sandbox);
      // Reads are redacted: a secret becomes one byte, so positions are
      // counted in lines, which redaction never adds or removes.
      const lines = new TextDecoder().decode(bytes).split("\n");
      const complete = lines.slice(0, -1);
      let ended = false;
      for (const line of complete.slice(this.#lines)) {
        this.#lines += 1;
        progressed = true;
        if (line === CHUNK_END_LINE) {
          ended = true;
          break;
        }
        this.stream.push(line);
      }
      this.#answerHooks();
      this.#answerResults();
      this.#answerDxCalls();
      if (!ended) break;
      this.#chunk += 1;
      this.#lines = 0;
    }
    if (progressed) this.#forgetReadFailures();
    if (!progressed && !this.#exited && !this.stream.finished) {
      const exited = await this.#status(() =>
        this.#sandbox.exists(`${this.dir}/exit`),
      );
      if (exited !== undefined) this.#exited = exited;
      if (exited === false) await this.#checkHeartbeat();
    }
    if (
      !this.#exited &&
      !this.stream.finished &&
      Date.now() - this.#keptAliveAt >= KEEP_ALIVE_MS
    ) {
      this.#keptAliveAt = Date.now();
      await this.#sandbox
        .writeFile(`${this.dir}/seen`, String(this.#keptAliveAt))
        .catch(() => {});
    }
    if (!this.#sessionRecorded && this.stream.sessionId !== undefined) {
      this.#sessionRecorded = true;
      await this.#sandbox
        .writeFile(`${STATE_ROOT}/session`, this.stream.sessionId)
        .catch(() => {
          this.#sessionRecorded = false;
        });
    }
    const { sessionId, lastMessageUuid, result } = this.stream;
    if (
      !this.#endRecorded &&
      result?.isError === false &&
      sessionId !== undefined &&
      lastMessageUuid !== undefined &&
      SESSION_ID.test(sessionId) &&
      SESSION_ID.test(lastMessageUuid)
    ) {
      this.#endRecorded = true;
      await this.#sandbox
        .writeFile(
          turnEndPath(this.key.slice(0, this.key.lastIndexOf("."))),
          `${sessionId} ${lastMessageUuid}`,
        )
        .catch(() => {
          this.#endRecorded = false;
        });
    }
    return progressed;
  }

  /**
   * Reads part of the run's status. A failed read is no answer, never a
   * stale or missing one. The first failure of a run of them reconnects the
   * sandbox and reads again, since a reset container leaves the old handle
   * failing; failures that then last UNREADABLE_MS fail the reader with a
   * platform failure, which Flue retries on fresh handles.
   */
  async #status<A>(read: () => Promise<A>): Promise<A | undefined> {
    try {
      const value = await bounded(read());
      this.#forgetReadFailures();
      return value;
    } catch (error) {
      // The workspace lost its files: no read will answer, and Flue
      // re-attempts the submission for it at once.
      if (isWorkspaceReset(error)) throw error;
      let failure = error;
      if (!this.#reconnected && this.reconnect !== undefined) {
        this.#reconnected = true;
        const next = await this.reconnect().catch(() => undefined);
        if (next !== undefined) {
          this.#sandbox = next;
          this.#unreadableSince = undefined;
          try {
            const value = await bounded(read());
            this.#forgetReadFailures();
            return value;
          } catch (retryError) {
            failure = retryError;
          }
        }
      }
      const now = Date.now();
      this.#unreadableSince ??= now;
      if (now - this.#unreadableSince >= UNREADABLE_MS)
        throw new Error(
          markRunFailure({
            class: "platform",
            code: "CLAUDE_CODE_RUN_UNREADABLE",
            message: `Claude Code's run could not be read for a minute: ${
              failure instanceof Error ? failure.message : String(failure)
            }`,
            retryable: true,
          }),
        );
      return undefined;
    }
  }

  /**
   * A process lost with its sandbox (a container restart keeps only files)
   * never writes its exit marker; a heartbeat that stays old marks it dead.
   */
  async #checkHeartbeat() {
    const now = Date.now();
    if (now - this.#beatCheckedAt < HEARTBEAT_CHECK_MS) return;
    this.#beatCheckedAt = now;
    const path = `${this.dir}/alive`;
    const beat = await this.#status(async () => {
      try {
        return (await this.#sandbox.readFile(path)).trim();
      } catch (error) {
        // Only a heartbeat known to be missing reads as none.
        if (await this.#sandbox.exists(path)) throw error;
        return "";
      }
    });
    if (beat === undefined) return;
    if (beat !== this.#beat) {
      this.#beat = beat;
      this.#beatChangedAt = now;
      return;
    }
    const seconds = Number(beat);
    const stale =
      !Number.isFinite(seconds) ||
      now / 1000 - seconds > HEARTBEAT_STALE_SECONDS;
    if (stale && now - this.#beatChangedAt >= HEARTBEAT_OBSERVED_MS) {
      this.#dead = true;
      this.#exited = true;
    }
  }

  /**
   * Reads everything written so far and whether the process is gone, for a
   * decision that must not mistake a stopped attempt for a running one.
   */
  async settle() {
    while (await this.poll()) {}
    if (!this.#exited && !this.stream.finished)
      this.#exited =
        (await this.#status(() => this.#sandbox.exists(`${this.dir}/exit`))) ??
        false;
    // The last lines can land just before the exit marker that ended the
    // loop above; one more read keeps a finished run from looking lost.
    if (this.#exited) while (await this.poll()) {}
  }

  /** Polls until `ready` holds, the run ends, or the signal aborts. */
  async waitFor(ready: () => boolean, signal?: AbortSignal) {
    for (;;) {
      signal?.throwIfAborted();
      const progressed = await this.poll();
      if (ready()) return;
      if (this.stream.finished) return;
      // The exit marker lands after the last chunk is flushed; one more read
      // drains it.
      if (this.#exited) {
        await this.poll();
        return;
      }
      if (!progressed) await sleep(POLL_MS, signal);
    }
  }

  /** Whether this attempt resumed a recorded Claude session. */
  resumed() {
    return this.#sandbox.exists(`${this.dir}/resumed`);
  }

  /**
   * dx stopped this attempt. Claude Code may still answer a SIGTERM with a
   * successful result, so that result does not finish the turn.
   */
  stopped() {
    return this.#sandbox.exists(`${this.dir}/stopped`);
  }

  /**
   * Whether the run's process is gone without writing its exit marker, as
   * when its workspace cold-boots and only files survive. A lost run is
   * recorded as killed (137), so its Claude session is resumed. A failed
   * check says nothing and counts as live. The process is checked before
   * the marker: the runner writes the marker before it ends, so a run that
   * finishes during the check is never taken for a lost one.
   */
  async lost() {
    if (this.#exited || this.stream.finished) return false;
    const result = await this.#sandbox
      .exec(
        `bash -c ${quote(`D=${quote(this.dir)}
pid=$(cat "$D/pid" 2>/dev/null || true)
${PROCESS_COMMAND}
if [ -z "$pid" ] || command_of "$pid" | grep -qF "$D/runner.sh"; then echo live; exit 0; fi
if [ -f "$D/exit" ]; then echo live; exit 0; fi
echo 137 > "$D/exit"
echo lost`)}`,
        { timeoutMs: 15_000 },
      )
      .catch(() => undefined);
    if (result?.stdout.trim() !== "lost") return false;
    this.#dead = true;
    this.#exited = true;
    return true;
  }

  /**
   * It wrote an exit code other than a stop's SIGTERM or SIGKILL. A run
   * whose stream finished is still exiting until its marker lands, so that
   * marker is awaited for a while, not taken as missing.
   */
  async exitedOnItsOwn(signal?: AbortSignal) {
    if (await this.stopped()) return false;
    const deadline =
      Date.now() + (this.stream.finished && !this.#dead ? EXIT_MARKER_MS : 0);
    for (;;) {
      const code = (
        await this.#sandbox.readFile(`${this.dir}/exit`).catch(() => "")
      ).trim();
      if (code !== "" || Date.now() >= deadline)
        return code !== "" && code !== "143" && code !== "137";
      await sleep(POLL_MS, signal);
    }
  }

  /** Forget a session Claude could not resume, so the next attempt starts one. */
  async forgetSession() {
    await this.#sandbox.writeFile(`${STATE_ROOT}/session`, "").catch(() => {});
  }

  /** The CLI's stderr tail, for a run that ended without a result. */
  async stderrTail() {
    try {
      return (await this.#sandbox.readFile(`${this.dir}/stderr.log`))
        .trim()
        .split("\n")
        .slice(-20)
        .join("\n");
    } catch {
      return "";
    }
  }

  /**
   * Stops the run unless it already exited. Given a tool call id, also
   * answers with the first chunk that names it.
   */
  async stop(locate?: string) {
    const find =
      locate !== undefined && /^[A-Za-z0-9_-]+$/.test(locate)
        ? `\ngrep -l -F -- ${quote(locate)} "$D"/c[0-9]* 2>/dev/null | head -n 1`
        : "";
    const result = await this.#sandbox
      .exec(
        `bash -c ${quote(`D=${quote(this.dir)}
${PROCESS_COMMAND}
if [ ! -f "$D/exit" ]; then
  : > "$D/stopped"
  pid=$(cat "$D/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && command_of "$pid" | grep -qF "$D/runner.sh"; then
    kill -TERM -- "-$pid" 2>/dev/null || true
    sleep 1
    kill -KILL -- "-$pid" 2>/dev/null || true
  fi
  [ -f "$D/exit" ] || echo 143 > "$D/exit"
fi${find}`)}`,
        { timeoutMs: 15_000 },
      )
      .catch(() => undefined);
    this.#exited = true;
    this.#serving.abort();
    const chunk = /\/c(\d{6})\s*$/.exec(result?.stdout ?? "")?.[1];
    return chunk === undefined ? undefined : Number(chunk);
  }

  /**
   * One cheap command through the workspace wrappers so the Changes
   * coordinator captures what Claude's own tools wrote.
   */
  async syncChanges() {
    await this.#sandbox.exec("true", { timeoutMs: 30_000 }).catch(() => {});
  }
}
