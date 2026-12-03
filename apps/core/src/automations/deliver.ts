import type { Bindings } from "../http/types.js";
import { issueToolProviders } from "../source-control/source-control.js";
import { type ThreadsLayer, threadsSourceControl } from "../threads/threads.js";
import { deliverProviderWebhook } from "./source-events.js";

/**
 * Delivers one verified GitHub webhook as GitHub's own route does: GitHub's
 * part translates it (`IssueToolFacts.translate`), and
 * `deliverProviderWebhook` follows, saves, ships, and delivers what it
 * says, reading GitHub through the source control the Threads service
 * carries. The route itself hands translated webhooks to the listener
 * `app.ts` sets; this keeps the name the Worker tests call. Throws only
 * for a Threads service that carries no source control.
 */
export const deliverGitHubWebhook = async (
  bindings: Bindings,
  /** The Threads service of the request that brought the webhook. */
  threads: ThreadsLayer,
  event: string,
  action: string,
  payload: Record<string, unknown>,
  waitUntil?: (promise: Promise<unknown>) => void,
  now = new Date(),
) => {
  const provider = issueToolProviders.find(({ id }) => id === "github");
  const sourceControl = threadsSourceControl(threads);
  if (provider === undefined) return 0;
  // A stand-in Threads service without source control would skip
  // everything, so a test built on one would test nothing.
  if (sourceControl === undefined)
    throw new Error("The Threads service carries no source control.");
  return deliverProviderWebhook(
    {
      bindings,
      threads,
      sourceControl,
      ...(waitUntil === undefined ? {} : { waitUntil }),
    },
    {
      provider: provider.id,
      ...provider.facts.translate(event, action, payload),
    },
    now,
  );
};
