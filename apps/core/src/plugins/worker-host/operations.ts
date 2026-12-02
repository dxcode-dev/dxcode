import {
  type PluginCallGrants,
  type PluginOperationIn,
  type PluginOperationInput,
  type PluginRuntime,
  pluginOperation,
} from "@dxcode/plugin-api";
import type { PromptKind } from "../thread-ui/store.js";
import type { PluginHost } from "./host.js";

/**
 * Core's one dispatcher for plugin code: every operation in the table
 * (`@dxcode/plugin-api`) reaches dx as `call(name, input)` on the call's
 * {@link PluginHost}, from a Dynamic Worker, QuickJS, or an Orb process.
 * It refuses a name the table does not have, an operation the runtime is
 * not served, and one whose grant the call lacks, then runs the operation's
 * binding: the one function in Core that does it.
 *
 * Input arrives from plugin code, so each binding reads its fields as
 * unknown and passes them on as the function expects.
 */

type Input<Name extends PluginOperationIn<"worker">> = {
  readonly [Field in keyof PluginOperationInput<Name>]?: unknown;
};

type Bindings = {
  readonly [Name in PluginOperationIn<"worker">]: (
    host: PluginHost,
    input: Input<Name>,
  ) => Promise<unknown>;
};

const text = (value: unknown, fallback?: string) =>
  value === undefined && fallback !== undefined ? fallback : String(value);
const record = (value: unknown) =>
  (value ?? {}) as Readonly<Record<string, unknown>>;

/** Each operation's function in Core. A missing one fails to compile. */
const BINDINGS: Bindings = {
  log: (host, { level, message, data }) =>
    host.log(text(level), text(message), data ?? {}),
  "storage.get": (host, { key }) => host.storageGet(text(key)),
  "storage.set": (host, { key, value }) =>
    host.storageSet(text(key), value ?? null),
  "storage.delete": (host, { key }) => host.storageDelete(text(key)),
  "storage.list": (host, { prefix }) => host.storageList(text(prefix, "")),
  "settings.get": (host) => host.settings(),
  fetch: (host, { url, init }) =>
    host.fetch(text(url), record(init) as Parameters<PluginHost["fetch"]>[1]),
  "secrets.get": (host, { name }) => host.secret(text(name)),
  "tools.call": (host, { name, input }) =>
    host.callTool(text(name), record(input)),
  "ai.generate": (host, input) =>
    host.generate(input as Parameters<PluginHost["generate"]>[0]),
  "views.set": (host, { viewId, path, value }) =>
    host.viewSet(text(viewId), text(path, ""), value),
  "views.get": (host, { viewId, path }) =>
    host.viewGet(text(viewId), text(path, "")),
  "threads.create": (host, input) => host.createThread(input),
  "threads.open": (host, input) => host.threadsOpen(input),
  "threads.post": async (host, { threadId, text: body, wake }) => {
    await host.threadsPostOwn(text(threadId), text(body), wake === true);
  },
  "threads.info": (host, { threadId }) => host.threadInfo(threadId),
  "threads.messages": (host, { threadId, options }) =>
    host.threadMessages(threadId, record(options)),
  "threads.append": (host, { threadId, text: body, note }) =>
    host.threadPost(threadId, body, note),
  "thread.createQuickAction": (host, { action }) =>
    host.createQuickAction(record(action)),
  "thread.removeQuickAction": (host, { id }) =>
    host.removeQuickAction(text(id)),
  "ui.prompt": (host, { kind, options }) =>
    host.uiPrompt(kind as PromptKind, record(options)),
  "ui.notify": (host, { message, level }) =>
    host.uiNotify(text(message), level ?? "info"),
  exec: (host, { command, cwd, timeoutMs }) =>
    host.exec({
      command: text(command),
      ...(cwd === undefined ? {} : { cwd }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }),
  "host.call": (host, { kind, fn, args }) =>
    host.hostCall(text(kind), text(fn), args ?? null),
  "plugins.call": (host, { plugin, fn, args, budgetMs }) =>
    host.pluginCall(text(plugin), text(fn), args ?? null, budgetMs),
  "agents.run": (host, { definition, message, options }) =>
    host.runAgent(definition, text(message), record(options)),
  "triggers.url": (host, { name }) => host.triggerUrl(text(name)),
  "notifications.send": (host, input) => host.notificationsSend(input),
  "notifications.outcome": (host, input) => host.notificationsOutcome(input),
  "notifications.respond": (host, input) => host.notificationsRespond(input),
  "accounts.complete": (host, input) => host.accountsComplete(input),
  "asks.get": (host, { id }) => host.asksGet(text(id)),
  "asks.update": (host, { id, ...options }) =>
    host.asksUpdate(text(id), options),
  "asks.answer": (host, { id, ...options }) =>
    host.asksAnswer(text(id), options),
  "asks.close": (host, { id }) => host.asksClose(text(id)),
  "identity.token": (host, { audience, ttlSeconds }) =>
    host.identityToken(
      text(audience),
      ttlSeconds === undefined ? undefined : Number(ttlSeconds),
    ),
};

/**
 * The operation `name` names, when `runtime` is served it; otherwise an
 * error that says dx has none. The QuickJS and Orb hosts ask before they
 * hand a call on.
 */
export const operationServedIn = (runtime: PluginRuntime, name: unknown) => {
  const operation = pluginOperation(name);
  if (
    operation === undefined ||
    !(operation.runtimes as ReadonlyArray<PluginRuntime>).includes(runtime)
  )
    throw new Error(
      `dx has no plugin operation ${typeof name === "string" ? JSON.stringify(name) : String(name)} here.`,
    );
  return operation;
};

/** Runs one operation for the call `host` serves. */
export const dispatchPluginOperation = async (
  host: PluginHost,
  call: {
    readonly pluginName: string;
    readonly grants: PluginCallGrants;
  },
  name: unknown,
  input: unknown,
): Promise<unknown> => {
  const operation = operationServedIn("worker", name);
  if (operation.grant !== undefined && call.grants[operation.grant] !== true)
    throw new Error(`${call.pluginName} was not granted ${operation.name}.`);
  const fields =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? input
      : {};
  const binding = BINDINGS[operation.name as PluginOperationIn<"worker">] as (
    host: PluginHost,
    input: object,
  ) => Promise<unknown>;
  return binding(host, fields);
};
