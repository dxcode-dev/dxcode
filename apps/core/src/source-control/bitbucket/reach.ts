import { getLogger } from "@logtape/logtape";
import type { ViewerReach } from "../provider.js";
import type { BitbucketEnv } from "./configuration.js";
import {
  bitbucketControlPlaneFor,
  readBitbucketConnection,
} from "./control-plane.js";
import { BitbucketProviderError } from "./provider-http.js";

const logger = getLogger(["dx", "source-control", "bitbucket", "reach"]);

/** How long Bitbucket's yes is reused. */
export const REACH_YES_MS = 10 * 60_000;
/**
 * How long Bitbucket's no is reused: a new grant shows within five
 * minutes. A member who reaches none of ten such Projects, with the app
 * open, asks at most 10 × 12 = 120 times an hour, an eighth of Bitbucket's
 * 1,000 requests an hour per person.
 */
export const REACH_NO_MS = 5 * 60_000;

/**
 * Whether the person's own Bitbucket connection reads each repository, as
 * Bitbucket answers `GET /2.0/repositories/{workspace}/{repo}` with their
 * token, the call admission makes when they start a Thread there
 * (`viewerReaches`' `ask`). dx's tables cannot tell: any active connection
 * counts as reaching every repository.
 *
 * Every repository not kept is asked at once, inside one `withConnection`.
 * Each answer is kept in `bitbucket_reach_check` for the connection's
 * authorization epoch: a yes for 10 minutes, a no for 5. A repository
 * Bitbucket did not answer for (no answer by `deadlineMs`, rate limited,
 * unavailable, a token that would not refresh, an unknown workspace) is
 * `unanswered`: not reached, not kept, so the next ask tries again, and
 * admission leaves it to its own live call, which answers 503 or 409.
 * Example: Bob's connection gets 404 for Alice's repository, so it is not
 * reached until five minutes after he is given access; while Bitbucket
 * answers 503 it is unanswered.
 */
export const bitbucketAskedReach =
  (db: D1Database, env: BitbucketEnv, fetcher?: typeof fetch) =>
  async (
    userId: string,
    repositoryIds: ReadonlyArray<string>,
    workspaces: ReadonlyMap<string, string>,
    /** How long to wait for Bitbucket; unset, each call's own timeout. */
    deadlineMs?: number,
  ): Promise<ViewerReach> => {
    const connection = await readBitbucketConnection(db, userId);
    if (connection?.status !== "active")
      return { reaches: new Set(), connected: false, decided: true };
    const now = Date.now();
    const kept = new Map<string, boolean>();
    if (repositoryIds.length > 0) {
      const { results } = await db
        .prepare(
          `SELECT repository_id, reached, checked_at FROM bitbucket_reach_check
            WHERE connection_id = ?1 AND authorization_epoch = ?2
              AND repository_id IN (SELECT value FROM json_each(?3))`,
        )
        .bind(
          connection.id,
          connection.authorization_epoch,
          JSON.stringify(repositoryIds),
        )
        .all<{ repository_id: string; reached: number; checked_at: number }>();
      for (const row of results)
        if (
          now - row.checked_at <
          (row.reached === 1 ? REACH_YES_MS : REACH_NO_MS)
        )
          kept.set(row.repository_id, row.reached === 1);
    }
    const asking = repositoryIds.filter(
      (id) => !kept.has(id) && workspaces.has(id),
    );
    // Bitbucket's answers, final once the ask ends: a late answer after
    // the deadline is not read.
    let answered = new Map<string, boolean>();
    if (asking.length > 0) {
      try {
        const service = await bitbucketControlPlaneFor(db, env, fetcher);
        answered = await service.withConnection(
          userId,
          connection.id,
          async (token, _row, api) => {
            const answers = new Map<string, boolean>();
            let refused = false;
            const asks = Promise.allSettled(
              asking.map(async (repositoryId) => {
                try {
                  await api.getRepository(
                    token,
                    workspaces.get(repositoryId) as string,
                    repositoryId,
                  );
                  answers.set(repositoryId, true);
                } catch (cause) {
                  if (
                    cause instanceof BitbucketProviderError &&
                    (cause.category === "forbidden" ||
                      cause.category === "not-found")
                  )
                    answers.set(repositoryId, false);
                  else if (
                    cause instanceof BitbucketProviderError &&
                    (cause.category === "unauthorized" ||
                      cause.category === "invalid-grant")
                  )
                    refused = true;
                }
              }),
            );
            let timer: ReturnType<typeof setTimeout> | undefined;
            await (deadlineMs === undefined
              ? asks
              : Promise.race([
                  asks,
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, deadlineMs);
                  }),
                ]));
            if (timer !== undefined) clearTimeout(timer);
            // A refused token is the connection's: let it refresh and ask
            // again, once.
            if (refused)
              throw new BitbucketProviderError({ category: "unauthorized" });
            return new Map(answers);
          },
          { replayable: true },
        );
      } catch (cause) {
        logger.warn(
          "Bitbucket did not answer whether a person reaches a repository.",
          {
            event: "bitbucket_reach_unanswered",
            repositories: asking.length,
            error: cause instanceof Error ? cause.message : String(cause),
          },
        );
      }
      if (answered.size > 0)
        await db.batch(
          [...answered].map(([repositoryId, reached]) =>
            db
              .prepare(
                `INSERT INTO bitbucket_reach_check
                   (connection_id, repository_id, authorization_epoch, reached, checked_at)
                 SELECT ?1, ?2, ?3, ?4, ?5
                  WHERE EXISTS (SELECT 1 FROM bitbucket_connection
                                 WHERE id = ?1 AND status = 'active'
                                   AND authorization_epoch = ?3)
                 ON CONFLICT (connection_id, repository_id) DO UPDATE SET
                   authorization_epoch = excluded.authorization_epoch,
                   reached = excluded.reached, checked_at = excluded.checked_at`,
              )
              .bind(
                connection.id,
                repositoryId,
                connection.authorization_epoch,
                reached ? 1 : 0,
                now,
              ),
          ),
        );
    }
    return {
      reaches: new Set(
        repositoryIds.filter(
          (id) => kept.get(id) === true || answered.get(id) === true,
        ),
      ),
      connected: true,
      decided: true,
      unanswered: new Set(
        repositoryIds.filter((id) => !kept.has(id) && !answered.has(id)),
      ),
    };
  };
