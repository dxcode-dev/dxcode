# @dxcode/plugin-api

The operations a dx plugin calls, as data: one definition per operation, by
its name on `ctx` (`storage.get`, `threads.open`, `notifications.send`).

```ts
import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";

PLUGIN_OPERATIONS["storage.set"].limits; // { keys: 1000, keyChars: 256, valueBytes: 65536 }
PLUGIN_OPERATIONS["threads.open"].runtimes; // ["worker", "program"]
```

Each operation's input and output are [Effect](https://effect.website)
schemas, so one definition gives both the type and the check dx runs on a
program's JSON. `effect` is this package's one dependency.

Each definition says what the operation takes and returns, the grant that
puts it on `ctx`, the permission whose install-review sentence covers it,
where dx serves it, its limits, and the API version that added it. dx
derives from this table:

- Core's dispatcher: plugin code reaches dx as `call(name, input)`.
- The `ctx` object the plugin runtime builds.
- What the QuickJS and Orb hosts let through.
- The install review's sentence for each permission.
- The SDK's operation types: `pnpm --filter @dxcode/plugin-api generate`
  prints them as plain TypeScript into `packages/plugin/src/operations.generated.ts`,
  so `@dxcode/plugin` needs no `effect`. `pnpm --filter @dxcode/plugin-api check`
  (part of `pnpm lint`) fails when that file is stale, when a generated type
  and its schema's type are not assignable both ways, or when a plugin with
  only the SDK installed does not type-check.

Adding an operation is one definition here, one binding in Core
(`apps/core/src/plugins/worker-host/operations.ts`), and `generate`; the
binding table fails to compile until it has its binding. The design is
[wiki/plugin-api-design.md](../../wiki/plugin-api-design.md).
