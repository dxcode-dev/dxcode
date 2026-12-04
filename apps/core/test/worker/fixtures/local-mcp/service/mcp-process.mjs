// One stdio MCP server: installs it once if it has an install command,
// starts it, initializes it, and keeps it running (restarts with a backoff
// of 1 s doubling to 60 s). Requests from any number of clients share the
// one process; their JSON-RPC ids are renumbered so they never collide.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const START_TIMEOUT_MS = 120_000;
const LOG_LINES = 200;
/** Ran this long, the next crash restarts after 1 s again. */
const HEALTHY_MS = 60_000;

export class McpProcess {
  constructor(options) {
    this.options = options;
    this.state = "starting";
    this.message = "";
    this.tools = [];
    this.logs = [];
    this.child = null;
    this.stopped = false;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = "";
    this.backoffMs = 1_000;
    this.initResult = null;
    this.waiting = [];
    this.startedAt = 0;
  }

  line(text) {
    const at = new Date().toISOString().slice(11, 19);
    for (const part of String(text).split("\n")) {
      if (part.trim() === "") continue;
      this.logs.push(`${at} ${part.slice(0, 400)}`);
    }
    if (this.logs.length > LOG_LINES)
      this.logs.splice(0, this.logs.length - LOG_LINES);
    this.options.onChange();
  }

  set(state, message = "") {
    this.state = state;
    this.message = message;
    this.options.onChange();
  }

  env() {
    const home = homedir();
    const expand = (value) =>
      String(value)
        .replace(/\$\{?HOME\}?/g, home)
        .replace(/\$\{?LOCAL_MCP_DATA\}?/g, this.options.dataDir);
    const extra = Object.fromEntries(
      Object.entries(this.options.env).map(([key, value]) => [
        key,
        expand(value),
      ]),
    );
    // Only what the server needs: never dx's own token or address.
    const { DX_TOKEN, DX_API, DX_HTTP_URL, PORT, ...inherited } = process.env;
    void DX_TOKEN;
    void DX_API;
    void DX_HTTP_URL;
    void PORT;
    // Secrets reach a server only through its own secret mappings.
    for (const key of this.options.secretNames ?? []) delete inherited[key];
    return {
      ...inherited,
      PATH: `${this.options.binDir}:${inherited.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
      LOCAL_MCP_BIN: this.options.binDir,
      LOCAL_MCP_DATA: this.options.dataDir,
      ...extra,
    };
  }

  async install() {
    const command = this.options.install;
    if (command === "") return true;
    const marker = join(
      this.options.dataDir,
      `.installed-${createHash("sha256").update(command).digest("hex").slice(0, 16)}`,
    );
    if (existsSync(marker)) return true;
    this.set("installing", "Running its install command.");
    this.line(`$ ${command}`);
    const code = await new Promise((resolve) => {
      const child = spawn("bash", ["-lc", command], {
        cwd: this.options.dataDir,
        env: this.env(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.installer = child;
      child.stdout.on("data", (chunk) => this.line(chunk));
      child.stderr.on("data", (chunk) => this.line(chunk));
      child.on("error", (error) => {
        this.line(`install failed: ${error.message}`);
        resolve(1);
      });
      child.on("exit", (exitCode) => resolve(exitCode ?? 1));
    });
    this.installer = null;
    if (code !== 0) {
      this.line(`install exited with ${code}`);
      return false;
    }
    writeFileSync(marker, new Date().toISOString());
    return true;
  }

  start() {
    this.stopped = false;
    mkdirSync(this.options.dataDir, { recursive: true });
    void this.run();
  }

  async run() {
    if (this.stopped) return;
    if (!(await this.install())) {
      this.retry("Its install command failed.");
      return;
    }
    if (this.stopped) return;
    this.set(this.state === "restarting" ? "restarting" : "starting");
    const { command, args } = this.options;
    this.line(`$ ${[command, ...args].join(" ")}`);
    let child;
    try {
      child = spawn(command, args, {
        cwd: this.options.dataDir,
        env: this.env(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      this.retry(`Could not start: ${error.message}`);
      return;
    }
    this.child = child;
    this.startedAt = Date.now();
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.read(chunk));
    child.stderr.on("data", (chunk) => this.line(chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      this.line(`could not start: ${error.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.initResult = null;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`${this.options.name} stopped.`));
      }
      this.pending.clear();
      if (this.stopped) {
        this.set("stopped");
        return;
      }
      this.line(`exited (${signal ?? `code ${code}`})`);
      if (Date.now() - this.startedAt > HEALTHY_MS) this.backoffMs = 1_000;
      this.retry(`It exited (${signal ?? `code ${code}`}).`);
    });
    try {
      const result = await this.call(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "dx-local-mcp", version: "1.1.0" },
        },
        START_TIMEOUT_MS,
      );
      this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.initResult = result;
      const listed = await this.call("tools/list", {}, START_TIMEOUT_MS).catch(
        () => ({ tools: [] }),
      );
      this.tools = listed.tools ?? [];
      this.set("running", `${this.tools.length} tools`);
      this.line(`ready: ${this.tools.length} tools`);
      for (const resolve of this.waiting.splice(0)) resolve();
    } catch (error) {
      this.line(`did not initialize: ${error.message}`);
      if (this.child === child) child.kill("SIGTERM");
    }
  }

  retry(message) {
    if (this.stopped) return;
    this.set(
      "failed",
      `${message} Trying again in ${Math.round(this.backoffMs / 1000)} s.`,
    );
    const wait = this.backoffMs;
    this.backoffMs = Math.min(60_000, this.backoffMs * 2);
    setTimeout(() => {
      if (this.stopped) return;
      this.state = "restarting";
      void this.run();
    }, wait);
  }

  stop() {
    this.stopped = true;
    this.installer?.kill("SIGTERM");
    const child = this.child;
    if (child !== null) {
      child.kill("SIGTERM");
      setTimeout(
        () => child.exitCode === null && child.kill("SIGKILL"),
        5_000,
      ).unref();
    } else this.set("stopped");
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  read(chunk) {
    this.buffer += chunk;
    let at = this.buffer.indexOf("\n");
    while (at >= 0) {
      const text = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (text !== "") this.receive(text);
      at = this.buffer.indexOf("\n");
    }
  }

  receive(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.line(`stdout: ${text}`);
      return;
    }
    const isResponse = message.id !== undefined && message.method === undefined;
    if (isResponse) {
      const waiter = this.pending.get(message.id);
      if (waiter === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    if (message.id !== undefined) {
      // The server asks the client (sampling, roots, elicitation): nothing
      // streams back to a client here, so answer for it.
      this.write(
        message.method === "roots/list"
          ? { jsonrpc: "2.0", id: message.id, result: { roots: [] } }
          : {
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32601,
                message: "Local MCP does not pass server requests to clients.",
              },
            },
      );
      return;
    }
    if (message.method === "notifications/message")
      this.line(
        `log: ${JSON.stringify(message.params?.data ?? "").slice(0, 300)}`,
      );
  }

  write(message) {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  send(message, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.child === null) {
        reject(new Error(`${this.options.name} is not running.`));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.options.name} did not answer in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ ...message, id });
    });
  }

  async call(method, params, timeoutMs) {
    const answer = await this.send(
      { jsonrpc: "2.0", method, params },
      timeoutMs,
    );
    if (answer.error !== undefined) throw new Error(answer.error.message);
    return answer.result;
  }

  /** Waits for the server to be ready, up to its start time. */
  async ready() {
    if (this.initResult !== null) return;
    if (this.stopped) throw new Error(`${this.options.name} is stopped.`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${this.options.name} is not ready yet.`)),
        25_000,
      );
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (this.initResult === null)
      throw new Error(`${this.options.name} is not ready.`);
  }

  async initializeResult() {
    await this.ready();
    return this.initResult;
  }

  /** A client's request, answered with the client's own id. */
  async request(message) {
    await this.ready();
    const { id, ...rest } = message;
    const answer = await this.send(rest, REQUEST_TIMEOUT_MS);
    return { ...answer, id };
  }

  notify(message) {
    if (this.initResult !== null) this.write(message);
  }
}
