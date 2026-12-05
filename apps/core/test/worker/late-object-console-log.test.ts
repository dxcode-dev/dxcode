import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

// A Durable Object that keeps logging after a file's last test once kept the
// Worker pool from ever finishing (third-party/cloudflare-vitest-plugin's
// patch, dist/worker/index.mjs). The runner buffers a console message sent
// from another object's I/O context until its next post, yet Vitest waits for
// every console message before it reports the file finished, and that report
// is the next post. Without the patch this file never finishes, and the run
// never prints its summary.
it("finishes while another Durable Object is still logging", async () => {
  const hub = env.REALTIME_HUB.get(
    env.REALTIME_HUB.idFromName("late-object-console-log"),
  );
  const started = await runInDurableObject(hub, (_instance, state) => {
    const until = Date.now() + 2_000;
    let count = 0;
    const log = () => {
      console.log(`object log ${count++}`);
      if (Date.now() < until) setTimeout(log, 1);
    };
    state.waitUntil(new Promise((resolve) => setTimeout(resolve, 2_500)));
    setTimeout(log, 1);
    return "logging";
  });
  expect(started).toBe("logging");
});
