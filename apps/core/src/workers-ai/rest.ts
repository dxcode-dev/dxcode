/**
 * Workers AI over Cloudflare's REST API, shaped like the `AI` binding's
 * `run()`, for Core off Cloudflare Workers (wiki/running-dx-off-cloudflare.md).
 * Same models and billing as the binding, so every `@cf/` model dx uses keeps
 * working. `url` is everything before the model name: the REST API
 * (`https://api.cloudflare.com/client/v4/accounts/<id>/ai/run`) or an AI
 * Gateway (`https://gateway.ai.cloudflare.com/v1/<id>/<gateway>/workers-ai`).
 *
 * Like the binding, `run()` answers a JSON model with its `result`, a stream
 * (`stream: true`) or binary output with the response body, and with
 * `returnRawResponse` the response itself. The binding's `gateway` option has
 * no REST equivalent and is ignored: point `url` at a gateway instead.
 */

export interface WorkersAiRest {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: {
      readonly returnRawResponse?: boolean;
      readonly signal?: AbortSignal;
      readonly extraHeaders?: Record<string, string>;
      readonly [option: string]: unknown;
    },
  ): Promise<unknown>;
}

export class WorkersAiRestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WorkersAiRestError";
  }
}

const failure = async (response: Response) => {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as {
      readonly errors?: ReadonlyArray<{ code?: unknown; message?: unknown }>;
    };
    const first = body.errors?.[0];
    if (first !== undefined)
      return new WorkersAiRestError(
        response.status,
        `Workers AI ${response.status}: ${String(first.code)}: ${String(first.message)}`,
      );
  } catch {
    // Not JSON: report the status alone.
  }
  return new WorkersAiRestError(
    response.status,
    `Workers AI ${response.status}${text === "" ? "" : `: ${text.slice(0, 200)}`}`,
  );
};

export const workersAiRest = (url: string, token: string): WorkersAiRest => ({
  async run(model, inputs, options = {}) {
    const response = await fetch(`${url.replace(/\/+$/, "")}/${model}`, {
      method: "POST",
      headers: {
        ...options.extraHeaders,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(inputs),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (options.returnRawResponse === true) return response;
    if (!response.ok) throw await failure(response);
    if (
      response.headers.get("content-type")?.startsWith("application/json") ===
      true
    ) {
      const body = (await response.json()) as {
        readonly success?: boolean;
        readonly result?: unknown;
      };
      if (body.success === false)
        throw new WorkersAiRestError(response.status, "Workers AI failed.");
      return body.result;
    }
    return response.body;
  },
});
