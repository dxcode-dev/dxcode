import { defineTool, type ToolDefinition } from "@flue/runtime";
import * as v from "valibot";
import {
  FILTER_KINDS,
  type FilterKind,
  type IssueReader,
  type IssueToolField,
  type IssueToolProvider,
  type SubscriptionFilter,
} from "../source-control/source-control.js";
import type { AutomationToolScope } from "./agent-tools.js";
import {
  linkOfSubscription,
  linkThreadAndList,
  saveLinkSubject,
} from "./links.js";
import { catchUpCi, deliveryOf } from "./source-events.js";
import {
  createSubscription,
  DEFAULT_LIFETIME_MS,
  DELIVERIES_PER_HOUR,
  deleteSubscription,
  filterOf,
  listOwnerSubscriptions,
  MAX_LIFETIME_MS,
  NEW_THREADS_PER_HOUR,
  readSubscription,
  recentEvents,
  replaceSubscription,
  type SubscriptionInput,
  type SubscriptionRow,
  savePullSubject,
  setSubscriptionEnabled,
  setSubscriptionTitle,
  subscriptionView,
} from "./subscriptions.js";

/**
 * The event subscription and issue link tools, built once for each provider
 * that supplies its part (wiki/architecture-direction.md, "Provider tools":
 * dx owns the feature, the provider owns the tool). The provider's id names
 * them (`create_<id>_subscription`, `link_<id>_issue`), its facts write the
 * words only it knows, and its adapter reads as the Thread's owner. Example:
 * GitHub's are `create_github_subscription` and the rest, as they always
 * were; Bitbucket supplies no part, so it has none.
 */

type ThreadToolsContext = ReturnType<AutomationToolScope["getContext"]>;
type CallingThread = Awaited<ReturnType<AutomationToolScope["readOwner"]>>;

export const description = (lines: ReadonlyArray<string>) => lines.join("\n\n");

export const text = (max: number, about: string) =>
  v.pipe(v.string(), v.minLength(1), v.maxLength(max), v.description(about));

/** The subscribe tool's name for `provider`: `create_github_subscription`. */
export const subscribeToolName = (provider: IssueToolProvider) =>
  `create_${provider.id}_subscription`;

/** A provider field of the subscription tools, as its schema. */
const fieldSchema = (field: IssueToolField) =>
  field.kind === "choice"
    ? v.optional(
        v.pipe(v.picklist(field.options), v.description(field.description)),
      )
    : v.optional(text(field.max, field.description));

/** A type, not an interface: tool input is a record of its fields. */
type SubscriptionArgs = {
  readonly title?: string;
  readonly repository?: string;
  readonly filter_kind?: FilterKind;
  readonly issue_label?: string;
  readonly pr_label?: string;
  readonly issue_number?: number;
  readonly pr_number?: number;
  readonly commit_sha?: string;
  readonly expires_at?: string;
  readonly automatic?: boolean;
  readonly branch?: string;
  readonly destination?: "this-thread" | "new-thread";
  readonly thread?: string;
  readonly agent_mode?: string;
  readonly instructions?: string;
};

/** The six tools of one provider. */
export const createProviderTools = (
  provider: IssueToolProvider,
  scope: AutomationToolScope,
): ToolDefinition[] => {
  const { facts, displayName } = provider;
  const { callingThreadId, withOwner, targetThread, creator } = scope;
  const names = {
    create: subscribeToolName(provider),
    list: `list_${provider.id}_subscriptions`,
    get: `get_${provider.id}_subscription`,
    update: `update_${provider.id}_subscription`,
    delete: `delete_${provider.id}_subscription`,
    link: `link_${provider.id}_issue`,
  };
  const repositoryText = `${displayName} repository as owner/name.`;
  const notRepository = `repository must be a ${displayName} repository as owner/name.`;

  /** The provider's reads; it has them wherever its tools were built. */
  const eventsOf = (context: ThreadToolsContext) => {
    const events = scope.sourceControl(context).issueEvents(provider.id);
    if (events === undefined)
      throw new Error(`${displayName} is not enabled on this deployment.`);
    return events;
  };

  /** Delivers through the source control and Threads the tools run with. */
  const deliveryFor = (context: ThreadToolsContext) =>
    deliveryOf(
      {
        bindings: context.bindings,
        threads: scope.threads(context),
        sourceControl: scope.sourceControl(context),
      },
      provider.id,
    );

  /**
   * Like `withOwner`, and resolves the calling Thread's reader at the same
   * time: one round trip instead of two in a row. `readerFor(threadId)`
   * gives that reader for the calling Thread and resolves any other
   * Thread's.
   */
  const withOwnerAndReader = async <T>(
    use: (
      context: ThreadToolsContext,
      owner: CallingThread,
      readerFor: (threadId: string) => Promise<IssueReader | undefined>,
    ) => Promise<T>,
  ) => {
    const context = scope.getContext();
    const events = eventsOf(context);
    // The reader and the calling Thread (whether it is active, read every
    // call) together: the reader is never used for an archived or deleted
    // Thread, even with its owner and Project kept.
    const own = scope
      .sourceThread(context)
      .then((thread) =>
        thread === undefined ? undefined : events.threadReader(thread),
      );
    own.catch(() => undefined);
    const owner = await scope.readOwner(context);
    if (!owner.active)
      throw new Error(
        "This Thread is archived or deleted, so it reads nothing with its owner's credentials.",
      );
    return use(context, owner, async (threadId) =>
      threadId === callingThreadId
        ? own
        : events.ownerReader(threadId, owner.ownerUserId),
    );
  };

  const ownSubscription = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    id: string,
  ) => {
    const row = await readSubscription(context.db, id);
    if (
      row === null ||
      row.owner_user_id !== owner.ownerUserId ||
      row.provider !== provider.id
    )
      throw new Error(`${displayName} subscription ${id} was not found.`);
    await targetThread(context, owner, row.thread_id);
    return row;
  };

  const view = (row: SubscriptionRow) => subscriptionView(provider, row);

  // --- Subscription input, shared by create and update ---------------
  const subscriptionFields = {
    title: text(200, "Short subscription title."),
    repository: v.optional(text(200, repositoryText)),
    filter_kind: v.pipe(
      v.picklist(FILTER_KINDS),
      v.description(
        "ci: a commit's CI result. pr-comments: comments, reviews, merge, close, and merge-queue changes on one PR. issue-comments: comments on one issue. issue-opened, pr-opened: each newly opened issue or PR.",
      ),
    ),
    issue_label: v.optional(
      text(100, "Optional exact label for issue-opened events."),
    ),
    pr_label: v.optional(
      text(100, "Optional exact label for pr-opened events."),
    ),
    issue_number: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.description("Required for issue-comments."),
      ),
    ),
    pr_number: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.description("Required for pr-comments."),
      ),
    ),
    commit_sha: v.optional(
      v.pipe(
        v.string(),
        v.regex(
          /^[0-9a-fA-F]{7,40}$/,
          "Use a commit SHA or a prefix of at least 7 hex characters.",
        ),
        v.description(
          `Required for ci: the pushed commit's full SHA, or a prefix of at least 7 characters that dx resolves through ${displayName}.`,
        ),
      ),
    ),
    ...Object.fromEntries(
      facts.ci.fields.map((field) => [field.name, fieldSchema(field)]),
    ),
    expires_at: v.optional(
      v.pipe(
        v.string(),
        v.check(
          (value) => !Number.isNaN(Date.parse(value)),
          "Use an ISO 8601 time.",
        ),
        v.description(
          "Optional ISO 8601 expiry, at most a year away. CI and comment subscriptions otherwise end after 30 days.",
        ),
      ),
    ),
    automatic: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "True only for a this-thread follow-up you create after opening a PR or pushing. An automatic CI follow-up needs branch; creating it again for a new push moves it to the new commit.",
        ),
      ),
    ),
    branch: v.optional(
      text(
        250,
        "The exact pushed branch; only with automatic true and filter_kind ci, where it is required.",
      ),
    ),
    destination: v.optional(
      v.pipe(
        v.picklist(["this-thread", "new-thread"]),
        v.description(
          "this-thread (default) wakes this Thread, or the thread override. new-thread starts a child Thread per new issue or PR (issue-opened and pr-opened only); use it only when the user asks for one.",
        ),
      ),
    ),
    thread: v.optional(
      text(
        128,
        "Another of the owner's Thread IDs to deliver to, with destination this-thread.",
      ),
    ),
    agent_mode: v.optional(
      text(
        128,
        "Mode for each new-thread Thread, from list_agent_modes. Omit to use this Thread's.",
      ),
    ),
    instructions: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(32_000),
        v.description(
          "Task for each new-thread Thread, in the user's words. Without it the Thread summarizes the issue or PR. On update, an empty string removes it.",
        ),
      ),
    ),
  };

  /**
   * An issue or PR subscribed to after it opened missed its opening
   * webhook: read it once, so the header lists its title. Webhooks keep it
   * current after. Only the subscribing Thread gets it: its reader just
   * read the repository, while other Threads' owners may have lost access.
   */
  const saveSubjectOnce = async (
    context: ThreadToolsContext,
    row: SubscriptionRow,
    reader: IssueReader,
  ) => {
    const link = linkOfSubscription(row.filter_kind, filterOf(row));
    if (link === undefined) return;
    if (link.kind === "pull") {
      const subject = await reader
        .readPull(row.repository, link.number)
        .catch(() => undefined);
      if (subject !== undefined)
        await savePullSubject(
          context.db,
          provider.id,
          row.repository,
          link.number,
          subject,
          [row.thread_id],
        );
      return;
    }
    const item = await reader
      .readItem(row.repository, link.number)
      .catch(() => undefined);
    if (item?.subject !== undefined)
      await saveLinkSubject(
        context.db,
        provider.id,
        row.repository,
        link.number,
        item.kind,
        item.subject,
        [row.thread_id],
      );
  };

  /**
   * Validates the arguments and reads the provider as the Thread's
   * command-line tool would. The repository check, whether the provider
   * sends its events, and the commit lookup run together.
   */
  const subscriptionInput = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    args: SubscriptionArgs,
    readerFor: (threadId: string) => Promise<IssueReader | undefined>,
    /** The Thread a re-saved subscription already delivers to. */
    savedThreadId?: string,
  ): Promise<{
    readonly input: SubscriptionInput;
    readonly reader: IssueReader;
  }> => {
    const kind = args.filter_kind as FilterKind;
    const destination = args.destination ?? "this-thread";
    if (args.repository === undefined || !facts.isRepository(args.repository))
      throw new Error(notRepository);
    if (destination === "new-thread") {
      if (kind !== "issue-opened" && kind !== "pr-opened")
        throw new Error(
          "destination new-thread is for issue-opened and pr-opened only.",
        );
      if (args.thread !== undefined)
        throw new Error("thread is only for destination this-thread.");
    } else if (args.instructions !== undefined && args.instructions !== "")
      throw new Error("instructions are only for destination new-thread.");
    if (args.automatic === true && destination !== "this-thread")
      throw new Error("automatic follow-ups deliver to this Thread.");
    if (
      args.branch !== undefined &&
      !(args.automatic === true && kind === "ci")
    )
      throw new Error("branch is only for automatic CI follow-ups.");
    if (args.automatic === true && kind === "ci" && args.branch === undefined)
      throw new Error(
        "An automatic CI follow-up needs the exact pushed branch.",
      );
    if (args.automatic === true && kind !== "ci" && kind !== "pr-comments")
      throw new Error("automatic is for CI and PR comment follow-ups.");
    scope.checkAgentMode(owner, args.agent_mode);
    const threadId = await targetThread(
      context,
      owner,
      args.thread ?? savedThreadId,
    );
    const reader = await readerFor(threadId);
    if (reader === undefined) throw new Error(facts.texts.noCredentials);
    if (kind === "ci") {
      if (args.commit_sha === undefined)
        throw new Error("ci needs commit_sha.");
      facts.ci.check(args);
    }
    const repository = args.repository;
    const [reachable, hears, commit] = await Promise.allSettled([
      reader.checkRepository(repository),
      eventsOf(context).hearsRepository(repository),
      kind === "ci" && args.commit_sha !== undefined
        ? reader.resolveCommit(repository, args.commit_sha)
        : Promise.resolve(undefined),
    ]);
    // Reported in the order they were checked one at a time.
    if (reachable.status === "rejected") throw reachable.reason;
    if (hears.status === "rejected") throw hears.reason;
    if (!hears.value) throw new Error(facts.texts.notListening(repository));
    if (commit.status === "rejected") throw commit.reason;
    let filter: SubscriptionFilter;
    switch (kind) {
      case "ci":
        filter = facts.ci.filter(
          {
            commitSha: commit.value as string,
            ...(args.branch === undefined ? {} : { branch: args.branch }),
          },
          args,
        );
        break;
      case "pr-comments":
        if (args.pr_number === undefined)
          throw new Error("pr-comments needs pr_number.");
        filter = { prNumber: args.pr_number };
        break;
      case "issue-comments":
        if (args.issue_number === undefined)
          throw new Error("issue-comments needs issue_number.");
        filter = { issueNumber: args.issue_number };
        break;
      case "issue-opened":
        filter =
          args.issue_label === undefined ? {} : { label: args.issue_label };
        break;
      case "pr-opened":
        filter = args.pr_label === undefined ? {} : { label: args.pr_label };
        break;
    }
    const expiresAt =
      args.expires_at !== undefined
        ? new Date(args.expires_at).toISOString()
        : kind === "issue-opened" || kind === "pr-opened"
          ? null
          : new Date(Date.now() + DEFAULT_LIFETIME_MS).toISOString();
    if (expiresAt !== null && expiresAt <= new Date().toISOString())
      throw new Error("expires_at is in the past.");
    if (
      expiresAt !== null &&
      expiresAt > new Date(Date.now() + MAX_LIFETIME_MS).toISOString()
    )
      throw new Error("expires_at is more than a year away.");
    return {
      input: {
        provider: provider.id,
        title: args.title as string,
        repository,
        kind,
        filter,
        destination,
        threadId,
        projectId: null,
        agentMode:
          destination === "new-thread" ? (args.agent_mode ?? null) : null,
        instructions:
          destination === "new-thread" && args.instructions
            ? args.instructions
            : null,
        automatic: args.automatic === true,
        expiresAt,
      },
      reader,
    };
  };

  const fullView = async (
    context: ThreadToolsContext,
    row: SubscriptionRow,
  ) => ({
    ...view(row),
    recentEvents: (await recentEvents(context.db, row.id)).map((event) => ({
      summary: event.summary,
      ...(event.url === null ? {} : { url: event.url }),
      status: event.status,
      ...(event.delivered_thread_id === null
        ? {}
        : { threadId: event.delivered_thread_id }),
      at: event.created_at,
    })),
  });

  const subscriptionId = text(64, "The subscription ID, ghs_…");

  return [
    defineTool({
      name: names.create,
      description: description([
        ...facts.texts.subscribe,
        `A new-thread subscription starts at most ${NEW_THREADS_PER_HOUR.subscription} Threads an hour, and the owner's together at most ${NEW_THREADS_PER_HOUR.owner}; events past that are recorded as failed.`,
        `A this-thread subscription wakes its Thread at most ${DELIVERIES_PER_HOUR["this-thread"].subscription} times an hour, and the owner's together at most ${DELIVERIES_PER_HOUR["this-thread"].owner}.`,
        "Set automatic true only for this-thread follow-ups after you open a PR or push: a pr-comments follow-up for the PR, and a CI follow-up for the exact pushed commit and branch. Use destination new-thread only when the user asks for a new Thread per issue or PR.",
        `Creating an equivalent subscription returns the saved one, keeping its paused state and instructions, so success does not mean it is active; read its state, and use ${names.update} to change it.`,
      ]),
      input: v.object({
        ...subscriptionFields,
        repository: text(200, repositoryText),
      }),
      run: async ({ data }) =>
        withOwnerAndReader(async (context, owner, readerFor) => {
          const { input, reader } = await subscriptionInput(
            context,
            owner,
            data,
            readerFor,
          );
          const by = await creator(context, owner, {
            describe: `Create a ${displayName} subscription "${input.title}" (${input.kind}) on ${input.repository}, with the values below.`,
            fields: data,
            makes: {
              kind: "subscription",
              filterKind: input.kind,
              automatic: input.automatic,
              instructions: input.instructions,
              destination: input.destination,
              threadId: input.threadId,
            },
          });
          const { row, existed } = await createSubscription(
            context.db,
            owner.ownerUserId,
            input,
            new Date(),
            by,
          );
          if (
            !existed &&
            (row.filter_kind === "pr-comments" ||
              row.filter_kind === "issue-comments")
          )
            await saveSubjectOnce(context, row, reader);
          if (row.filter_kind !== "ci")
            return { output: { ...view(row), existed } };
          // Catching up may already finish it.
          await catchUpCi(deliveryFor(context), row);
          const current = (await readSubscription(context.db, row.id)) ?? row;
          return { output: { ...view(current), existed } };
        }),
    }),
    defineTool({
      name: names.list,
      description: `List the owner's ${displayName} event subscriptions with their state. scope this-thread lists only those delivering to this Thread.`,
      input: v.object({
        scope: v.optional(v.picklist(["all", "this-thread"])),
      }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => {
          const rows = (
            await listOwnerSubscriptions(
              context.db,
              owner.ownerUserId,
              data.scope === "this-thread" ? callingThreadId : undefined,
            )
          ).filter((row) => row.provider === provider.id);
          // A shared Thread sees only its own family's subscriptions.
          const visible =
            owner.sharedFamilyRoot === undefined
              ? rows
              : (
                  await Promise.all(
                    rows.map((row) =>
                      targetThread(context, owner, row.thread_id).then(
                        () => row,
                        () => undefined,
                      ),
                    ),
                  )
                ).filter((row) => row !== undefined);
          return {
            output: {
              subscriptions: visible.map((row) => ({
                ...view(row),
                threadTitle: row.thread_title,
                ...(row.last_event_at === null
                  ? {}
                  : { lastEventAt: row.last_event_at }),
              })),
            },
          };
        }),
    }),
    defineTool({
      name: names.get,
      description: `Get one ${displayName} event subscription and the events it delivered recently.`,
      input: v.object({ subscription_id: subscriptionId }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => ({
          output: await fullView(
            context,
            await ownSubscription(context, owner, data.subscription_id),
          ),
        })),
    }),
    defineTool({
      name: names.update,
      description: `Pause or resume a ${displayName} event subscription with enabled, or replace its configuration by passing filter_kind with every field it needs (as for create). Resuming or replacing watches from now: events while it was paused are not delivered. Omit automatic or thread to keep them.`,
      input: v.object({
        subscription_id: subscriptionId,
        enabled: v.optional(v.boolean()),
        ...Object.fromEntries(
          Object.entries(subscriptionFields).map(([key, schema]) => [
            key,
            key === "title" || key === "filter_kind"
              ? v.optional(schema)
              : schema,
          ]),
        ),
      }) as unknown as v.GenericSchema<
        { subscription_id: string; enabled?: boolean } & SubscriptionArgs
      >,
      run: async ({ data }) =>
        withOwnerAndReader(async (context, owner, readerFor) => {
          const current = await ownSubscription(
            context,
            owner,
            data.subscription_id,
          );
          const describe = `Change the ${displayName} subscription "${current.title}": each value below replaces the current one.`;
          if (data.filter_kind === undefined) {
            const configured = Object.keys(subscriptionFields).filter(
              (key) =>
                key !== "title" &&
                (data as Record<string, unknown>)[key] !== undefined,
            );
            if (configured.length > 0)
              throw new Error(
                "Replacing the configuration needs filter_kind and every field it requires.",
              );
            // Pausing (enabled false and nothing else) is stopping; a title
            // or a resume keeps what it makes.
            const by = await creator(
              context,
              owner,
              data.enabled === false && data.title === undefined
                ? { stops: true, describe }
                : {
                    describe,
                    fields: data,
                    makes: {
                      kind: "subscription",
                      filterKind: current.filter_kind,
                      automatic: current.automatic === 1,
                      instructions: current.instructions,
                      destination: current.destination,
                      threadId: current.thread_id,
                    },
                  },
            );
            if (data.title !== undefined)
              await setSubscriptionTitle(context.db, current.id, data.title);
            const row =
              data.enabled === undefined
                ? await readSubscription(context.db, current.id)
                : await setSubscriptionEnabled(
                    context.db,
                    current.id,
                    data.enabled,
                    new Date(),
                    by,
                  );
            return { output: view(row as SubscriptionRow) };
          }
          const { input } = await subscriptionInput(
            context,
            owner,
            {
              ...data,
              title: data.title ?? current.title,
              automatic: data.automatic ?? current.automatic === 1,
              ...(data.agent_mode === undefined && current.agent_mode !== null
                ? { agent_mode: current.agent_mode }
                : {}),
              ...(data.instructions === undefined &&
              current.instructions !== null
                ? { instructions: current.instructions }
                : {}),
            },
            readerFor,
            // Left out, the thread stays the one it delivers to (or starts
            // Threads under), not the calling Thread.
            current.thread_id,
          );
          const by = await creator(context, owner, {
            describe,
            fields: data,
            makes: {
              kind: "subscription",
              filterKind: input.kind,
              automatic: input.automatic,
              instructions: input.instructions,
              destination: input.destination,
              threadId: input.threadId,
            },
          });
          const row = await replaceSubscription(
            context.db,
            current,
            input,
            data.enabled ?? current.enabled === 1,
            new Date(),
            by,
          );
          await catchUpCi(deliveryFor(context), row as SubscriptionRow);
          return { output: view(row as SubscriptionRow) };
        }),
    }),
    defineTool({
      name: names.delete,
      description: `Permanently delete one ${displayName} event subscription.`,
      input: v.object({ subscription_id: subscriptionId }),
      run: async ({ data }) =>
        withOwner(async (context, owner) => {
          const row = await ownSubscription(
            context,
            owner,
            data.subscription_id,
          );
          await creator(context, owner, {
            stops: true,
            describe: `Delete the ${displayName} subscription "${row.title}".`,
          });
          return {
            output: { deleted: await deleteSubscription(context.db, row.id) },
          };
        }),
    }),

    // --- Issue links ---------------------------------------------------
    defineTool({
      name: names.link,
      description: description(facts.texts.link),
      input: v.object({
        repository: text(200, repositoryText),
        number: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description("The issue or pull request number."),
        ),
      }),
      run: async ({ data }) => {
        if (!facts.isRepository(data.repository))
          throw new Error(notRepository);
        return withOwnerAndReader(async (context, _owner, readerFor) => {
          const reader = await readerFor(callingThreadId);
          // Webhooks write each link's title and state, so a link must
          // name an item the owner can read: no credentials, no link.
          if (reader === undefined) throw new Error(facts.texts.noCredentials);
          const item = await reader.readItem(data.repository, data.number);
          const links = await linkThreadAndList(context.db, {
            provider: provider.id,
            threadId: callingThreadId,
            repository: data.repository,
            number: data.number,
            kind: item.kind,
            subject: item.subject,
          });
          return {
            output: {
              linked: {
                repository: data.repository,
                number: data.number,
                kind: item.kind,
                ...(item.subject === undefined
                  ? {}
                  : { title: item.subject.title, state: item.subject.state }),
              },
              links: links.map(
                ({ repository, number, kind }) =>
                  `${repository}#${number} (${kind === "pull" ? "PR" : "issue"})`,
              ),
            },
          };
        });
      },
    }),
  ];
};
