import { SPACE_GOAL_MAX_LENGTH, SPACE_POST_MAX_LENGTH } from "@dx/api";
import {
  parseThreadReference,
  THREAD_COLORS,
  THREAD_SEARCH_QUERY_MAX_LENGTH,
  type ThreadId,
  type UserId,
} from "@dx/domain";
import { defineTool, type ToolDefinition } from "@flue/runtime";
import { DateTime } from "effect";
import * as v from "valibot";
import { ownerTimeZone } from "../../automations/schedules.js";
import { userImageSql } from "../../avatars/storage.js";
import { countFamilyMailReadsBeyondSharedScope } from "../../mail/store.js";
import { mayStartThreadIn } from "../../projects/access.js";
import { publishRealtimeInvalidation } from "../../realtime/publication.js";
import { askOwner } from "../../settings/manage-dx/ask.js";
import {
  issueItemUrl,
  issueRowsDefaultProvider,
} from "../../source-control/source-control.js";
import { searchThreadsItem } from "../../thread-search/routes.js";
import { searchThreads } from "../../thread-search/service.js";
import { membersContributeNow } from "../../thread-sharing/access.js";
import {
  displayNameSql,
  ownerWorkspaceId,
  userIdentity,
} from "../../thread-sharing/service.js";
import {
  sha256Hex,
  type ThreadToolsContext,
} from "../../threads/agent-tools.js";
import { readCallingThread } from "../../threads/calling-thread.js";
import { ownerRequest } from "../../threads/owner-request.js";
import {
  announcePosts,
  dxOrigin,
  notifyPostMentions,
  threadUrl,
} from "../posts/effects.js";
import {
  editSpacePost,
  insertSpacePost,
  listSpacePostRows,
  readSpacePost,
  setSpacePostReaction,
  spacePostDetails,
} from "../posts/store.js";
import { updateSpaceRow } from "../repository-d1.js";
import { spaceThreadItems } from "../service.js";
import { searchDxDocumentation } from "./docs-search.js";
import { actsAsOwner, responseActor } from "./response-actor.js";
import {
  NO_RESPONSE_AUTHORS,
  type ResponseAuthors,
} from "./response-authors.js";
import {
  SPACE_REACTIONS,
  SPACE_THREAD_STATES,
  SPACE_TOOL_DESCRIPTIONS,
  SPACE_TOOL_PARAMETER_DESCRIPTIONS,
  type SpaceToolName,
} from "./tool-descriptions.js";

/**
 * The tools only a Space's main thread has. Each acts for the Space, as its
 * owner, like every Thread tool; none needs an Orb. Their words come from
 * `tool-descriptions.ts`.
 */

/** The Space's own status line, as the thread lists show it. */
const STATUS_MAX_LENGTH = 120;

const describe = (tool: SpaceToolName, parameter: string) =>
  SPACE_TOOL_PARAMETER_DESCRIPTIONS[tool]?.[parameter] ?? "";

const postIdInput = (tool: SpaceToolName) =>
  v.pipe(
    v.string(),
    v.regex(
      /^pst_[0-9a-z]{26}$/,
      "A post ID looks like pst_ and 26 letters or digits.",
    ),
    v.description(describe(tool, "post_id")),
  );

const reactionInput = (tool: SpaceToolName) =>
  v.pipe(
    v.picklist(SPACE_REACTIONS),
    v.description(describe(tool, "reaction")),
  );

const iso = (value: number | string) => new Date(value).toISOString();

export const createSpaceTools = (
  spaceThreadId: string,
  getContext: () => ThreadToolsContext,
  /** The submission this turn runs, which a retried tool call shares. */
  submissionId?: string,
  /**
   * Everyone whose words this response read (`useResponseRequesters`); the
   * tools act for `responseActor`'s answer.
   */
  responseRequesters: ResponseAuthors = NO_RESPONSE_AUTHORS,
): ToolDefinition[] => {
  // Who the response acts for: the owner only when every author it read is
  // the owner, so a member's request never runs as the owner because the
  // owner's message joined the same response.
  const actorFor = (ownerUserId: string) =>
    responseActor(ownerUserId, responseRequesters);
  const callSeed = (toolCallId: string) =>
    toolCallId.trim() === ""
      ? `${spaceThreadId}:${crypto.randomUUID()}`
      : `${spaceThreadId}:${submissionId ?? ""}:${toolCallId}`;

  const space = async (context: ThreadToolsContext) => {
    const row = await context.db
      .prepare(
        `SELECT thread.owner_user_id, thread.lifecycle_state,
                thread.workspace_access, thread.shared_workspace_id,
                thread.contribute_until, thread.visibility
           FROM threads AS thread
          WHERE thread.id = ?1 AND thread.kind = 'space'`,
      )
      .bind(spaceThreadId)
      .first<{
        owner_user_id: UserId;
        lifecycle_state: string;
        workspace_access: string;
        shared_workspace_id: string | null;
        contribute_until: string | null;
        visibility: string;
      }>();
    if (row === null) throw new Error("This Space is unavailable.");
    return row;
  };

  /**
   * Adding a Thread to a shared Space shares its whole family (the Thread
   * and the Threads it started) with the Space's workspace, at the Space's
   * access. The owner's card asks first, even on their own turn (a PR
   * comment or an earlier message can steer that turn), unless the family
   * already shows the workspace as much, or every Project in it is one the
   * workspace can start Threads in:
   * - Already shared: the family is shared with that workspace and the
   *   Space grants View, or the Thread's Contribute is live and lasts at
   *   least as long as the Space's. A narrower share (View joining a
   *   Contribute Space, or another workspace's share) only ends this
   *   exemption: it is no reason for a card by itself.
   * - Every Project reachable: the Space's own Project, or a Project of the
   *   Space's workspace with no binding or a workspace-owned one
   *   (`mayStartThreadIn` for nobody). Each distinct Project of the family
   *   is checked, so a child in a private Project asks too.
   * A card for a Project also says how the family is shared now, and, for
   * another workspace's share, that joining moves it. After the card the
   * caller checks the family's mail reads again and re-reads the Space.
   * The card names the Thread, each Project the workspace cannot reach, the
   * Threads that join, and what the share grants; its title names nothing,
   * since contributors see a dx card's title. At Allow the family is read
   * again: if its Threads changed while the card waited, nothing is added.
   * Answers the Threads the owner allowed, so the caller shares only those,
   * or undefined when no card was needed.
   * Example: "Release" in the Space's own Project with a child in Alice's
   * private Payroll waits on her card, which names Payroll.
   */
  const confirmForeignProject = async (
    context: ThreadToolsContext,
    owner: Awaited<ReturnType<typeof space>>,
    thread: {
      readonly id: string;
      readonly workspace_access: string | null;
    },
    signal: AbortSignal | undefined,
  ): Promise<ReadonlyArray<string> | undefined> => {
    const familyOf = async () =>
      (
        await context.db
          .prepare(
            `SELECT family.id, family.title, family.project_id,
                    family.workspace_access, family.shared_workspace_id,
                    family.contribute_until,
                    project.name AS project_name, project.workspace_id
               FROM threads AS family
               JOIN projects AS project ON project.id = family.project_id
              WHERE family.owner_user_id = ?2
                AND family.lifecycle_state != 'deleted'
                AND family.kind = 'thread'
                AND (family.id = ?1 OR family.parent_thread_id = ?1)
              ORDER BY family.id = ?1 DESC, family.id`,
          )
          .bind(thread.id, owner.owner_user_id)
          .all<{
            id: string;
            title: string;
            project_id: string;
            workspace_access: string | null;
            shared_workspace_id: string | null;
            contribute_until: string | null;
            project_name: string;
            workspace_id: string | null;
          }>()
      ).results;
    const family = await familyOf();
    const added = family.find(({ id }) => id === thread.id);
    if (added === undefined)
      throw new Error(`Thread ${thread.id} was not found.`);
    const spaceContributes = membersContributeNow(
      owner.workspace_access,
      owner.contribute_until,
    );
    // The family already shows the workspace as much as the Space would.
    if (
      (added.workspace_access ?? "none") !== "none" &&
      added.shared_workspace_id === owner.shared_workspace_id &&
      (!spaceContributes ||
        (membersContributeNow(added.workspace_access, added.contribute_until) &&
          (added.contribute_until ?? "") >= (owner.contribute_until ?? "")))
    )
      return undefined;
    const spaceProject = await context.db
      .prepare("SELECT project_id FROM threads WHERE id = ?1")
      .bind(spaceThreadId)
      .first<string>("project_id");
    const projects = new Map(
      family.map((row) => [
        row.project_id,
        { name: row.project_name, workspaceId: row.workspace_id },
      ]),
    );
    const unreachable: Array<{ id: string; name: string }> = [];
    for (const [projectId, project] of projects) {
      if (projectId === spaceProject) continue;
      if (
        owner.shared_workspace_id !== null &&
        project.workspaceId === owner.shared_workspace_id &&
        // Unknown source control counts as unreachable: the card asks.
        (await mayStartThreadIn(
          context.sourceControl ?? {
            viewerAccess: async () => {
              throw new Error("Source control is unavailable.");
            },
            refreshMemberGrants: async () => false,
          },
          context.db,
          undefined,
          projectId,
        ).catch(() => false))
      )
        continue;
      unreachable.push({ id: projectId, name: project.name });
    }
    // Every Project is one the workspace reaches, but the family's share
    // is narrower than the Space's: the card asks for that alone.
    // A narrower share only ends the exemption above: with every Project
    // one the workspace reaches, the family shows members nothing their own
    // access does not, as for a private Thread of those Projects.
    if (unreachable.length === 0) return undefined;
    const narrower = (added.workspace_access ?? "none") !== "none";
    const workspaceName = async (id: string | null) =>
      (await context.db
        .prepare("SELECT name FROM organization WHERE id = ?1")
        .bind(id)
        .first<string>("name")) ?? "the workspace";
    const workspace = await workspaceName(owner.shared_workspace_id);
    const sharedElsewhere =
      narrower && added.shared_workspace_id !== owner.shared_workspace_id;
    const sharedWith = sharedElsewhere
      ? await workspaceName(added.shared_workspace_id)
      : workspace;
    const names = unreachable.map(({ name }) => name).join(", ");
    const outcome = await askOwner(
      {
        db: context.db,
        bindings: context.bindings,
        threadId: spaceThreadId,
        ...(signal === undefined ? {} : { signal }),
      },
      {
        kind: "change",
        title: "Add a Thread from another Project to this Space?",
        scope: "Space",
        confirmLabel: "Add",
        items: [
          {
            label: "Thread",
            format: "text",
            content: `${added.title} (${added.id})`,
          },
          ...(unreachable.length === 0
            ? []
            : [
                {
                  label: unreachable.length === 1 ? "Project" : "Projects",
                  format: "text" as const,
                  content: `${unreachable
                    .map(({ id, name }) => `${name} (${id})`)
                    .join(", ")}, which ${workspace} cannot start Threads in.`,
                },
              ]),
          ...(narrower
            ? [
                {
                  label: "Sharing now",
                  format: "text" as const,
                  content: `Shared with ${sharedWith} for ${
                    membersContributeNow(
                      added.workspace_access,
                      added.contribute_until,
                    )
                      ? sharedElsewhere
                        ? "Contribute"
                        : "Contribute, ending sooner than this Space's"
                      : "View"
                  }; ${
                    sharedElsewhere
                      ? `joining moves the share to ${workspace}, with this Space's access.`
                      : "joining gives it this Space's access."
                  }`,
                },
              ]
            : []),
          {
            label: "Threads",
            format: "text",
            content: family
              .map((row) => `${row.title} (${row.id}, ${row.project_name})`)
              .join("\n"),
          },
          {
            label: "Shared",
            format: "text",
            content: spaceContributes
              ? `Shared with ${workspace} for Contribute, like this Space: its members can write in these Threads and read their transcripts, Orbs, files, Terminal, and diffs, which hold ${names === "" ? "their Projects'" : `${names}'s`} repository and Project variables.`
              : `Shared with ${workspace} for View, like this Space: its members can read these Threads' transcripts, their Changes file lists (paths and counts, no diffs), and files they share in Thread storage; not their Orbs.`,
          },
        ],
        plan: { topic: "spaces", operation: "confirm", requests: [] },
      },
    );
    if (outcome === "expired" || !outcome.approved)
      throw new Error(
        outcome === "expired"
          ? "The owner did not answer the card to add this Thread in time. Nothing was added."
          : "The owner declined the card to add this Thread. Nothing was added.",
      );
    // What the owner allowed is what joins: a Thread started or removed
    // while the card waited changes what would be shared.
    const now = await familyOf();
    const ids = (rows: typeof family) =>
      rows
        .map(({ id }) => id)
        .sort()
        .join(",");
    if (ids(now) !== ids(family))
      throw new Error(
        "The Thread's family changed while the card waited, so it is not what the owner allowed. Nothing was added; ask again.",
      );
    return family.map(({ id }) => id);
  };

  const post = async (context: ThreadToolsContext, postId: string) => {
    const found = await readSpacePost(context.db, spaceThreadId, postId);
    if (found === null)
      throw new Error(`Post ${postId} was not found in this Space.`);
    return found;
  };

  const announceSpace = (context: ThreadToolsContext) =>
    publishRealtimeInvalidation(
      context.bindings,
      spaceThreadId as ThreadId,
      "thread.invalidated",
      "audience",
    ).catch(() => undefined);

  const tool = <T extends SpaceToolName>(name: T) => ({
    name,
    description: SPACE_TOOL_DESCRIPTIONS[name],
  });

  return [
    defineTool({
      ...tool("post"),
      input: v.object({
        text: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(SPACE_POST_MAX_LENGTH),
          v.description(describe("post", "text")),
        ),
      }),
      run: async ({ data, toolCallId }) => {
        const context = getContext();
        if (data.text.trim() === "") throw new Error("A post needs text.");
        const { post: stored, created } = await insertSpacePost(context.db, {
          spaceThreadId,
          authorKind: "agent",
          authorUserId: null,
          text: data.text,
          // Hashed: some models' call IDs run to hundreds of characters,
          // past the key's 256-character limit.
          requestKey: `tool:${await sha256Hex(callSeed(toolCallId))}`,
        });
        if (created) {
          await announcePosts(context.bindings, spaceThreadId);
          await notifyPostMentions(context.bindings, {
            spaceThreadId,
            postId: stored.id,
            text: stored.text,
            author: { kind: "agent" },
          });
        }
        return { output: { post_id: stored.id, duplicate: !created } };
      },
    }),
    defineTool({
      ...tool("edit_post"),
      input: v.object({
        post_id: postIdInput("edit_post"),
        text: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(SPACE_POST_MAX_LENGTH),
          v.description(describe("edit_post", "text")),
        ),
      }),
      run: async ({ data }) => {
        const context = getContext();
        const found = await post(context, data.post_id);
        if (found.author_kind !== "agent")
          throw new Error(
            `You can edit only your own posts; ${data.post_id} is a person's post.`,
          );
        if (found.text !== data.text) {
          if (!(await editSpacePost(context.db, found, data.text)))
            throw new Error(
              "The post changed meanwhile; read it and try again.",
            );
          await announcePosts(context.bindings, spaceThreadId);
        }
        return {
          output: { post_id: found.id, edited: found.text !== data.text },
        };
      },
    }),
    defineTool({
      ...tool("read_posts"),
      input: v.object({
        limit: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.maxValue(100),
            v.description(describe("read_posts", "limit")),
          ),
        ),
        before_post_id: v.optional(
          v.pipe(
            v.string(),
            v.description(describe("read_posts", "before_post_id")),
          ),
        ),
      }),
      run: async ({ data }) => {
        const context = getContext();
        const before =
          data.before_post_id === undefined
            ? undefined
            : await post(context, data.before_post_id);
        const { rows, more } = await listSpacePostRows(
          context.db,
          spaceThreadId,
          {
            ...(before === undefined ? {} : { before }),
            limit: data.limit ?? 30,
          },
        );
        const details = await spacePostDetails(context.db, rows);
        return {
          output: {
            posts: details.map(({ row, author, reactions, comments }) => ({
              post_id: row.id,
              author: {
                kind: author.kind,
                name: author.name,
                ...(author.handle === undefined
                  ? {}
                  : { handle: author.handle }),
              },
              text: row.text,
              created_at: iso(row.created_at),
              edited: row.edited_at !== null,
              ...(row.edited_at === null
                ? {}
                : { edited_at: iso(row.edited_at) }),
              reactions: reactions.map(({ reaction, count, agent, by }) => ({
                reaction,
                count,
                by_you: agent,
                by,
              })),
              comments: comments.count,
            })),
            ...(more ? { more: true } : {}),
          },
        };
      },
    }),
    ...(["react", "unreact"] as const).map((name) =>
      defineTool({
        ...tool(name),
        input: v.object({
          post_id: postIdInput(name),
          reaction: reactionInput(name),
        }),
        run: async ({ data }) => {
          const context = getContext();
          const found = await post(context, data.post_id);
          if (
            await setSpacePostReaction(context.db, {
              postId: found.id,
              reactor: { kind: "agent" },
              reaction: data.reaction,
              on: name === "react",
            })
          )
            await announcePosts(context.bindings, spaceThreadId);
          return {
            output: {
              post_id: found.id,
              reaction: data.reaction,
              reacted: name === "react",
            },
          };
        },
      }),
    ),
    defineTool({
      ...tool("list_space_threads"),
      input: v.object({
        state: v.optional(
          v.pipe(
            v.picklist(SPACE_THREAD_STATES),
            v.description(describe("list_space_threads", "state")),
          ),
        ),
        since: v.optional(
          v.pipe(
            v.string(),
            v.isoTimestamp(),
            v.description(describe("list_space_threads", "since")),
          ),
        ),
        limit: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.maxValue(100),
            v.description(describe("list_space_threads", "limit")),
          ),
        ),
        cursor: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(64),
            v.description(describe("list_space_threads", "cursor")),
          ),
        ),
      }),
      run: async ({ data }) => {
        const context = getContext();
        const owner = await space(context);
        const items = await spaceThreadItems(
          context.db,
          spaceThreadId as ThreadId,
          owner.owner_user_id,
          "owner",
        );
        const ids = JSON.stringify(items.map(({ id }) => id));
        const [extras, owners] = await context.db.batch<
          Record<string, unknown>
        >([
          context.db
            .prepare(
              `SELECT thread.id, thread.request_post_id, thread.ship_reason,
                      EXISTS (SELECT 1 FROM thread_schedule AS schedule
                               WHERE schedule.thread_id = thread.id
                                 AND schedule.enabled = 1
                                 AND schedule.next_run_at IS NOT NULL) AS scheduled,
                      (SELECT json_object(
                                'state', json_extract(link.subject_json, '$.state'),
                                'repository', link.repository,
                                'number', link.number)
                         FROM thread_github_link AS link
                        WHERE link.thread_id = thread.id AND link.kind = 'pull'
                          AND link.verified = 1 AND link.provider = ?2
                        ORDER BY link.created_at DESC LIMIT 1) AS pull_request
                 FROM threads AS thread
                WHERE thread.id IN (SELECT value FROM json_each(?1))`,
            )
            .bind(ids, issueRowsDefaultProvider),
          context.db
            .prepare(
              `SELECT ${displayNameSql('"user"', "account")} AS name,
                      account.username AS handle
                 FROM "user"
                 LEFT JOIN personal_account AS account ON account.user_id = "user".id
                WHERE "user".id = ?1`,
            )
            .bind(owner.owner_user_id),
        ]);
        const extra = new Map(
          (
            (extras?.results ?? []) as Array<{
              id: string;
              request_post_id: string | null;
              ship_reason: string | null;
              scheduled: number;
              pull_request: string | null;
            }>
          ).map((row) => [row.id, row]),
        );
        const ownerRow = owners?.results[0] as
          | { name: string | null; handle: string | null }
          | undefined;
        const origin = await dxOrigin(context.bindings);
        const since =
          data.since === undefined ? undefined : Date.parse(data.since);
        const listed = items.flatMap((item) => {
          const row = extra.get(item.id);
          const lastActivityAt = DateTime.toEpochMillis(
            item.lastActivityAt ?? item.createdAt,
          );
          const state = item.state;
          if (
            data.state === undefined
              ? state === "archived"
              : state !== data.state
          )
            return [];
          if (since !== undefined && lastActivityAt < since) return [];
          const pull =
            row?.pull_request === null || row?.pull_request === undefined
              ? null
              : (JSON.parse(row.pull_request) as {
                  state: string | null;
                  repository: string;
                  number: number;
                });
          const pullUrl =
            pull === null
              ? undefined
              : issueItemUrl(
                  issueRowsDefaultProvider,
                  pull.repository,
                  pull.number,
                  "pull",
                );
          return [
            {
              thread_id: item.id,
              title: item.title,
              url: threadUrl(origin, item.id),
              state,
              last_activity_at: new Date(lastActivityAt).toISOString(),
              status_line: item.statusLine,
              owner: {
                name: ownerRow?.name?.trim() || "Owner",
                ...(ownerRow?.handle ? { handle: ownerRow.handle } : {}),
              },
              requester:
                item.requestedBy === null
                  ? null
                  : {
                      userId: item.requestedBy.userId,
                      name: item.requestedBy.name,
                    },
              request_post_id: row?.request_post_id ?? null,
              pull_request:
                pull === null || pullUrl === undefined
                  ? null
                  : { state: pull.state ?? "unknown", url: pullUrl },
              scheduled: row?.scheduled === 1,
              commits_landed: row?.ship_reason === "default_branch",
              shipped: item.shippedAt !== null,
            },
          ];
        });
        const offset = Number(/^o:(\d+)$/.exec(data.cursor ?? "")?.[1] ?? 0);
        const limit = data.limit ?? 50;
        const page = listed.slice(offset, offset + limit);
        return {
          output: {
            threads: page,
            ...(offset + limit < listed.length
              ? { nextCursor: `o:${offset + limit}` }
              : {}),
          },
        };
      },
    }),
    defineTool({
      ...tool("update_space"),
      input: v.object({
        name: v.optional(
          v.pipe(
            v.string(),
            v.trim(),
            v.minLength(1),
            v.maxLength(200),
            v.description(describe("update_space", "name")),
          ),
        ),
        goal: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(SPACE_GOAL_MAX_LENGTH),
            v.description(describe("update_space", "goal")),
          ),
        ),
        color: v.optional(
          v.pipe(
            v.picklist(THREAD_COLORS.filter((color) => color !== "gray")),
            v.description(describe("update_space", "color")),
          ),
        ),
      }),
      run: async ({ data }) => {
        const context = getContext();
        const owner = await space(context);
        if (owner.lifecycle_state !== "active")
          throw new Error("This Space is archived.");
        if (
          data.name === undefined &&
          data.goal === undefined &&
          data.color === undefined
        )
          throw new Error("Name at least one of name, goal, or color.");
        await updateSpaceRow(context.db, {
          threadId: spaceThreadId as ThreadId,
          ownerUserId: owner.owner_user_id,
          ...(data.name === undefined ? {} : { name: data.name }),
          ...(data.goal === undefined
            ? {}
            : { goal: data.goal.trim() === "" ? null : data.goal }),
          ...(data.color === undefined ? {} : { color: data.color }),
          now: new Date(),
        });
        await announceSpace(context);
        return { output: { updated: true } };
      },
    }),
    defineTool({
      ...tool("add_thread_to_space"),
      input: v.object({
        thread: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(2_048),
          v.description(describe("add_thread_to_space", "thread")),
        ),
      }),
      run: async (run) => {
        const { data } = run;
        const context = getContext();
        const owner = await space(context);
        // Adding shares the thread's family with every Space member, so
        // only the owner's own message may ask (`actsAsOwner`): not a
        // member, not a response that also read a member's message, and
        // not an automation, the owner's own included, whose words may be
        // an outsider's (an issue an `issue-opened` subscription delivers).
        if (!actsAsOwner(owner.owner_user_id, responseRequesters))
          throw new Error(
            responseActor(owner.owner_user_id, responseRequesters) ===
              owner.owner_user_id
              ? responseRequesters.byAutomation
                ? "Only the Space's owner can add a thread to it, in a message of their own: this request came with one of the owner's automations, whose words may be anyone's. Ask the owner to post it themselves."
                : "Only the Space's owner can add a thread to it, in a message of their own: this request came through another Thread. Ask the owner to post it here themselves."
              : responseRequesters.includes(owner.owner_user_id as UserId)
                ? "Only the Space's owner can add a thread to it, and this response also read someone else's message. Ask the owner to post the request again on its own."
                : "Only the Space's owner can add a thread to it. Ask the owner to add it.",
          );
        const threadId = parseThreadReference(data.thread);
        if (threadId === undefined)
          throw new Error("Give a thread URL or ID, such as thr_….");
        if (threadId === spaceThreadId)
          throw new Error("A Space cannot join itself.");
        const thread = await context.db
          .prepare(
            `SELECT thread.id, thread.kind, thread.parent_thread_id,
                    thread.workspace_access, parent.kind AS parent_kind
               FROM threads AS thread
               LEFT JOIN threads AS parent ON parent.id = thread.parent_thread_id
              WHERE thread.id = ?1 AND thread.owner_user_id = ?2
                AND thread.lifecycle_state != 'deleted'`,
          )
          .bind(threadId, owner.owner_user_id)
          .first<{
            id: string;
            kind: string;
            parent_thread_id: string | null;
            workspace_access: string | null;
            parent_kind: string | null;
          }>();
        if (thread === null)
          throw new Error(
            `Thread ${threadId} was not found among the Space owner's threads.`,
          );
        if (thread.kind === "space")
          throw new Error("A Space cannot join another Space.");
        if (thread.parent_thread_id === spaceThreadId)
          return {
            output: { added: [], note: "It is already in this Space." },
          };
        if (thread.parent_kind === "space")
          throw new Error("That thread already belongs to another Space.");
        // Joining a shared Space shares the thread's family, and with it
        // every mail its agents read while private. Only the owner may
        // agree to that, by sharing the thread themselves first.
        if (
          owner.workspace_access !== "none" &&
          (thread.workspace_access ?? "none") === "none" &&
          (await countFamilyMailReadsBeyondSharedScope(
            context.db,
            thread.id,
            owner.owner_user_id,
          )) > 0
        )
          throw new Error(
            "That thread's agent read email from the owner's Mail, and Space members would see it. Ask the owner to share that thread with the workspace themselves (Share in the thread), then add it.",
          );
        const allowed =
          owner.workspace_access !== "none"
            ? await confirmForeignProject(context, owner, thread, run.signal)
            : undefined;
        // The card waited up to ten minutes: the family's agents may have
        // read mail since, and the Space's own sharing may have changed.
        // Both are read again, and the update writes what is true now.
        const sharing = allowed === undefined ? owner : await space(context);
        if (
          allowed !== undefined &&
          sharing.workspace_access !== "none" &&
          ((await context.db
            .prepare("SELECT workspace_access FROM threads WHERE id = ?1")
            .bind(thread.id)
            .first<string | null>("workspace_access")) ?? "none") === "none" &&
          (await countFamilyMailReadsBeyondSharedScope(
            context.db,
            thread.id,
            owner.owner_user_id,
          )) > 0
        )
          throw new Error(
            "That thread's agent read email from the owner's Mail, and Space members would see it. Ask the owner to share that thread with the workspace themselves (Share in the thread), then add it.",
          );
        const { results } = await context.db
          .prepare(
            `UPDATE threads
                SET parent_thread_id = ?1,
                    requested_by_user_id = COALESCE(requested_by_user_id, ?4),
                    visibility = ?5, workspace_access = ?6,
                    shared_workspace_id = ?7, contribute_until = ?8,
                    updated_at = ?9
              WHERE owner_user_id = ?3 AND lifecycle_state != 'deleted'
                AND kind = 'thread'
                AND (id = ?2 OR parent_thread_id = ?2)
                -- After a card, only the Threads the owner allowed.
                AND (?10 IS NULL OR id IN (SELECT value FROM json_each(?10)))
              RETURNING id`,
          )
          .bind(
            spaceThreadId,
            threadId,
            owner.owner_user_id,
            actorFor(owner.owner_user_id) ?? owner.owner_user_id,
            sharing.visibility,
            sharing.workspace_access,
            sharing.shared_workspace_id,
            sharing.contribute_until,
            new Date().toISOString(),
            allowed === undefined ? null : JSON.stringify(allowed),
          )
          .all<{ id: string }>();
        const added = results.map(({ id }) => id).sort();
        for (const id of added)
          await publishRealtimeInvalidation(
            context.bindings,
            id as ThreadId,
            "thread.invalidated",
            "audience",
          ).catch(() => undefined);
        await announceSpace(context);
        return { output: { added } };
      },
    }),
    defineTool({
      ...tool("set_thread_status"),
      input: v.object({
        status: v.pipe(
          v.string(),
          v.maxLength(STATUS_MAX_LENGTH),
          v.description(describe("set_thread_status", "status")),
        ),
        waiting_on_input: v.optional(
          v.pipe(
            v.boolean(),
            v.description(describe("set_thread_status", "waiting_on_input")),
          ),
        ),
      }),
      run: async ({ data }) => {
        const context = getContext();
        const status = data.status.replace(/\s+/g, " ").trim();
        const waiting = status !== "" && data.waiting_on_input === true;
        await context.db.batch([
          context.db
            .prepare(
              "UPDATE threads SET status_line = ?2 WHERE id = ?1 AND kind = 'space'",
            )
            .bind(spaceThreadId, status === "" ? null : status),
          context.db
            .prepare(
              "UPDATE space SET waiting_on_input = ?2 WHERE thread_id = ?1",
            )
            .bind(spaceThreadId, waiting ? 1 : 0),
        ]);
        await announceSpace(context);
        return {
          output: {
            status: status === "" ? null : status,
            waiting_on_input: waiting,
          },
        };
      },
    }),
    defineTool({
      ...tool("archive_threads"),
      input: v.object({
        query: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(THREAD_SEARCH_QUERY_MAX_LENGTH),
          v.description(describe("archive_threads", "query")),
        ),
        dryRun: v.pipe(
          v.boolean(),
          v.description(describe("archive_threads", "dryRun")),
        ),
      }),
      run: async ({ data }) => {
        const context = getContext();
        const owner = await space(context);
        // Only the owner's own message (`actsAsOwner`) reaches the owner's
        // other private Threads; anyone else, a response that also read
        // their message, or an automation reaches only this shared Space's
        // own threads.
        const familyRoot = actsAsOwner(owner.owner_user_id, responseRequesters)
          ? undefined
          : (await readCallingThread(context.db, spaceThreadId))
              .sharedFamilyRoot;
        const matches: Array<{ id: string; title: string }> = [];
        let cursor: string | undefined;
        for (let page = 0; page < 5; page++) {
          const result = await searchThreads({
            db: context.db,
            bindings: context.bindings,
            scope: {
              userId: owner.owner_user_id,
              ...(familyRoot === undefined ? {} : { familyRoot }),
            },
            query: data.query,
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const hit of result.items) {
            const item = searchThreadsItem(hit);
            if (
              item.ownerUserId === owner.owner_user_id &&
              !item.archived &&
              item.id !== spaceThreadId &&
              // The search still shows the owner's other shared threads.
              (familyRoot === undefined || item.parentThreadId === familyRoot)
            )
              matches.push({ id: item.id, title: item.title });
          }
          cursor = result.nextCursor;
          if (cursor === undefined) break;
        }
        // Never a Space: archiving one ends its whole room.
        const spaces = new Set(
          (
            await context.db
              .prepare(
                `SELECT id FROM threads WHERE kind = 'space'
                   AND id IN (SELECT value FROM json_each(?1))`,
              )
              .bind(JSON.stringify(matches.map(({ id }) => id)))
              .all<{ id: string }>()
          ).results.map(({ id }) => id),
        );
        const targets = matches.filter(({ id }) => !spaces.has(id));
        if (data.dryRun)
          return {
            output: {
              dryRun: true,
              count: targets.length,
              sample: targets.slice(0, 10).map(({ title }) => title),
            },
          };
        const failed: string[] = [];
        let archived = 0;
        for (const target of targets) {
          const { response } = await ownerRequest(
            {
              bindings: context.bindings,
              ownerUserId: owner.owner_user_id,
              sourceThreadId: spaceThreadId,
              ...(context.waitUntil === undefined
                ? {}
                : { waitUntil: context.waitUntil }),
            },
            "PATCH",
            `/v1/threads/${encodeURIComponent(target.id)}/archive`,
            { archived: true },
          );
          if (response.ok) archived += 1;
          else failed.push(target.id);
        }
        return {
          output: {
            dryRun: false,
            archived,
            ...(failed.length === 0 ? {} : { failed }),
          },
        };
      },
    }),
    defineTool({
      ...tool("get_current_time"),
      input: v.object({}),
      run: async () => {
        const context = getContext();
        const owner = await space(context);
        const timeZone = await ownerTimeZone(context.db, owner.owner_user_id);
        const now = new Date();
        let local: string;
        try {
          local = now.toLocaleString("en-US", {
            timeZone,
            dateStyle: "full",
            timeStyle: "long",
          });
        } catch {
          local = now.toUTCString();
        }
        return { output: { now: now.toISOString(), timeZone, local } };
      },
    }),
    defineTool({
      ...tool("get_current_user_identity"),
      input: v.object({}),
      run: async () => {
        const context = getContext();
        const owner = await space(context);
        const asker = actorFor(owner.owner_user_id);
        const person = async (userId: string) => {
          const [identity, email] = await Promise.all([
            userIdentity(context.db, userId as UserId),
            context.db
              .prepare('SELECT email FROM "user" WHERE id = ?')
              .bind(userId)
              .first<string>("email"),
          ]);
          return { userId, ...identity, ...(email === null ? {} : { email }) };
        };
        return {
          output: {
            actsAs: await person(owner.owner_user_id),
            ...(asker === undefined || asker === owner.owner_user_id
              ? {}
              : {
                  asker: {
                    userId: asker,
                    ...(await userIdentity(context.db, asker)),
                  },
                }),
          },
        };
      },
    }),
    defineTool({
      ...tool("list_workspace_members"),
      input: v.object({}),
      run: async () => {
        const context = getContext();
        const owner = await space(context);
        const workspaceId =
          owner.shared_workspace_id ??
          (await ownerWorkspaceId(context.db, owner.owner_user_id));
        if (workspaceId === undefined)
          return {
            output: {
              members: [
                {
                  userId: owner.owner_user_id,
                  ...(await userIdentity(context.db, owner.owner_user_id)),
                  role: "owner",
                },
              ],
            },
          };
        const { results } = await context.db
          .prepare(
            `SELECT "user".id AS user_id,
                    ${displayNameSql('"user"', "account")} AS name,
                    account.username AS handle, member.role,
                    ${userImageSql('"user"', "account")} AS image
               FROM member
               JOIN "user" ON "user".id = member.userId
               LEFT JOIN personal_account AS account ON account.user_id = "user".id
              WHERE member.organizationId = ?1
              ORDER BY member.createdAt, "user".id
              LIMIT 500`,
          )
          .bind(workspaceId)
          .all<{
            user_id: string;
            name: string | null;
            handle: string | null;
            role: string;
          }>();
        return {
          output: {
            members: results.map((row) => ({
              userId: row.user_id,
              name: row.name?.trim() || "Member",
              ...(row.handle === null || row.handle === ""
                ? {}
                : { handle: row.handle }),
              role: row.role,
            })),
          },
        };
      },
    }),
    defineTool({
      ...tool("search_dx_documentation"),
      input: v.object({
        query: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(500),
          v.description(describe("search_dx_documentation", "query")),
        ),
      }),
      run: async ({ data }) => ({
        output: { results: searchDxDocumentation(data.query) },
      }),
    }),
  ];
};
