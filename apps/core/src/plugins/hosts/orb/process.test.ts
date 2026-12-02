import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { orbRuntimeFiles } from "./runtime-files.js";

/**
 * The Orb host's process (`main.mjs`, the plugin runtime in Node) against a
 * stand-in for dxd that answers each host line as Core's dispatcher would.
 * Ways it could fail, each checked here:
 * 1. `ctx.$` stops being the process's own running command: it resolves
 *    nothing, or loses `kill()` and its streamed output.
 * 2. A refusal reaches the plugin without its `code`, or a value arrives
 *    still wrapped in dx's answer.
 * 3. A command runs before dx admits it: Core's dispatcher answers `exec`
 *    from the Orb with the admission, or a refusal that reaches `ctx.$` with
 *    its code.
 */

const folders: Array<string> = [];
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

const plugin = `export default (dx) => {
  dx.on("job.run", async (_event, ctx) => {
    let denied;
    try { await ctx.$\`rm -rf /\`; } catch (error) { denied = { name: error.name, code: error.code }; }
    const run = ctx.$\`echo hello \${"wor ld"}\`;
    const shape = { kill: typeof run.kill, stream: typeof run[Symbol.asyncIterator] };
    const chunks = [];
    for await (const chunk of run) chunks.push(chunk.text.trim());
    const result = await run;
    let refusal;
    try { await ctx.storage.set("", 1); } catch (error) { refusal = { name: error.name, code: error.code, message: error.message }; }
    await ctx.storage.set("out", { denied, shape, chunks, stdout: result.stdout.trim(), exitCode: result.exitCode, refusal, value: await ctx.storage.get("k") });
  });
};
`;

/** Runs one job.run in the process, answering each host line. */
const runJob = async () => {
  const folder = await mkdtemp(join(tmpdir(), "dx-orb-process-"));
  folders.push(folder);
  const runtime = await orbRuntimeFiles("index.js");
  for (const { path, content } of runtime.files)
    await writeFile(join(folder, path), content);
  await writeFile(join(folder, "index.js"), plugin);
  const child = spawn(process.execPath, [join(folder, "main.mjs")], {
    env: {
      ...process.env,
      DX_PLUGIN_ENTRY: join(folder, "index.js"),
      PLUGIN_ROOT: folder,
    },
    stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  const channel = child.stdio[3] as unknown as import("node:net").Socket;
  const send = (message: object) =>
    channel.write(`${JSON.stringify(message)}\n`);
  const lines: Array<string> = [];
  let stored: unknown;
  // What Core's dispatcher answers: { value } or { refused, message }.
  const answer = (_method: string, args: ReadonlyArray<unknown>) => {
    const [name, input] = args as [
      string,
      { key?: string; value?: unknown; command?: string },
    ];
    if (name === "exec")
      return input.command?.startsWith("rm ")
        ? { refused: "denied", message: "A tool.call plugin refused it." }
        : { value: { kind: "run", command: input.command, workdir: folder } };
    if (name === "storage.set" && input.key === "")
      return {
        refused: "bad_input",
        message: "A storage key is 1 to 256 characters.",
      };
    if (name === "storage.set" && input.key === "out") stored = input.value;
    return { value: name === "storage.get" ? { kept: 1 } : null };
  };
  const result = await new Promise<{ ok: boolean; error?: string }>(
    (resolve, reject) => {
      let buffered = "";
      child.on("error", reject);
      channel.setEncoding("utf8");
      channel.on("data", (chunk: string) => {
        buffered += chunk;
        for (
          let newline = buffered.indexOf("\n");
          newline >= 0;
          newline = buffered.indexOf("\n")
        ) {
          const message = JSON.parse(buffered.slice(0, newline));
          buffered = buffered.slice(newline + 1);
          if (message.t === "ready")
            send({
              t: "call",
              id: "r1",
              method: "dispatch",
              args: ["job.run", {}],
              info: {
                install: {
                  scope: "personal",
                  pluginName: "probe",
                  version: "1",
                },
                caller: { userId: "u" },
                callMs: 30_000,
                threadId: "thr_1",
                grants: { shell: true },
              },
            });
          else if (message.t === "host") {
            lines.push(
              message.method === "call" ? message.args[0] : message.method,
            );
            send({
              t: "host-result",
              cid: message.cid,
              ok: true,
              value: answer(message.method, message.args),
            });
          } else if (message.t === "result") resolve(message);
        }
      });
    },
  );
  child.kill();
  return { result, stored, lines };
};

describe("the Orb host's process", () => {
  it("runs ctx.$ itself once admitted, and answers operations as dx does", async () => {
    const { result, stored, lines } = await runJob();
    expect(result.ok).toBe(true);
    // 3: admitted by the dispatcher before it runs, or refused with a code.
    expect(lines.slice(0, 2)).toEqual(["exec", "exec"]);
    expect(stored).toEqual({
      denied: { name: "PluginRefused", code: "denied" },
      // 1.
      shape: { kill: "function", stream: "function" },
      chunks: ["hello wor ld"],
      stdout: "hello wor ld",
      exitCode: 0,
      // 2.
      refusal: {
        name: "PluginRefused",
        code: "bad_input",
        message: "A storage key is 1 to 256 characters.",
      },
      value: { kept: 1 },
    });
  });
});
