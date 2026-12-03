import { describe, expect, it } from "vitest";
import { parseCustomModelLines } from "./custom-model-lines.js";
import {
  customModelBaseUrlForFormatChange,
  customModelEndpoint,
  normalizeCustomModelBaseUrl,
} from "./model-routing.js";

describe("custom model endpoints", () => {
  it.each([
    // Anthropic's SDK appends /v1/messages, so a typed /v1 is removed.
    [
      "anthropic-messages",
      "https://llm.example.com",
      "https://llm.example.com",
      "https://llm.example.com/v1/messages",
    ],
    [
      "anthropic-messages",
      "https://llm.example.com/v1",
      "https://llm.example.com",
      "https://llm.example.com/v1/messages",
    ],
    [
      "anthropic-messages",
      "https://llm.example.com/v1/",
      "https://llm.example.com",
      "https://llm.example.com/v1/messages",
    ],
    [
      "anthropic-messages",
      "https://llm.example.com/V1",
      "https://llm.example.com",
      "https://llm.example.com/v1/messages",
    ],
    [
      "anthropic-messages",
      "https://llm.example.com/v1/messages",
      "https://llm.example.com",
      "https://llm.example.com/v1/messages",
    ],
    [
      "anthropic-messages",
      "https://llm.example.com/proxy/anthropic/v1",
      "https://llm.example.com/proxy/anthropic",
      "https://llm.example.com/proxy/anthropic/v1/messages",
    ],
    // The OpenAI SDK adds no version segment, so a typed /v1 is kept.
    [
      "openai-completions",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1/chat/completions",
    ],
    [
      "openai-completions",
      "https://llm.example.com",
      "https://llm.example.com",
      "https://llm.example.com/chat/completions",
    ],
    [
      "openai-completions",
      "https://llm.example.com/v1/chat/completions/",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1/chat/completions",
    ],
    [
      "openai-responses",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1/responses",
    ],
    [
      "openai-responses",
      " https://llm.example.com/v1/responses ",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1/responses",
    ],
  ] as const)("%s %s", (format, input, base, endpoint) => {
    expect(normalizeCustomModelBaseUrl(format, input)).toBe(base);
    expect(customModelEndpoint(format, input)).toBe(endpoint);
    expect(normalizeCustomModelBaseUrl(format, base)).toBe(base);
  });

  it("keeps a proxy path named like another format's endpoint", () => {
    expect(
      customModelEndpoint(
        "openai-completions",
        "https://proxy.example.com/responses",
      ),
    ).toBe("https://proxy.example.com/responses/chat/completions");
  });

  it.each([
    // A full endpoint for the previous format becomes a base for the next.
    [
      "openai-completions",
      "anthropic-messages",
      "https://llm.example.com/v1/chat/completions",
      "https://llm.example.com/v1/messages",
    ],
    [
      "anthropic-messages",
      "openai-completions",
      "https://llm.example.com/v1/messages/",
      "https://llm.example.com/v1/chat/completions",
    ],
    [
      "openai-completions",
      "openai-responses",
      "https://llm.example.com/v1/chat/completions",
      "https://llm.example.com/v1/responses",
    ],
    // Anything else, including proxy paths, is kept as typed.
    [
      "openai-completions",
      "openai-responses",
      "https://proxy.example.com/messages/v1",
      "https://proxy.example.com/messages/v1/responses",
    ],
    [
      "anthropic-messages",
      "openai-completions",
      "https://llm.example.com/v1",
      "https://llm.example.com/v1/chat/completions",
    ],
  ] as const)(
    "format change %s -> %s from %s",
    (previous, next, input, endpoint) => {
      expect(
        customModelEndpoint(
          next,
          customModelBaseUrlForFormatChange(previous, input),
        ),
      ).toBe(endpoint);
    },
  );
});

describe("Custom URL model lines", () => {
  it("accepts models no catalog lists, bare or with a provider", () => {
    const { models, errors } = parseCustomModelLines(
      [
        "subq-savant-1.4",
        "# comment",
        "",
        "openai/gpt-6-astra -> astra-litellm",
        "openai/not-in-any-catalog",
        "savant -> subq-savant-1.4",
      ].join("\n"),
    );
    expect(errors).toEqual([]);
    expect(models).toEqual([
      { canonical: "custom/subq-savant-1.4" },
      { canonical: "openai/gpt-6-astra", upstream: "astra-litellm" },
      { canonical: "openai/not-in-any-catalog" },
      { canonical: "custom/savant", upstream: "subq-savant-1.4" },
    ]);
  });

  it("rejects bad lines with their line numbers", () => {
    const { models, errors } = parseCustomModelLines(
      [
        "bad line",
        "openai/gpt-6-astra -> astra -> ignored",
        "subq-savant-1.4",
        "custom/subq-savant-1.4",
        "x -> has space",
      ].join("\n"),
    );
    expect(models).toEqual([{ canonical: "custom/subq-savant-1.4" }]);
    expect(errors).toEqual([
      { line: 1, message: expect.stringContaining("subq-savant-1.4") },
      { line: 2, message: "Expected at most one `->` separator." },
      { line: 4, message: "Duplicate of line 3." },
      { line: 5, message: expect.stringContaining("without spaces") },
    ]);
  });
});
