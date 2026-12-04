import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { expect, it } from "vitest";
import type { SourceControlShape } from "../../src/source-control/source-control.js";
import {
  nativeGitCredentialFor,
  sourceThreadOf,
} from "../../src/threads/threads.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Source control reads no `threads` row: the caller that holds the Thread
 * passes its owner and Project, kept once read, and reads whether the Thread
 * is active first, on every credential call (`nativeGitCredentialFor`): an
 * archived or deleted Thread asks no provider for anything. Every
 * provider's native Git path sits behind that one gate, Bitbucket's native
 * lease (`git-helper`) included, so each host here answers a credential and
 * only the Thread's state decides. Example: a Thread archived after a warm
 * call, with its owner and Project still kept, gets none.
 */
const owner = "usr_00000000-0000-4000-8000-0000000c0001" as UserId;
let answered: Array<{ readonly host: string; readonly owner: string }> = [];
const sourceControl: Pick<SourceControlShape, "nativeGitCredential"> = {
  nativeGitCredential: async ({ read: { thread }, host }) => {
    answered.push({ host, owner: thread.ownerUserId });
    return { username: "x-token-auth", password: `token-for-${host}` };
  },
};

const hosts = ["github.com", "bitbucket.org", "dx.test"] as const;

it.each(["archived", "deleted"])(
  "issues no native Git credential to a Thread %s after a warm call, on any provider's host",
  async (state) => {
    answered = [];
    const n = state === "archived" ? 1 : 2;
    const p = project(
      `prj_00000000-0000-4000-8000-0000000c010${n}`,
      owner,
      `P${n}`,
    );
    const t = thread(
      `thr_00000000-0000-4000-8000-0000000c010${n}`,
      p.id as ProjectId,
      owner,
    );
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    )
      .bind(owner, "Owner", `${owner}@example.test`)
      .run();
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(p);
        yield* (yield* ThreadRepository).insert(t);
      }),
    );
    const kept = await sourceThreadOf(env.DB, t.id);
    if (kept === undefined) throw new Error("The Thread is in D1.");
    expect(kept).toEqual({
      threadId: t.id,
      ownerUserId: owner,
      projectId: p.id,
    });
    for (const host of hosts)
      expect(
        await nativeGitCredentialFor(env.DB, sourceControl, kept, { host }),
      ).toEqual({ username: "x-token-auth", password: `token-for-${host}` });

    await env.DB.prepare("UPDATE threads SET lifecycle_state = ? WHERE id = ?")
      .bind(state, t.id)
      .run();
    // Owner and Project stay kept; the state is read again.
    expect(await sourceThreadOf(env.DB, t.id)).toBe(kept);
    for (const host of hosts)
      expect(
        await nativeGitCredentialFor(env.DB, sourceControl, kept, { host }),
      ).toBeUndefined();
    expect(answered.every((call) => call.owner === owner)).toBe(true);
    // Asked nothing once the Thread stopped being active.
    expect(answered).toHaveLength(hosts.length);
  },
);
