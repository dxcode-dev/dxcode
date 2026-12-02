/**
 * A small client for a plugin service's calls to dx (wiki/plugin-platform-direction.md
 * "Plugin services"). A service is any program; this helper is for one
 * written in JavaScript or TypeScript on Node 18 or later. It speaks the same
 * plain HTTP any language can: `DX_API` and `DX_TOKEN` from the environment
 * dxd gives the service. Each call is `POST $DX_API/<operation>` with the
 * operation's input as JSON, answered `{ "result": … }`, for each operation
 * dx's operation table serves a program (`PluginProgramOperation`).
 *
 * ```ts
 * import { serviceClient } from "@dxcode/plugin/service";
 * const dx = serviceClient();
 * const counts = (await dx.state.get<number[]>("counts")) ?? [];
 * await dx.state.set("counts", [...counts, 3]);
 * const { threadId, created } = await dx.threads.open({
 *   key: "errors-db-timeout",
 *   title: "Database timeouts jumped",
 *   prompt: "Errors went from 2 to 40 an hour. Find out why.",
 * });
 * ```
 */

import type {
  PluginOperationTypes,
  PluginProgramOperation,
} from "./operations.generated.js";

export interface ServiceThreadOpen {
  /** The same key returns the Thread already open for it. */
  readonly key?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly projectId?: string;
}

export interface ServiceClient {
  /**
   * Any operation dx serves a program, by its name in the operation table:
   * `POST $DX_API/<name>` with its input, answered with its output. The
   * methods below are shorthands for the common ones.
   *
   * ```ts
   * const { token } = await dx.call("identity.token", { audience: "https://cloud.example" });
   * ```
   */
  call<Name extends PluginProgramOperation>(
    name: Name,
    input: PluginOperationTypes[Name]["input"],
  ): Promise<PluginOperationTypes[Name]["output"]>;
  readonly state: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    keys(prefix?: string): Promise<ReadonlyArray<string>>;
  };
  readonly views: {
    set(viewId: string, path: string, value: unknown): Promise<number>;
  };
  readonly threads: {
    open(
      input: ServiceThreadOpen,
    ): Promise<{ threadId: string; url: string; created: boolean }>;
    /** A note by default; `wake: true` starts the agent (needs `post`). */
    post(
      threadId: string,
      text: string,
      options?: { readonly wake?: boolean },
    ): Promise<void>;
  };
  /** A cloud identity token whose subject names this install. */
  idToken(
    audience: string,
    ttlSeconds?: number,
  ): Promise<{ token: string; expiresAt: number }>;
}

export class ServiceRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const serviceClient = (
  environment: Readonly<Record<string, string | undefined>> = (
    globalThis as { process?: { env: Record<string, string | undefined> } }
  ).process?.env ?? {},
  /** The fetch it sends with; the global one unless a test passes its own. */
  send: (url: string, init: RequestInit) => Promise<Response> = (url, init) =>
    fetch(url, init),
): ServiceClient => {
  const api = environment.DX_API;
  const token = environment.DX_TOKEN;
  if (api === undefined || token === undefined)
    throw new Error("DX_API and DX_TOKEN are set only for a plugin service.");
  const call = async (name: string, input: unknown): Promise<unknown> => {
    const response = await send(`${api}/${name}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    const body = (text === "" ? {} : JSON.parse(text)) as {
      readonly result?: unknown;
      readonly error?: { readonly code?: string; readonly message?: string };
    };
    if (response.status >= 400)
      throw new ServiceRequestError(
        response.status,
        body.error?.code ?? "failed",
        body.error?.message ?? `dx answered ${response.status}.`,
      );
    return body.result;
  };
  return {
    call: call as ServiceClient["call"],
    state: {
      async get<T>(key: string) {
        return (await call("storage.get", { key })) as T | undefined;
      },
      async set(key, value) {
        await call("storage.set", { key, value: value ?? null });
      },
      async delete(key) {
        await call("storage.delete", { key });
      },
      async keys(prefix = "") {
        return (await call("storage.list", {
          prefix,
        })) as ReadonlyArray<string>;
      },
    },
    views: {
      async set(viewId, path, value) {
        return (await call("views.set", { viewId, path, value })) as number;
      },
    },
    threads: {
      async open(input) {
        return (await call("threads.open", input)) as {
          threadId: string;
          url: string;
          created: boolean;
        };
      },
      async post(threadId, text, options = {}) {
        await call("threads.post", {
          threadId,
          text,
          wake: options.wake === true,
        });
      },
    },
    async idToken(audience, ttlSeconds) {
      return (await call("identity.token", {
        audience,
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      })) as { token: string; expiresAt: number };
    },
  };
};
