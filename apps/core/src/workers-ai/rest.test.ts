import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkersAiRestError, workersAiRest } from "./rest.js";

// What could go wrong with Workers AI over REST, each checked against a local
// server shaped like Cloudflare's: the model name joined to the URL wrongly,
// the token or extra headers not sent, a JSON answer not unwrapped from
// `result`, a stream buffered or parsed instead of handed back, a raw response
// not raw, and an error that hides Cloudflare's code and message.

let server: Server;
let base = "";
const seen: {
  url?: string;
  authorization?: string;
  trace?: string;
  body?: string;
}[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      seen.push({
        url: request.url,
        authorization: request.headers.authorization,
        trace: request.headers["x-trace"] as string | undefined,
        body,
      });
      if (request.url?.endsWith("/@cf/denied/model")) {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
            result: null,
          }),
        );
        return;
      }
      if (JSON.parse(body).stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end('data: {"response":"hi"}\n\ndata: [DONE]\n\n');
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result: { response: "hello" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/client/v4/accounts/acct/ai/run/`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("Workers AI over REST", () => {
  const ai = () => workersAiRest(base, "test-token");

  it("posts the inputs to the model's URL with the token and returns `result`", async () => {
    await expect(
      ai().run(
        "@cf/zai-org/glm-4.7-flash",
        { prompt: "x" },
        {
          extraHeaders: { "x-trace": "t1" },
        },
      ),
    ).resolves.toEqual({ response: "hello" });
    expect(seen.at(-1)).toEqual({
      url: "/client/v4/accounts/acct/ai/run/@cf/zai-org/glm-4.7-flash",
      authorization: "Bearer test-token",
      trace: "t1",
      body: '{"prompt":"x"}',
    });
  });

  it("hands back a stream unread, and a raw response as it came", async () => {
    const stream = await ai().run("@cf/m/stream", { stream: true });
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(await new Response(stream as ReadableStream).text()).toBe(
      'data: {"response":"hi"}\n\ndata: [DONE]\n\n',
    );
    const raw = (await ai().run(
      "@cf/m/stream",
      { stream: true },
      { returnRawResponse: true },
    )) as Response;
    expect(raw.headers.get("content-type")).toBe("text/event-stream");
  });

  it("reports Cloudflare's error code and message", async () => {
    const failure = ai().run("@cf/denied/model", {});
    await expect(failure).rejects.toBeInstanceOf(WorkersAiRestError);
    await expect(ai().run("@cf/denied/model", {})).rejects.toThrow(
      "Workers AI 403: 10000: Authentication error",
    );
  });
});
