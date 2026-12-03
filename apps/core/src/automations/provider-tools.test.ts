import { readFileSync, writeFileSync } from "node:fs";
import { toJsonSchema } from "@valibot/to-json-schema";
import { describe, expect, it, vi } from "vitest";
import { createAutomationTools } from "./agent-tools.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  RpcTarget: class {},
  WorkerEntrypoint: class {},
  env: {},
}));

// What the model is sent of each automation tool (the six provider tools
// and the schedule and notify_user tools beside them, whose descriptions
// name them): its name, description, and JSON schema. The fixture was recorded on main before the tools moved
// behind the provider contract (wiki/architecture-direction.md, "Provider
// tools": no tool name, parameter, or description changes), so the tools
// the feature builds per provider must match it byte for byte, as JSON. Rewrite it
// only for an intended change: DX_RECORD_PROVIDER_TOOLS=1.
const FIXTURE = new URL("./provider-tools.fixture.json", import.meta.url);

const unused = <T>(): T => {
  throw new Error("A tool factory read its context while building");
};

/** What the tools send, in one canonical line of JSON. */
const sent = () =>
  JSON.stringify(
    createAutomationTools("thr_provider_tools", unused).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema:
        tool.input === undefined
          ? null
          : toJsonSchema(tool.input, { errorMode: "ignore" }),
    })),
  );

describe("provider tools", () => {
  it("send each tool's name, description, and schema exactly as recorded", () => {
    const now = sent();
    if (process.env.DX_RECORD_PROVIDER_TOOLS === "1")
      writeFileSync(FIXTURE, `${JSON.stringify(JSON.parse(now), null, 2)}\n`);
    // The fixture's layout is the formatter's; its JSON is compared whole.
    expect(now).toBe(JSON.stringify(JSON.parse(readFileSync(FIXTURE, "utf8"))));
  });
});
