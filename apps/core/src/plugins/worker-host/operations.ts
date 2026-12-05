import {
  channelReceives,
  declaresScreen,
  PluginOperationRefusal,
  pluginThreadGrants,
  readStatePath,
  type ThreadId,
  type UserId,
} from "@dx/domain";
import type { OperationAuditAction } from "@dxcode/plugin-api";
import {
  DISPATCHER_REFUSALS,
  type LimitRefusal,
  limitRefusal,
  PLUGIN_OPERATIONS,
  PLUGIN_REFUSALS,
  type PluginCallGrants,
  type PluginOperationAudit,
  type PluginOperationInput,
  type PluginOperationName,
  type PluginCountedRate,
  type PluginOperationRate,
  type PluginRefusal,
  type PluginRuntime,
  pluginOperation,
} from "@dxcode/plugin-api";
import { Cause, Effect, Exit, type Layer, Schema } from "effect";
import type { ReceiveInput } from "../../conversations/receive.js";
import type { Bindings } from "../../http/types.js";
import type { LinkedAccounts } from "../../notifications/notifications.js";
import { redactTriggerCapabilities } from "../../settings/triggers/direct.js";
import { guard } from "../guards.js";
import type { ThreadsLayer } from "../../threads/threads.js";
import {
  insertPluginAudit,
  insertPluginAuditOrThrow,
  type PluginAuditOutcome,
} from "../audit/audit.js";
import type { PersonViewer } from "../objects/admission.js";
import {
  type AdmittedRate,
  admitInCall,
  admitRates,
  type CallCounts,
  countedRates,
  releaseInCall,
  releaseRates,
} from "../rates/rates.js";
import { pluginMcpServerEntries } from "../services/mcp-server-list.js";
import {
  PluginStore,
  type PluginStoreRefused,
  type PluginStoreShape,
} from "../store/store.js";
import type { PromptKind } from "../thread-ui/thread-ui.js";
import {
  dataViewOf,
  readPluginViewState,
  setPluginViewState,
} from "../views/state.js";
import { Audited, audited } from "./audited.js";
import type { PluginHost, PluginInstallRecord } from "./host.js";
import {
  PluginRefused,
  passOn,
  plainRefusalOfCode,
  refused,
} from "./refusal.js";

/**
 * Core's one dispatcher for plugin operations (wiki/plugin-api-design.md):
 * every operation in the table (`@dxcode/plugin-api`) reaches dx as
 * `call(name, input)`, from a Dynamic Worker, QuickJS, an Orb process, or a
 * program on a plugin Orb over DX_API. It refuses a name the table does not
 * have and an operation the runtime is not served, decodes a program's
 * input with the operation's schema, checks the call's grant, admits it
 * against the operation's rates (rates/admission.ts), then runs the
 * operation's binding: the one function in Core that does it. What the
 * binding throws becomes one of the operation's `refusals`, or an internal
 * failure when it is none of them.
 */

/** Who calls, from where, and what it may reach. */
export interface OperationCall {
  readonly runtime: PluginRuntime;
  readonly install: PluginInstallRecord;
  readonly grants: PluginCallGrants;
  /**
   * The call serves a storage-only hook (`PLUGIN_HOOKS`): only operations
   * the table marks `storageOnly` run, every other is `wrong_context`.
   */
  readonly storageOnly?: boolean;
  readonly db: D1Database;
  readonly bindings: Bindings;
  /**
   * How the operation's input schema checks the input:
   * - `strict` (a program's `POST /<operation>`): JSON from outside dx,
   *   decoded, and a field the operation does not take is refused.
   * - `checked` (the default: plugin code inside dx, and DX_API's older
   *   paths): refused when it does not fit the schema, such as a text over
   *   its length; the binding gets the input as it was sent.
   * There is no mode that skips the schema: every operation's input passes
   * it, wherever the call comes from.
   */
  readonly input?: "strict" | "checked";
  /**
   * Keeps work an operation starts alive after its answer, such as a new
   * Thread's first-message delivery.
   */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * The install's storage and settings, built once from the environment;
   * absent for a screen's call, which reaches neither (`screenGrants`).
   */
  readonly store?: Layer.Layer<PluginStore>;
  /** The Threads service, built once where the call entered Core. */
  readonly threads: ThreadsLayer;
  /**
   * Linked accounts, built once where the call entered Core; absent for a
   * program, which has no operation that reads them.
   */
  readonly accounts?: Layer.Layer<LinkedAccounts>;
  /**
   * The plugin call's own host, for operations that keep state per call
   * (prompts, commands, posts per call); absent for a program.
   */
  readonly host?: PluginHost;
  /** Who the call acts as and where, for its audit row. */
  readonly actor: CallActor;
  /**
   * A screen's call (runtime `"web"`): the person viewing it, as
   * `personInstall` found them (plugins/objects/admission.ts).
   */
  readonly viewer?: PersonViewer;
  /**
   * The Orb host's admission for `exec`: its process runs the command and
   * streams it, once this admits it (hosts/orb/runtime.ts).
   */
  readonly shellAdmit?: (request: unknown) => Promise<unknown>;
  /**
   * For a binding whose operation's rates say `admittedBy: "binding"`:
   * admits the call against its budgets of one call, synchronously, so call
   * it before any wait. Answers the limit's refusal when one is full.
   */
  readonly admitInCall?: () => LimitRefusal | undefined;
  /**
   * For a binding whose operation's rates say `admittedBy: "binding"`:
   * admits the call against them where it starts using them. Answers the
   * refusal's text when one is full; the dispatcher gives the rows back as
   * for its own rates.
   */
  readonly admitRates?: () => Promise<string | undefined>;
}

/** Whom a call acts for, as its audit row records it. */
export interface CallActor {
  /** The person it runs as: the Thread's owner, or the install's person. */
  readonly ownerUserId: string;
  /** The Thread it runs in; absent for a program or a webhook. */
  readonly threadId?: string;
  /** The member whose click started it, when not the owner. */
  readonly actorUserId?: string;
  /**
   * A person asked for this call themselves: they alone wrote every word
   * an agent's turn read, with no schedule or subscription firing in it
   * (`soleAuthor`), or they pressed a view's button, or they uploaded the
   * file. That person is `actorUserId`, else the owner. Absent for a
   * schedule, a timer, a webhook, an event, an object, and a program, so an
   * operation that acts for one person (a file of one person,
   * wiki/plugin-files-design.md section 6) refuses them.
   */
  readonly personActed?: true;
  readonly requestId?: string;
}

/** The person a call acts for, when a person asked for it themselves. */
export const actingPerson = (actor: CallActor): string | undefined =>
  actor.personActed === true
    ? (actor.actorUserId ?? actor.ownerUserId)
    : undefined;

/** What one operation answers: its value, or one of its refusals. */
export type OperationAnswer =
  | { readonly value: unknown }
  | {
      readonly refused: PluginRefusal;
      readonly message: string;
      /** How DX_API's paths answered this refusal (refusal.ts). */
      readonly path?: { readonly status: number; readonly code: string };
      /** The input field the operation's schema refused, when one was. */
      readonly field?: string;
      /** A limit's refusal, as `limitRefusal` built it, for a limit's. */
      readonly limit?: LimitRefusal;
    };

type Input<Name extends PluginOperationName> = {
  readonly [Field in keyof PluginOperationInput<Name>]?: unknown;
};

export type Binding<Name extends PluginOperationName> = (
  call: OperationCall,
  input: Input<Name>,
) => Promise<unknown>;

const text = (value: unknown, fallback?: string) =>
  value === undefined && fallback !== undefined ? fallback : String(value);
/**
 * A timer's instance: `object` and `name` together, or neither for the
 * install's own timer. A `name` without `object` is refused rather than
 * taken as the install's timer.
 */
const instanceOf = (object: unknown, name: unknown) => {
  if (object === undefined && name !== undefined)
    throw refused(
      "bad_input",
      "A timer names its object's instance with object and name together; name alone names nothing.",
    );
  return object;
};

const record = (value: unknown) =>
  (value ?? {}) as Readonly<Record<string, unknown>>;

/** The call's host, which only code running inside dx has. */
const hostOf = (call: OperationCall) => {
  if (call.host === undefined)
    throw refused("wrong_context", "This operation runs only inside dx.");
  return call.host;
};

/** Runs one question to the install's storage and settings. */
const store = <A>(
  call: OperationCall,
  question: (
    store: PluginStoreShape,
    owner: { readonly pluginId: string; readonly repository: boolean },
  ) => Effect.Effect<A, PluginStoreRefused>,
): Promise<A> => {
  const layer = call.store;
  if (layer === undefined)
    throw refused(
      "wrong_context",
      "This call has no storage or settings: a screen reaches only its plugin's exports and views.",
    );
  return Effect.runPromise(
    Effect.gen(function* () {
      const plugins = yield* PluginStore;
      return yield* question(plugins, {
        pluginId: call.install.pluginId,
        repository: call.install.scope === "repository",
      }).pipe(
        Effect.map((value) => ({ value })),
        Effect.catch((error) => Effect.succeed({ refusal: error })),
      );
    }).pipe(Effect.provide(layer)),
  ).then((answer) => {
    if ("refusal" in answer) {
      const { refused: built } = answer.refusal;
      throw "limit" in built
        ? refused(built)
        : refused(built.refusal, built.message);
    }
    return answer.value;
  });
};

/** The install's key-value storage, which a draft does not have. */
const storage = <A>(
  call: OperationCall,
  question: Parameters<typeof store<A>>[1],
): Promise<A> => {
  // A draft is no install: it keeps its state in its own folder.
  if (call.install.draft !== undefined)
    throw refused(
      "wrong_context",
      "A draft plugin has no ctx.storage: keep its state in a file in its folder, or keep the plugin to use ctx.storage.",
    );
  return store(call, question);
};

/** A program-form reply from dx's install actions, as a value or refusal. */
/** A function's reply refused the call from this HTTP status on. */
const HTTP_REFUSED_FROM = 400;

const fromReply = async <A>(
  reply: Promise<{
    readonly status: number;
    readonly body: unknown;
    readonly audit?: Readonly<Record<string, unknown>>;
  }>,
  read: (body: Record<string, unknown>) => A,
): Promise<A | Audited<A>> => {
  const settled = await reply;
  const body = (settled.body ?? {}) as Record<string, unknown>;
  if (settled.status >= HTTP_REFUSED_FROM) {
    const error = body.error as
      | { readonly code?: unknown; readonly message?: unknown }
      | undefined;
    const code = typeof error?.code === "string" ? error.code : "failed";
    throw passOn(
      plainRefusalOfCode(error?.code),
      typeof error?.message === "string" ? error.message : "dx refused it.",
      { status: settled.status, code },
      // The function's own reason, as its rows recorded it.
      { reason: code },
    );
  }
  const value = read(body);
  return settled.audit === undefined
    ? value
    : audited(value, { detail: settled.audit });
};

/** The dispatcher's admission for a binding that admits its own rates. */
const admissionOf = (call: OperationCall): RateAdmissionPoints => {
  if (call.admitRates === undefined || call.admitInCall === undefined)
    throw new Error("Only Core's dispatcher runs this binding.");
  return { inCall: call.admitInCall, windows: call.admitRates };
};
const admitRatesOf = (call: OperationCall) => admissionOf(call).windows;

/**
 * Where a binding admits its operation's rates (`admittedBy: "binding"`):
 * each answers the refusal's text when a budget is full.
 */
export interface RateAdmissionPoints {
  /** The call's own budgets: synchronous, so before any wait. */
  readonly inCall: () => LimitRefusal | undefined;
  /** The windows, where the call starts using them. */
  readonly windows: () => Promise<string | undefined>;
}

/** The install a Thread or identity action acts for: never a repository's. */
const actingInstall = async (call: OperationCall) => {
  const requests = await import("../services/requests.js");
  const install = requests.actingInstallOf(call.install);
  if (install === undefined)
    throw refused(
      "wrong_context",
      "A repository's plugin has no install to act for.",
    );
  return { requests, install };
};

/** Each operation's one function in Core. A missing one fails to compile. */
/** `files.*`, from their own folder, loaded on the first call. */
const files =
  <
    Name extends keyof Awaited<
      typeof import("../files/bindings.js")
    >["filesBindings"],
  >(
    name: Name,
  ): Binding<Name> =>
  async (call, input) =>
    (await import("../files/bindings.js")).filesBindings[name](
      call,
      input as never,
    );

const BINDINGS: { readonly [Name in PluginOperationName]: Binding<Name> } = {
  "files.put": files("files.put"),
  "files.get": files("files.get"),
  "files.list": files("files.list"),
  "files.delete": files("files.delete"),
  "files.putMany": files("files.putMany"),
  "files.deleteMany": files("files.deleteMany"),
  "files.upload": files("files.upload"),
  log: (call, { level, message, data }) =>
    hostOf(call).log(text(level), text(message), data ?? {}),
  "storage.get": (call, { key }) =>
    storage(call, (plugins, owner) => plugins.get(owner, text(key))),
  "storage.set": (call, { key, value }) =>
    storage(call, (plugins, owner) =>
      plugins.set(owner, text(key), value ?? null),
    ),
  "storage.delete": (call, { key }) =>
    storage(call, (plugins, owner) => plugins.delete(owner, text(key))),
  "storage.list": (call, { prefix }) =>
    storage(call, (plugins, owner) => plugins.list(owner, text(prefix, ""))),
  // With `object`, an object instance's timers (plugins/objects/client.ts);
  // without, the install's own (plugins/timers/client.ts).
  "timers.set": async (call, { timer, at, data, object, name }) =>
    instanceOf(object, name) === undefined
      ? (await import("../timers/client.js")).setInstallTimer(
          call.bindings,
          call.db,
          call.install,
          { timer: text(timer), at: Number(at), data },
        )
      : (await import("../objects/client.js")).setObjectTimer(
          call.bindings,
          call.db,
          call.install,
          {
            object: text(object),
            name: text(name, ""),
            timer: text(timer),
            at: Number(at),
            data,
          },
        ),
  "timers.cancel": async (call, { timer, object, name }) =>
    instanceOf(object, name) === undefined
      ? (await import("../timers/client.js")).cancelInstallTimer(
          call.bindings,
          call.install,
          text(timer),
        )
      : (await import("../objects/client.js")).cancelObjectTimer(
          call.bindings,
          call.db,
          call.install,
          { object: text(object), name: text(name, ""), timer: text(timer) },
        ),
  "timers.list": async (call, { state, object, name }) => {
    const only = state === "pending" || state === "failed" ? state : undefined;
    return instanceOf(object, name) === undefined
      ? (await import("../timers/client.js")).listInstallTimers(
          call.bindings,
          call.install,
          only,
        )
      : (await import("../objects/client.js")).listObjectTimers(
          call.bindings,
          call.db,
          call.install,
          { object: text(object), name: text(name, ""), state: only },
        );
  },
  "objects.call": async (call, { object, name, method, args }) =>
    (await import("../objects/client.js")).callObject(
      call.bindings,
      call.db,
      call.install,
      {
        object: text(object),
        name: text(name),
        method: text(method),
        args,
      },
      // A screen's call passes admitCaller as its viewer; a `"web"` call
      // without one is refused, never taken for the plugin's own code.
      call.runtime === "web"
        ? (call.viewer ??
            (() => {
              throw refused(
                "not_granted",
                "A screen's call reaches a plugin object only for the person viewing it.",
              );
            })())
        : undefined,
    ),
  "objects.list": async (call, { object, prefix, cursor }) =>
    (await import("../objects/client.js")).listObjects(
      call.bindings,
      call.db,
      call.install,
      {
        object: text(object),
        prefix: prefix === undefined ? undefined : text(prefix),
        cursor: cursor === undefined ? undefined : text(cursor),
      },
    ),
  "objects.delete": async (call, { object, name }) =>
    (await import("../objects/client.js")).deleteObject(
      call.bindings,
      call.db,
      call.install,
      { object: text(object), name: text(name) },
    ),
  "settings.get": (call) =>
    store(call, (plugins) =>
      plugins.settings({
        pluginId: call.install.pluginId,
        settings: call.install.code.settings,
        ...(call.install.scope === "repository"
          ? {}
          : {
              reach: {
                scope: call.install.scope,
                id: call.install.targetId,
              },
            }),
      }),
    ),
  fetch: (call, { url, init }) =>
    hostOf(call).fetch(
      text(url),
      record(init) as Parameters<PluginHost["fetch"]>[1],
    ),
  "secrets.get": (call, { name }) => hostOf(call).secret(text(name)),
  "secrets.set": (call, { name, value }) =>
    hostOf(call).setSecret(text(name), text(value)),
  "secrets.delete": (call, { name }) => hostOf(call).deleteSecret(text(name)),
  "tools.call": (call, { name, input }) =>
    hostOf(call).callTool(text(name), record(input)),
  "ai.generate": (call, input) =>
    hostOf(call).generate(input as Parameters<PluginHost["generate"]>[0]),
  "views.set": async (call, { viewId, path, value }) => {
    const { install, bindings } = call;
    if (install.scope === "repository")
      throw refused(
        "wrong_context",
        "A plugin a repository carries has no views.",
      );
    const write = {
      install,
      viewId: text(viewId),
      path: text(path, ""),
      value,
    };
    // A draft keeps its views' state with it, in its Thread's object.
    const result = await (install.draft !== undefined
      ? (await import("../drafts/views.js")).setDraftViewState(bindings, write)
      : setPluginViewState(bindings, write));
    if (!result.ok)
      throw result.code === "too-large"
        ? refused(result.limit, { status: 413, code: result.code })
        : passOn(plainRefusalOfCode(result.code), result.message, {
            status:
              result.code === "unknown-view"
                ? 404
                : result.code === "busy"
                  ? 429
                  : 400,
            code: result.code,
          });
    return result.version;
  },
  "views.get": async (call, { viewId, path }) => {
    const { install, db, bindings } = call;
    const id = text(viewId);
    if (install.scope === "repository" || dataViewOf(install, id) === undefined)
      throw refused(
        "not_found",
        `${install.name} has no view ${JSON.stringify(id)}; declare each in the manifest's views.`,
      );
    const stored =
      install.draft !== undefined
        ? await (await import("../drafts/views.js")).readDraftViewState(
            bindings,
            install.draft.threadId,
            install.name,
            id,
          )
        : await readPluginViewState(db, install.pluginId, id);
    const state = stored?.state ?? null;
    const at = text(path, "");
    return at === "" ? state : (readStatePath(state, at) ?? null);
  },
  "exports.call": async (call, { fn, args }) => {
    const { runViewFunction, viewFunctionOf, notExportedMessage } =
      await import("../views/view-call.js");
    const { install, actor } = call;
    const name = text(fn);
    const rowOf = (
      outcome: PluginAuditOutcome,
      detail: Readonly<Record<string, unknown>>,
    ) => ({
      pluginId: install.pluginId,
      pluginName: install.name,
      pluginVersion: install.version,
      scope: install.scope,
      ownerUserId: actor.ownerUserId,
      ...(actor.requestId === undefined ? {} : { requestId: actor.requestId }),
      action: PLUGIN_OPERATIONS["exports.call"].audit.action,
      target: name.slice(0, 256),
      outcome,
      detail,
    });
    const row = (
      outcome: PluginAuditOutcome,
      detail: Readonly<Record<string, unknown>>,
    ) => insertPluginAudit(call.db, rowOf(outcome, detail));
    if (viewFunctionOf(install, name) === undefined) {
      await row("rejected", { refusal: "not_found" });
      throw refused("not_found", notExportedMessage(install, name));
    }
    // Written before the plugin runs, and the call stops when it cannot be
    // written, so no screen's call goes unaudited.
    await insertPluginAuditOrThrow(call.db, rowOf("success", {}));
    const ran = await runViewFunction({
      db: call.db,
      bindings: call.bindings,
      install,
      fn: name,
      args: args ?? {},
      // On a page the viewer is the call's owner (data-routes.ts).
      ownerUserId: actor.ownerUserId,
      ...(actor.requestId === undefined ? {} : { requestId: actor.requestId }),
      ...(call.waitUntil === undefined ? {} : { waitUntil: call.waitUntil }),
    }).catch(async (error: unknown) => {
      // A program's call that threw rather than answered still ends its row.
      await row("failed", {
        reason:
          error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
      throw error;
    });
    if (ran.ok) return ran.value ?? null;
    await row("failed", {
      reason: ran.reason,
      ...(ran.runtime === undefined ? {} : { runtime: ran.runtime }),
    });
    throw refused("call_failed", ran.message);
  },
  "threads.create": (call, input) => hostOf(call).createThread(input),
  "threads.open": async (call, input) => {
    const { requests, install } = await actingInstall(call);
    return fromReply(
      requests.openInstallThread(
        call.threads,
        call.bindings,
        call.db,
        install,
        { ...input },
        admitRatesOf(call),
      ),
      (body) => ({
        threadId: String(body.threadId),
        url: String(body.url),
        created: body.created === true,
      }),
    );
  },
  "threads.post": async (call, { threadId, text: body, wake }) => {
    const { requests, install } = await actingInstall(call);
    return fromReply(
      requests.postInstallThread(
        call.threads,
        call.db,
        install,
        text(threadId),
        { text: body, wake: wake === true },
      ),
      () => undefined,
    );
  },
  "threads.info": (call, { threadId }) => hostOf(call).threadInfo(threadId),
  "threads.messages": (call, { threadId, options }) =>
    hostOf(call).threadMessages(threadId, record(options)),
  "threads.append": (call, { threadId, text: body, note }) =>
    hostOf(call).threadPost(threadId, body, note, admissionOf(call)),
  "thread.createQuickAction": (call, { action }) =>
    hostOf(call).createQuickAction(record(action)),
  "thread.removeQuickAction": (call, { id }) =>
    hostOf(call).removeQuickAction(text(id)),
  "ui.prompt": (call, { kind, options }) =>
    hostOf(call).uiPrompt(kind as PromptKind, record(options)),
  "ui.notify": (call, { message, level }) =>
    hostOf(call).uiNotify(text(message), level ?? "info", admissionOf(call)),
  exec: (call, { command, cwd, timeoutMs }) => {
    // On the Orb host the process runs the command and streams it; dx
    // admits it here, with the Worker host's checks.
    if (call.runtime === "orb") {
      if (call.shellAdmit === undefined)
        throw refused(
          "wrong_context",
          "Commands on the Orb host run only through ctx.$.",
        );
      return call.shellAdmit({ command, cwd, timeoutMs });
    }
    return hostOf(call).exec({
      command: text(command),
      ...(cwd === undefined ? {} : { cwd }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  },
  "host.call": (call, { kind, fn, args }) =>
    hostOf(call).hostCall(text(kind), text(fn), args ?? null),
  "events.emit": async (call, { name, data, key }) => {
    const [{ emitPluginEvent, runningChainOf }, { PluginHost }] =
      await Promise.all([import("../events/outbox.js"), import("./host.js")]);
    return emitPluginEvent(
      call.db,
      {
        install: call.install,
        // Code inside dx carries its chain on its host; a program's emit
        // joins the chain of a delivery it is running.
        chain:
          call.host === undefined
            ? await runningChainOf(call.db, call.install.pluginId)
            : PluginHost.eventChainOf(call.host),
      },
      { name: text(name), data, key: text(key) },
    );
  },
  "plugins.call": (call, { plugin, fn, args, budgetMs }) =>
    hostOf(call).pluginCall(text(plugin), text(fn), args ?? null, budgetMs),
  "agents.run": (call, { definition, message, options }) =>
    hostOf(call).runAgent(definition, text(message), record(options)),
  "triggers.url": (call, { name }) => hostOf(call).triggerUrl(text(name)),
  "notifications.send": (call, input) => hostOf(call).notificationsSend(input),
  "notifications.outcome": (call, input) =>
    hostOf(call).notificationsOutcome(input),
  "notifications.respond": (call, input) =>
    hostOf(call).notificationsRespond(input),
  "asks.get": (call, { id }) => hostOf(call).asksGet(text(id)),
  "asks.update": (call, { id, ...options }) =>
    hostOf(call).asksUpdate(text(id), options),
  "asks.answer": (call, { id, ...options }) =>
    hostOf(call).asksAnswer(text(id), options),
  "asks.close": (call, { id }) => hostOf(call).asksClose(text(id)),
  "accounts.complete": (call, input) => hostOf(call).accountsComplete(input),
  "conversations.receive": async (call, input) => {
    const { install } = call;
    if (install.scope === "repository" || install.draft !== undefined)
      throw refused(
        "wrong_context",
        "Only an installed plugin receives conversations: links go through an install.",
      );
    // Handed in where the call entered Core, never built here per call.
    const accounts = call.accounts;
    if (accounts === undefined)
      throw refused("unavailable", "This plugin call has no linked accounts.");
    const [conversations, linked, threads, auth, access, sharing, projects] =
      await Promise.all([
        import("../../conversations/receive.js"),
        import("../../notifications/notifications.js"),
        import("../../threads/threads.js"),
        import("../../auth/requirements.js"),
        import("../../thread-sharing/access.js"),
        import("../../thread-sharing/service.js"),
        import("../../projects/access.js"),
      ]);
    const origin = await Effect.runPromise(
      auth.loadAuthenticationRequirements(call.bindings),
    )
      .then((requirements) => new URL(requirements.authUrl).origin)
      .catch(() => "");
    return conversations.receiveConversationMessage(
      {
        db: call.db,
        threads: (question) => threads.withThreads(call.threads, question),
        actorOf: threads.ownerPrincipal,
        accounts: (question) => linked.askLinkedAccounts(accounts, question),
        // A member's message from the channel passes the check a
        // contributor's message in dx passes.
        sharedAccess: async (threadId, userId) =>
          (await access.findSharedThreadGrant(call.db, threadId, userId))
            ?.access,
        projectsNamed: (query) => projects.projectsNamed(call.db, query),
        ownerWorkspace: (userId) =>
          sharing.ownerWorkspaceId(call.db, userId as UserId),
        shareWithWorkspace: (share) =>
          sharing.shareChannelThread(call.db, {
            threadId: share.threadId as ThreadId,
            ownerUserId: share.ownerUserId as UserId,
            workspaceId: share.workspaceId,
          }),
        origin,
        runReply: linked.conversationReplyRunner({
          db: call.db,
          runEvent: (provider, event, payload, timeoutMs) =>
            linked.runProviderEvent(
              call.bindings,
              call.db,
              provider,
              event,
              payload,
              timeoutMs,
            ),
        }),
        ...(call.waitUntil === undefined ? {} : { waitUntil: call.waitUntil }),
      },
      {
        pluginId: install.pluginId,
        scope: install.scope,
        targetId: install.targetId,
        kinds: (install.code.channels ?? [])
          .filter(channelReceives)
          .map(({ kind }) => kind),
      },
      // The dispatcher checked it against the operation's schema.
      input as ReceiveInput,
    );
  },
  "identity.token": async (call, { audience, ttlSeconds }) => {
    const { requests, install } = await actingInstall(call);
    return fromReply(
      requests.issueInstallToken(
        call.bindings,
        call.db,
        install,
        {
          audience,
          ...(ttlSeconds === undefined || ttlSeconds === null
            ? {}
            : { ttlSeconds }),
        },
        call.runtime === "program" ? "service" : "function",
      ),
      (body) => ({
        token: String(body.token),
        expiresAt: Number(body.expiresAt),
      }),
    );
  },
  "mcp.servers": async (call) => {
    if (call.install.code.service?.mcp === undefined)
      throw refused("not_found", "This plugin's program runs no MCP servers.");
    return {
      servers: await pluginMcpServerEntries(call.db, call.install.pluginId),
    };
  },
};

/**
 * The grants of a program on a plugin Orb: what its install was granted,
 * outside any Thread. A program is always a personal or workspace install.
 */
export const programGrants = (
  install: PluginInstallRecord,
): PluginCallGrants => {
  // A program's own install actions, from its manifest as code inside dx
  // has them (host.ts, pluginCallInfo): never a repository's plugin, which
  // nobody installed.
  const threads = new Set(pluginThreadGrants(install.code.permissions.threads));
  const installed = install.scope !== "repository";
  return {
    network: false,
    secrets: false,
    tools: false,
    ai: false,
    prompt: false,
    notify: false,
    quickActions: false,
    threads: false,
    shell: false,
    threadRead: false,
    threadPost: false,
    agents: false,
    // A view the manifest does not declare is not_found, as the paths said.
    viewState: true,
    threadOpen: installed && threads.has("create"),
    threadPostOwn: installed && (threads.has("create") || threads.has("post")),
    identity: installed,
    events: (install.code.events ?? []).length > 0,
    // `POST /timers/<timer>` reaches it only when its manifest lists
    // `timer.fired`, as for function code; an object's timers fire its
    // class's `onTimer` (the bindings below tell them apart).
    timers:
      installed &&
      (install.code.permissions.hooks.includes("timer.fired") ||
        (install.code.objects ?? []).length > 0),
    // Its own objects: an install that declares any. Whether the deployment
    // runs them is the binding's to say (plugins/objects/capability.ts).
    objects: installed && (install.code.objects ?? []).length > 0,
    // Its own files, in base64 over DX_API.
    files: installed && install.code.permissions.files !== undefined,
  };
};

/**
 * The grants of a plugin's screen calling through
 * `POST /v1/plugins/:installId/calls/:operation`: its own view state, and
 * its own functions only when the active version declares a screen
 * (wiki/plugin-screens-design.md, "How a screen calls dx"). Nothing that
 * acts with the install's grants: whoever opens a screen can call these.
 */
export const screenGrants = (
  install: PluginInstallRecord,
): PluginCallGrants => ({
  network: false,
  secrets: false,
  tools: false,
  ai: false,
  prompt: false,
  notify: false,
  quickActions: false,
  threads: false,
  shell: false,
  threadRead: false,
  threadPost: false,
  agents: false,
  viewState: install.scope !== "repository",
  screens: install.scope !== "repository" && declaresScreen(install.code),
  // Its own objects' methods marked `web: true` (plugins/objects/client.ts).
  objects:
    install.scope !== "repository" &&
    install.draft === undefined &&
    (install.code.objects ?? []).length > 0,
  // A person's upload through the install's files route, for a manifest
  // that takes uploads (wiki/plugin-files-design.md, section 3).
  fileUploads:
    install.scope !== "repository" &&
    install.code.permissions.files?.uploads === true,
});

const isRefusal = (code: unknown): code is PluginRefusal =>
  typeof code === "string" && Object.hasOwn(PLUGIN_REFUSALS, code);

/**
 * What a binding threw, as the refusal it names: its own, or a dx module's
 * (`PluginOperationRefusal`). Any other thrown object is no refusal, even
 * with a `refusal` field.
 */
const refusalOf = (error: unknown) => {
  if (error instanceof PluginRefused) return error.code;
  if (!(error instanceof PluginOperationRefusal)) return undefined;
  const code =
    typeof error.refusal === "string" ? error.refusal : error.refusal.refusal;
  return isRefusal(code) ? code : undefined;
};

/**
 * Each plugin call's own counts (`by: "call"` rates), kept with the call's
 * host and gone with it. A program has no host, so none apply to it.
 */
const CALL_COUNTS = new WeakMap<PluginHost, CallCounts>();
const callCountsOf = (call: OperationCall) => {
  if (call.host === undefined) return undefined;
  const counts = CALL_COUNTS.get(call.host) ?? new Map<string, number>();
  CALL_COUNTS.set(call.host, counts);
  return counts;
};

/**
 * The limit's refusal a check in the table carries for its failure
 * (`dx/refusal` in its annotations, such as `textOfAtMost`'s), when one
 * does: built in the table with `limitRefusal`.
 */
const refusalInSchemaIssue = (
  cause: Cause.Cause<unknown>,
): LimitRefusal | undefined => {
  const issue = (Cause.squash(cause) as { readonly issue?: unknown }).issue;
  const visit = (node: unknown): LimitRefusal | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const value = node as {
      readonly filter?: { readonly annotations?: Record<string, unknown> };
      readonly issue?: unknown;
      readonly issues?: ReadonlyArray<unknown>;
    };
    const named = value.filter?.annotations?.["dx/refusal"] as
      | LimitRefusal
      | undefined;
    if (
      typeof named === "object" &&
      named !== null &&
      isRefusal(named.refusal) &&
      typeof named.message === "string"
    )
      return named;
    for (const child of [value.issue, ...(value.issues ?? [])]) {
      const found = visit(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(issue);
};

/** The top-level input field a schema refused, when the issue names one. */
const fieldOfSchemaIssue = (
  cause: Cause.Cause<unknown>,
): string | undefined => {
  const issue = (Cause.squash(cause) as { readonly issue?: unknown }).issue;
  const visit = (node: unknown): string | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const value = node as {
      readonly path?: ReadonlyArray<unknown>;
      readonly issue?: unknown;
      readonly issues?: ReadonlyArray<unknown>;
    };
    // A pointer issue carries the path to what it refused.
    if (Array.isArray(value.path) && typeof value.path[0] === "string")
      return value.path[0];
    for (const child of [value.issue, ...(value.issues ?? [])]) {
      const found = visit(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(issue);
};

/** What a schema refused, as one line: `Expected "start" | "end" at ["options"]["from"]`. */
const schemaIssueOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return (error instanceof Error ? error.message : String(error))
    .replace(/\s*\n\s*/g, " ")
    .slice(0, 500);
};

/**
 * The input as an operation's schema reads it: an optional field set to
 * `null` or `undefined` is absent, at any depth of nested objects and
 * arrays, and in every object a union may be, and a required field that
 * takes anything (`unknown`) and is missing is `undefined`, since an
 * `undefined` value does not survive the trip from plugin code. A required
 * field set to `null` stays as it is, for the schema to refuse or take (an
 * ask's `deadline: null` clears it). A field optional in one member of a
 * union and required in another stays, so no member loses what it needs.
 */
export const withAbsentOptionals = (ast: unknown, value: unknown): unknown => {
  if (Array.isArray(value)) {
    const items = arrayItemsOf(ast);
    return items.length === 0
      ? value
      : value.map((item) => withAbsentOptionals(unionOf(items), item));
  }
  if (value === null || typeof value !== "object") return value;
  const members = objectsOf(ast);
  if (members.length === 0) return value;
  const out: Record<string, unknown> = {
    ...(value as Record<string, unknown>),
  };
  const names = new Set(
    members.flatMap(({ propertySignatures }) =>
      propertySignatures.flatMap(({ name }) =>
        typeof name === "string" ? [name] : [],
      ),
    ),
  );
  for (const name of names) {
    const signatures = members.flatMap(({ propertySignatures }) =>
      propertySignatures.filter((property) => property.name === name),
    );
    const optional = signatures.every(
      (property) => property.type?.context?.isOptional === true,
    );
    if (!(name in out)) {
      if (
        !optional &&
        signatures.some((property) => property.type?._tag === "Unknown")
      )
        out[name] = undefined;
      continue;
    }
    if (optional && (out[name] === null || out[name] === undefined))
      delete out[name];
    else
      out[name] = withAbsentOptionals(
        unionOf(signatures.map((property) => property.type)),
        out[name],
      );
  }
  return out;
};

interface ObjectsAst {
  readonly propertySignatures: ReadonlyArray<{
    readonly name: unknown;
    readonly type?: {
      readonly _tag?: string;
      readonly context?: { readonly isOptional?: boolean };
    };
  }>;
}

interface AstNode {
  readonly _tag?: string;
  readonly types?: ReadonlyArray<unknown>;
  readonly elements?: ReadonlyArray<unknown>;
  readonly rest?: ReadonlyArray<unknown>;
}

/** Several ASTs read as one: a union of them, or the one. */
const unionOf = (asts: ReadonlyArray<unknown>): unknown =>
  asts.length === 1 ? asts[0] : { _tag: "Union", types: asts };

/** Every object schema an AST is, or may be as a member of a union. */
const objectsOf = (ast: unknown): ReadonlyArray<ObjectsAst> => {
  const node = ast as AstNode | null;
  if (node?._tag === "Objects") return [node as unknown as ObjectsAst];
  if (node?._tag === "Union") return (node.types ?? []).flatMap(objectsOf);
  return [];
};

/** The item schemas of every array an AST is, or may be in a union. */
const arrayItemsOf = (ast: unknown): ReadonlyArray<unknown> => {
  const node = ast as AstNode | null;
  if (node?._tag === "Arrays")
    return [...(node.elements ?? []), ...(node.rest ?? [])];
  if (node?._tag === "Union") return (node.types ?? []).flatMap(arrayItemsOf);
  return [];
};

/** Runs one operation for `call`, answering its value or a refusal. */
export const dispatchPluginOperation = async (
  call: OperationCall,
  name: unknown,
  input: unknown,
  /**
   * The operation's binding. Core passes none, and runs BINDINGS; the
   * table's test passes a stub to see the input every binding is handed.
   */
  bindingOf: (name: PluginOperationName) => Binding<PluginOperationName> = (
    operationName,
  ) => BINDINGS[operationName] as Binding<PluginOperationName>,
): Promise<OperationAnswer> => {
  const operation = pluginOperation(name);
  if (
    operation === undefined ||
    !(operation.runtimes as ReadonlyArray<PluginRuntime>).includes(call.runtime)
  )
    return {
      refused: "not_found",
      message: `dx has no plugin operation ${typeof name === "string" ? JSON.stringify(name) : String(name)} here.`,
    };
  let fields: unknown =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? input
      : {};
  // A storage-only hook's handler reaches what the table marks for it,
  // whatever the manifest grants.
  if (
    call.storageOnly === true &&
    (operation as { readonly storageOnly?: true }).storageOnly !== true
  ) {
    await auditRow(call, operation, record(fields)).refusedBefore(
      "wrong_context",
    );
    return {
      refused: "wrong_context",
      message: `${operation.name} does not run here: this hook's handlers reach only the plugin's own storage, settings, and log.`,
    };
  }
  // The grant first: a call the install may not make learns nothing of
  // the operation's input.
  if (operation.grant !== undefined && call.grants[operation.grant] !== true) {
    const message = `${call.install.name} was not granted ${operation.name}.`;
    await auditRow(call, operation, record(fields)).refusedBefore(
      "not_granted",
    );
    return { refused: "not_granted", message };
  }
  // Then the operation's input schema, for every call. A program's JSON
  // comes from outside dx: a field the operation does not take is refused,
  // not dropped.
  const strict = call.input === "strict";
  // An optional field set to null or undefined is absent, as plugin code
  // means it, for the schema and for the binding: a binding never sees a
  // null where the table says a field may be left out.
  const given = withAbsentOptionals(
    operation.input.ast,
    strict ? (input ?? {}) : fields,
  );
  const decoded = Schema.decodeUnknownExit(
    operation.input as Schema.Codec<unknown>,
    { onExcessProperty: strict ? "error" : "ignore" },
  )(given);
  if (Exit.isFailure(decoded)) {
    // A length check in the table carries its limit's refusal; any other
    // misfit is `bad_input`.
    const named = refusalInSchemaIssue(decoded.cause);
    const limit =
      named !== undefined &&
      (operation.refusals as ReadonlyArray<PluginRefusal>).includes(
        named.refusal,
      )
        ? named
        : undefined;
    const refusal: PluginRefusal = limit?.refusal ?? "bad_input";
    await auditRow(call, operation, record(fields)).refusedBefore(refusal);
    const field = fieldOfSchemaIssue(decoded.cause);
    return {
      refused: refusal,
      message:
        limit === undefined
          ? `${operation.name} takes other input: ${schemaIssueOf(decoded.cause)}`
          : `${operation.name} takes other input: ${field === undefined ? "" : `${field} is too long. `}${limit.message}`,
      ...(field === undefined ? {} : { field }),
      ...(limit === undefined ? {} : { limit }),
    };
  }
  fields = strict ? decoded.value : given;
  // What the code puts where the agent or a person reads it (a Thread, a
  // card, a notification) never carries a trigger's URL: the code may hold
  // its own (ctx.triggers.url), and only the owner's card shows one (#2422).
  if ((operation as { readonly shown?: true }).shown === true)
    fields = redactTriggerCapabilities(fields);
  const row = auditRow(call, operation, record(fields));
  // The operation's rates, counted here for every runtime. Most are
  // admitted before the binding runs; those marked `admittedBy: "binding"`
  // when the binding starts using them, after its own checks. A call's own
  // counts are taken before any wait, so operations a plugin starts
  // together share them in order. A call refused, failed, or whose answer
  // used none of a rate (`keep`) gives its count back. A rate whose `when`
  // this input does not match, or whose `runtimes` leave out the call's,
  // passes the call by.
  // A rate that reads a guard is admitted against the deployment's number
  // (`guard(name)`), which the operator may raise in DX_PLUGIN_GUARDS.
  const rates = countedRates(
    (
      ((operation as { readonly rates?: ReadonlyArray<PluginOperationRate> })
        .rates ?? []) as ReadonlyArray<PluginOperationRate>
    ).filter(
      (rate) =>
        (rate.runtimes?.includes(call.runtime) ?? true) &&
        (rate.when?.(record(fields)) ?? true),
    ),
    (name) => guard(call.bindings, name),
  );
  const byBinding = rates.filter((rate) => rate.admittedBy === "binding");
  const upfront = rates.filter((rate) => rate.admittedBy !== "binding");
  const counts = callCountsOf(call);
  const rateCall = {
    pluginId: call.install.pluginId,
    personId: call.actor.actorUserId ?? call.actor.ownerUserId,
    ...(call.actor.threadId === undefined
      ? {}
      : { callingThreadId: call.actor.threadId }),
    input: record(fields),
  };
  const inCall: Array<PluginCountedRate> = [];
  const windows: Array<AdmittedRate> = [];
  let bindingAdmitted = false;
  const release = async (keep: (rate: PluginCountedRate) => boolean) => {
    releaseInCall(
      counts,
      inCall.filter((rate) => !keep(rate)),
    );
    await releaseRates(
      call.db,
      windows.filter(({ rate }) => !keep(rate)),
    ).catch(() => undefined);
  };
  /** Admits `admitting`; the limit's refusal when one is full. */
  const admitSync = (admitting: ReadonlyArray<PluginCountedRate>) => {
    const own = admitInCall(counts, admitting);
    if ("refused" in own)
      return limitRefusal(
        "limit_reached",
        own.refused.max,
        own.refused.refusal,
      );
    inCall.push(...own.admitted);
    return undefined;
  };
  const admitWindows = async (admitting: ReadonlyArray<PluginCountedRate>) => {
    const admission = await admitRates(call.db, admitting, rateCall);
    if ("refused" in admission)
      return admission.refused.refusal(
        admission.refused.max.toLocaleString("en-US"),
      );
    windows.push(...admission.admitted);
    return undefined;
  };
  const bound: OperationCall = {
    ...call,
    admitInCall: () => {
      bindingAdmitted = true;
      return admitSync(byBinding);
    },
    admitRates: () => {
      bindingAdmitted = true;
      return admitWindows(byBinding);
    },
  };
  const binding = bindingOf(operation.name);
  try {
    const full = admitSync(upfront);
    if (full !== undefined)
      throw refused(full, { status: 429, code: "limit-reached" });
    const spent = await admitWindows(upfront);
    if (spent !== undefined)
      throw refused("rate_limited", spent, {
        status: 429,
        code: "rate-limited",
      });
    const answered = await binding(bound, fields as Input<PluginOperationName>);
    const value = answered instanceof Audited ? answered.value : answered;
    // An answer a binding-admitted rate counts, with no admission, is a bug.
    if (
      !bindingAdmitted &&
      byBinding.some((rate) => rate.keep === undefined || rate.keep(value))
    )
      throw new Error(
        `${operation.name} answered without admitting its rates.`,
      );
    // Never turns a success into a failure: a count not given back only
    // lasts its window.
    await release((rate) => rate.keep === undefined || rate.keep(value));
    if (answered instanceof Audited) {
      await row.succeeded(answered.detail, answered.target);
      return { value };
    }
    await row.succeeded();
    return { value };
  } catch (error) {
    // A rate marked `spentOnFailure` keeps the failed call's count.
    await release((rate) => rate.spentOnFailure === true);
    const code = refusalOf(error);
    const message = error instanceof Error ? error.message : String(error);
    if (
      code !== undefined &&
      ((operation.refusals as ReadonlyArray<PluginRefusal>).includes(code) ||
        (DISPATCHER_REFUSALS as ReadonlyArray<PluginRefusal>).includes(code))
    ) {
      await row.refused(
        code,
        error instanceof PluginRefused ? error.audit : undefined,
      );
      const limit =
        error instanceof PluginRefused
          ? error.limit
          : error instanceof PluginOperationRefusal &&
              typeof error.refusal === "object"
            ? error.refusal
            : undefined;
      return {
        refused: code,
        message,
        ...(error instanceof PluginRefused && error.path !== undefined
          ? { path: error.path }
          : {}),
        ...(limit === undefined ? {} : { limit }),
      };
    }
    // Not one of the operation's refusals: a bug, passed on as it is.
    await row.failed(message);
    throw error;
  }
};

/** Refusals that say dx failed the call, not that it refused the plugin. */
const DX_FAILED: ReadonlySet<PluginRefusal> = new Set([
  "failed",
  "call_failed",
  "unavailable",
  "timed_out",
]);

/**
 * The call's row in the plugin audit, as its operation's `audit` in the
 * table says: written here when the call ends, except the rows the table
 * says the operation's own function writes. An operation with no `audit`
 * writes none. A row that cannot be written is logged, never thrown.
 */
const auditRow = (
  call: OperationCall,
  operation: NonNullable<ReturnType<typeof pluginOperation>>,
  input: Readonly<Record<string, unknown>>,
) => {
  // The table's own entry, found by a name known only at run time, so its
  // static type is the general spec: its action, or the function choosing
  // it, is one of the table's audit actions (OperationAuditAction is read
  // from the same entries).
  const audit = operation.audit as
    | (Omit<PluginOperationAudit, "action"> & {
        readonly action:
          | OperationAuditAction
          | ((
              input: Readonly<Record<string, unknown>>,
            ) => OperationAuditAction);
      })
    | undefined;
  const byFunction = audit?.writtenByFunction?.rows;
  const write = async (
    outcome: PluginAuditOutcome,
    detail: Readonly<Record<string, unknown>> | undefined,
    reached?: string,
    /** The dispatcher refused it, so the function never saw it. */
    before = false,
  ) => {
    if (audit === undefined || (byFunction === "all" && !before)) return;
    const named =
      typeof audit.target === "function"
        ? audit.target(input)
        : typeof audit.target === "string"
          ? input[audit.target]
          : undefined;
    // A Thread operation that names no Thread reached the calling one.
    const target =
      reached ??
      (typeof named === "string" && named !== ""
        ? named
        : audit.target === "threadId"
          ? call.actor.threadId
          : undefined);
    await insertPluginAudit(call.db, {
      ...(call.actor.actorUserId === undefined
        ? {}
        : { actorUserId: call.actor.actorUserId }),
      ...(call.actor.requestId === undefined
        ? {}
        : { requestId: call.actor.requestId }),
      pluginId: call.install.pluginId,
      pluginName: call.install.name,
      pluginVersion: call.install.version,
      scope: call.install.scope,
      ownerUserId: call.actor.ownerUserId,
      ...(call.actor.threadId === undefined
        ? {}
        : { threadId: call.actor.threadId }),
      action:
        typeof audit.action === "function" ? audit.action(input) : audit.action,
      ...(target === undefined ? {} : { target: target.slice(0, 256) }),
      outcome,
      ...(detail === undefined ? {} : { detail }),
    }).catch(() => undefined);
  };
  return {
    succeeded: (detail?: Readonly<Record<string, unknown>>, target?: string) =>
      write("success", detail, target),
    refused: (
      code: PluginRefusal,
      detail?: Readonly<Record<string, unknown>>,
    ) =>
      write(DX_FAILED.has(code) ? "failed" : "rejected", {
        ...detail,
        refusal: code,
      }),
    /** A refusal before the binding ran: its input or its grant. */
    refusedBefore: (code: PluginRefusal) =>
      write("rejected", { refusal: code }, undefined, true),
    failed: (message: string) =>
      write("failed", { reason: message.slice(0, 300) }),
  };
};
