import { waitUntil as platformWaitUntil } from "cloudflare:workers";
import { getLogger } from "@logtape/logtape";

const logger = getLogger(["dx", "runtime", "wait-until"]);

let reportedDetached = false;

/**
 * Keeps `work` alive past the response, as `waitUntil` from
 * `cloudflare:workers` does: on Cloudflare this is that call, made once,
 * at once, with the same promise.
 *
 * Where that call throws, the work runs on, detached, and a failure is
 * logged rather than left unhandled. OpenOrange throws it in every
 * Durable Object invocation (wiki/research/openorange-compatibility-2026-11.md);
 * its objects stay awake while their timers and outbound calls are pending,
 * so the work finishes there as it does on Cloudflare.
 */
export const waitUntil = (work: Promise<unknown>): void => {
  try {
    platformWaitUntil(work);
    return;
  } catch (cause) {
    if (!reportedDetached) {
      reportedDetached = true;
      logger.info("waitUntil is unavailable here; deferred work runs on.", {
        event: "wait_until_detached",
        cause,
      });
    }
  }
  work.catch((cause: unknown) =>
    logger.error("Deferred work failed.", {
      event: "deferred_work_failed",
      cause,
    }),
  );
};
