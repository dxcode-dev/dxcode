import { env } from "cloudflare:test";
import type {
  PersonalAgentInstructionsRepository,
  ProjectRepository,
  ThreadRepository,
  WorkspaceRepository,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer } from "effect";
import type { MiddlewareHandler } from "hono";
import {
  ExecutionWorkspaces,
  type ExecutionWorkspacesShape,
  executionWorkspacesOf,
} from "../../src/execution/execution-workspaces.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { ProjectRepositoryD1 } from "../../src/projects/repository-d1.js";
import { PersonalAgentInstructionsRepositoryD1 } from "../../src/settings/agent-instructions/repository-d1.js";
import { WorkspaceRepositoryD1 } from "../../src/settings/workspace/repository-d1.js";
import { ThreadRepositoryD1 } from "../../src/threads/repository-d1.js";

const RepositoriesD1 = Layer.mergeAll(
  PersonalAgentInstructionsRepositoryD1,
  ProjectRepositoryD1,
  ThreadRepositoryD1,
  WorkspaceRepositoryD1(env.DB),
).pipe(Layer.provide(D1Client.layer({ db: env.DB })));

export const runRepositories = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | PersonalAgentInstructionsRepository
    | ProjectRepository
    | ThreadRepository
    | WorkspaceRepository
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(RepositoriesD1)));

/**
 * The Thread workspaces service as `app.ts` hands it to every request, for
 * a test that mounts routes without the app and passes partial bindings:
 * built once from the test Worker's whole env, as the Worker builds it.
 */
let testExecutionWorkspaces: ExecutionWorkspacesShape | undefined;
export const provideExecutionWorkspaces: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  testExecutionWorkspaces ??= executionWorkspacesOf(
    ExecutionWorkspaces.fromEnv(env as unknown as Bindings),
  );
  context.set("executionWorkspaces", testExecutionWorkspaces);
  await next();
};
