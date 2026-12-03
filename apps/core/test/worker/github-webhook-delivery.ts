import { deliverProviderWebhook } from "../../src/automations/source-events.js";
import type { Bindings } from "../../src/http/types.js";
import {
  issueToolProviders,
  SourceControl,
  sourceControlOf,
} from "../../src/source-control/source-control.js";
import type { ThreadsLayer } from "../../src/threads/threads.js";

/**
 * Delivers one verified GitHub webhook as GitHub's route does: GitHub's part
 * translates it and `deliverProviderWebhook` follows, saves, ships, and
 * delivers what it says, with a source-control service built here as the
 * Worker builds one per request.
 */
export const deliverGitHubWebhook = async (
  bindings: Bindings,
  threads: ThreadsLayer,
  event: string,
  action: string,
  payload: Record<string, unknown>,
  waitUntil?: (promise: Promise<unknown>) => void,
  now = new Date(),
) => {
  const github = issueToolProviders.find(({ id }) => id === "github");
  if (github === undefined) throw new Error("GitHub has no issue tools.");
  return deliverProviderWebhook(
    {
      bindings,
      threads,
      sourceControl: sourceControlOf(SourceControl.fromEnv(bindings)),
      ...(waitUntil === undefined ? {} : { waitUntil }),
    },
    { provider: github.id, ...github.facts.translate(event, action, payload) },
    now,
  );
};
