// Generated from @dxcode/plugin-api (packages/plugin-api/src) by
// `pnpm --filter @dxcode/plugin-api generate`. Do not edit: change the
// operation table and run it again. `pnpm lint` fails when this file and the
// table differ.
// biome-ignore-all lint/suspicious/noConfusingVoidType: an operation that returns nothing returns void, as Effect's Schema.Void says.
/** Every operation's limits, by its name. */
export const PLUGIN_OPERATION_LIMITS = {
    "storage.set": { keys: 1000, keyChars: 256, valueBytes: 65536 },
    "storage.list": { keys: 1000 },
    fetch: { responseBytes: 1048576, timeoutMs: 15000 },
    "ai.generate": { maxTokens: 4096 },
    "views.set": { stateBytes: 524288 },
    "threads.create": { perDelivery: 5 },
    "threads.open": { perHour: 20, keyChars: 200, promptChars: 32000 },
    "threads.post": { textChars: 30000 },
    "threads.messages": { messages: 20 },
    "threads.append": { perCall: 5, perMinute: 10, textChars: 30000 },
    "thread.createQuickAction": { perThread: 5, labelChars: 48 },
    "ui.notify": { perMinute: 10, messageChars: 500 },
    exec: { defaultTimeoutMs: 30000, maxTimeoutMs: 60000, outputBytes: 131072 },
    "plugins.call": { depth: 3 },
};
//# sourceMappingURL=operations.generated.js.map