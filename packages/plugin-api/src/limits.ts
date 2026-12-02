/**
 * Every plugin operation's limits, by operation and name: the one place
 * their numbers are written (wiki/plugin-api-design.md, step 1). The
 * operation table (`operations.ts`) takes each operation's `limits` from
 * here, Core reads them from the table, and the SDK states them. It holds
 * no schema, so a package the web app loads first (`@dx/domain`,
 * `@dx/api`) reads it as `@dxcode/plugin-api/limits` without the table.
 *
 * Counts over time (`perMinute`, `perHour`, or a name ending in either,
 * such as `startsPerHour`) are each the `max` of a rate in
 * the operation's `rates`, which Core's dispatcher counts (decided
 * 2026-12-02); `generate` fails one that no rate counts. Counts within one
 * call (`perCall`, `perDelivery`) stay with the call.
 */
export const PLUGIN_LIMITS = {
  "storage.set": { keys: 1_000, keyChars: 256, valueBytes: 65_536 },
  "storage.list": { keys: 1_000 },
  "tools.call": { perCall: 32 },
  fetch: { responseBytes: 1_048_576, timeoutMs: 15_000 },
  "ai.generate": {
    maxTokens: 4_096,
    defaultMaxTokens: 1_024,
    timeoutMs: 60_000,
  },
  "views.set": { stateBytes: 524_288 },
  "threads.create": { perDelivery: 5, promptChars: 32_000, titleChars: 200 },
  "threads.open": {
    perHour: 20,
    keyChars: 200,
    promptChars: 32_000,
    titleChars: 200,
  },
  "threads.post": { textChars: 30_000 },
  "threads.messages": {
    messages: 20,
    defaultMessages: 10,
    maxOffset: 1_000,
    textChars: 32_000,
    toolJsonChars: 4_000,
  },
  "threads.append": { perCall: 5, perMinute: 10, textChars: 30_000 },
  "thread.createQuickAction": { perThread: 5, labelChars: 48 },
  "ui.prompt": { waiting: 8, defaultSeconds: 300, maxSeconds: 1_800 },
  "ui.notify": { perMinute: 10, messageChars: 500 },
  exec: {
    minTimeoutMs: 1_000,
    defaultTimeoutMs: 30_000,
    maxTimeoutMs: 60_000,
    outputBytes: 131_072,
    commandBytes: 16_384,
    runsPerCall: 32,
    concurrentPerCall: 4,
    // ctx.$ on the Orb host runs in the Orb and streams, so it runs longer
    // and keeps more of its output.
    orbDefaultTimeoutMs: 60_000,
    orbMaxTimeoutMs: 300_000,
    orbOutputBytes: 1_048_576,
  },
  "plugins.call": { depth: 3 },
  "notifications.send": {
    people: 20,
    subjectChars: 100,
    messageChars: 300,
    keyChars: 128,
  },
  "conversations.receive": {
    startsPerHour: 20,
    messagesPerMinute: 30,
    installPerHour: 600,
    textChars: 30_000,
    keyChars: 200,
    conversationChars: 256,
    fromChars: 256,
  },
  "agents.run": {
    messageChars: 32_000,
    titleChars: 200,
    defaultTimeoutMs: 600_000,
    maxTimeoutMs: 1_800_000,
  },
} as const;

export type PluginLimits = typeof PLUGIN_LIMITS;
