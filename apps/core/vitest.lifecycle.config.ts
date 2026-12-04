import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "core-flue-lifecycle",
    include: ["test/lifecycle-fixture/**/*.test.ts"],
    testTimeout: 30_000,
    // Every file drives the one fixture server as its one seeded owner, and
    // some change that owner's settings (lifecycle.test.ts's instructions,
    // response-actor.test.ts's manage_dx): run them one at a time, so no
    // file's write lands in the middle of another's.
    fileParallelism: false,
  },
});
