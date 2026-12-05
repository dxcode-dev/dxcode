import type { ThreadId, UserId } from "@dx/domain";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { moveHomeArtifacts } from "./artifact-library/moves.js";
import { purgeUnsentAttachments } from "./attachments/store.js";
import { attachmentTransfer } from "./attachments/transfer.js";
import { sweepAutomations } from "./automations/sweep.js";
import { sweepBugReportForwards } from "./bug-reports/forwarding.js";
import {
  ExecutionWorkspaces,
  type ExecutionWorkspacesLayer,
  executionWorkspacesOf,
  pauseIdleAgent37Instance,
  sweepIdleDeadlines,
} from "./execution/execution.js";
import type { Bindings } from "./http/types.js";
import {
  attachmentLogger,
  bugReportLogger,
  conversationLogger,
  notificationLogger,
  orbProvidersLogger,
  settingsPersistenceLogger,
  sourceControlLogger,
  threadDeletionLogger,
  threadPersistenceLogger,
  threadStorageLogger,
} from "./logging.js";
import {
  sweepSnoozeWakes,
  THREAD_SWEEP_CRON,
} from "./notifications/notifications.js";
import {
  hourlyFilesPass,
  purgeDepartedPersonFiles,
  purgeRemovedInstallFiles,
} from "./plugins/files/store.js";
import { pruneRateAdmissions } from "./plugins/rates/rates.js";
import { sweepPluginServices } from "./plugins/services/lifecycle.js";
import { pluginServiceLogger } from "./plugins/services/log.js";
import { sweepServiceSchedules } from "./plugins/services/schedules.js";
import { waitUntil } from "./runtime/wait-until.js";
import { refreshModelsDev } from "./settings/model-routing/live-catalog.js";
import {
  purgeRemovedInstallWebFiles,
  sweepInstallWebFiles,
} from "./settings/plugins/bundles/web-files.js";
import {
  scheduleUsageRetention,
  scheduleWorkspaceUsageBackfill,
} from "./settings/usage/retention.js";
import { sweepArtifactAgentWakes } from "./thread-artifacts/ask-effects.js";
import { threadArtifactLogger } from "./thread-artifacts/logger.js";
import { sweepDeletedArtifacts } from "./thread-artifacts/store.js";
import { sweepThreadDeletions } from "./thread-deletion/cleanup.js";
import { deployedThreadCleanup } from "./thread-deletion/routes.js";
import { sweepThreadStorage } from "./thread-storage/store.js";
import { ownerPrincipal, Threads, withThreads } from "./threads/threads.js";

/**
 * The Worker's cron handler. Every tick sweeps snoozed Threads, retries
 * unfinished Thread deletions and undelivered first messages, settles turns
 * whose settlement was missed, deletes expired Thread storage files, fires
 * due schedules, polls GitHub subscriptions, renews Bitbucket and GitHub user
 * tokens, charges metered Orb time, and retries bug reports still
 * to forward to the central deployment, delivers conversation messages a
 * plugin call left waiting, and deletes plugin rate rows past
 * every window; the daily tick also runs
 * usage and attachment retention.
 */
/** The minute of each hour the plugin event prune runs. */
const EVENT_PRUNE_MINUTE = 17;
/** The minute of each hour the sweep of plugin web files runs. */
const WEB_FILES_SWEEP_MINUTE = 37;
/**
 * Installs one sweep takes: each is a D1 read, its R2 listing (a call per
 * thousand objects, five for `web.files`' 5,000), and a delete per thousand
 * orphans, so 50 stay far below a cron run's subrequests.
 */
const WEB_FILES_SWEEP_INSTALLS = 50;
/** The minute of each hour the plugin files' pass runs. */
const PLUGIN_FILES_PASS_MINUTE = 41;
/**
 * Stale writes, and installs whose counter it sets from their rows, one
 * pass takes: a D1 statement and an R2 delete each for the writes, one
 * statement for every counter.
 */
const PLUGIN_FILES_PASS_LIMIT = 50;

export const scheduled = (
  controller: ScheduledController,
  bindings: Bindings,
  context: ExecutionContext,
) => {
  // The Threads service this cron run's wakes use, built once.
  const threads = Threads.fromEnv(bindings, {
    waitUntil: (promise) => context.waitUntil(promise),
  });
  // The Thread workspaces this cron run's sweeps stop and destroy Orbs in,
  // built once, at the first sweep that needs them.
  let executionWorkspacesLayer: ExecutionWorkspacesLayer | undefined;
  const executionWorkspaces = () => {
    executionWorkspacesLayer ??= ExecutionWorkspaces.fromEnv(bindings, {
      waitUntil,
    });
    return executionWorkspacesOf(executionWorkspacesLayer);
  };
  // Telling someone their snoozed Thread is back cannot wait for a daily
  // pass, so it runs on every tick; the heavy retention work does not.
  context.waitUntil(
    sweepSnoozeWakes(
      bindings,
      new Date(controller.scheduledTime),
      threads,
    ).then((notified) => {
      if (notified > 0)
        notificationLogger.info("Snoozed Threads woke their owners.", {
          event: "snooze_wake_notified",
          notified,
        });
    }),
  );
  // An ask's deadline is minutes away, and an on-call page waits on it.
  context.waitUntil(
    import("./asks/asks.js")
      .then(({ sweepAsks }) =>
        sweepAsks(bindings, new Date(controller.scheduledTime)),
      )
      .then(({ deadlines, expired }) => {
        if (deadlines + expired > 0)
          notificationLogger.info("Asks swept.", {
            event: "asks_swept",
            deadlines,
            expired,
          });
      })
      .catch((cause) =>
        notificationLogger.error("Ask sweep failed.", {
          event: "ask_sweep_failed",
          cause,
        }),
      ),
  );
  // Every source-control provider with rotating tokens renews them here,
  // whether or not anyone uses dx (#1952, #1953).
  context.waitUntil(
    import("./source-control/source-control.js")
      .then(({ SourceControl, sourceControlOf }) =>
        sourceControlOf(SourceControl.fromEnv(bindings)).renewTokens(
          controller.scheduledTime,
        ),
      )
      .catch((cause) =>
        sourceControlLogger.error("Source-control renewal sweep failed.", {
          event: "source_control_token_renewal_sweep_failed",
          cause,
        }),
      ),
  );
  // Models labs released after this deployment: models.dev is read into
  // D1 every few hours, so every model list grows without a release
  // (settings/model-routing/live-catalog.ts).
  if (bindings.DB !== undefined) {
    const db = bindings.DB;
    context.waitUntil(
      refreshModelsDev(db)
        .then((result) => {
          if (result.status === "refreshed")
            settingsPersistenceLogger.info("models.dev catalog refreshed.", {
              event: "models_dev_catalog_refreshed",
              models: result.models,
            });
          else if (result.status === "failed")
            settingsPersistenceLogger.warn(
              "models.dev catalog refresh failed.",
              {
                event: "models_dev_catalog_refresh_failed",
                reason: result.reason,
              },
            );
        })
        .catch((cause) =>
          settingsPersistenceLogger.error(
            "models.dev catalog refresh failed.",
            {
              event: "models_dev_catalog_refresh_failed",
              cause,
            },
          ),
        ),
    );
  }
  // A deleted Thread whose cleanup failed must not keep its sandbox or
  // history for a day, so its retry runs on every tick too.
  context.waitUntil(
    sweepThreadDeletions(
      bindings,
      deployedThreadCleanup(bindings, executionWorkspaces()),
      new Date(controller.scheduledTime),
    ).catch((cause) =>
      threadDeletionLogger.error("Thread deletion sweep failed.", {
        event: "thread_deletion_sweep_failed",
        cause,
      }),
    ),
  );
  // Plugin rates' rows older than every window (plugins/rates/admission.ts).
  if (bindings.DB !== undefined)
    context.waitUntil(
      pruneRateAdmissions(bindings.DB, controller.scheduledTime).catch(
        (cause) =>
          pluginServiceLogger.error("Plugin rate sweep failed.", {
            event: "plugin_rate_sweep_failed",
            cause,
          }),
      ),
    );
  // Messages from outside conversations whose delivery after the plugin's
  // answer never ran or did not finish (conversations/receive.ts).
  if (bindings.DB !== undefined) {
    const db = bindings.DB;
    context.waitUntil(
      Promise.all([
        import("./conversations/receive.js"),
        import("./thread-sharing/service.js"),
        import("./notifications/notifications.js"),
      ])
        .then(
          async ([
            { sweepConversationMessages, sweepConversationReplies },
            { ownerWorkspaceId, shareChannelThread },
            {
              conversationReplyRunner,
              conversationTurnResolver,
              runProviderEvent,
            },
          ]) => {
            const runReply = conversationReplyRunner({
              db,
              runEvent: (provider, event, payload, timeoutMs) =>
                runProviderEvent(
                  bindings,
                  db,
                  provider,
                  event,
                  payload,
                  timeoutMs,
                ),
            });
            await sweepConversationMessages(
              {
                db,
                runReply,
                threads: (question) => withThreads(threads, question),
                actorOf: ownerPrincipal,
                origin: bindings.DX_AUTH_URL?.trim().replace(/\/+$/, "") ?? "",
                ownerWorkspace: (userId) =>
                  ownerWorkspaceId(db, userId as UserId),
                shareWithWorkspace: (share) =>
                  shareChannelThread(db, {
                    threadId: share.threadId as ThreadId,
                    ownerUserId: share.ownerUserId as UserId,
                    workspaceId: share.workspaceId,
                  }),
              },
              controller.scheduledTime,
            );
            // Then the replies, those for messages it gave up on included.
            await sweepConversationReplies(
              {
                db,
                runReply,
                resolveTurn: conversationTurnResolver(threads),
              },
              controller.scheduledTime,
            );
          },
        )
        .catch((cause) =>
          conversationLogger.error("Conversation message sweep failed.", {
            event: "conversation_sweep_failed",
            cause,
          }),
        ),
    );
  }
  // Events between plugins: deliver what is due (plugins/events/outbox.ts).
  // The claim reads a partial index on due rows, so an idle sweep reads none.
  if (bindings.DB !== undefined) {
    const db = bindings.DB;
    context.waitUntil(
      Promise.all([
        import("./plugins/events/outbox.js"),
        import("./plugins/worker-host/worker.js"),
        import("./plugins/services/host.js"),
      ])
        .then(
          ([
            { runPluginEvent, sweepPluginEvents },
            { dispatchPluginEvent },
            { callService },
          ]) =>
            sweepPluginEvents(
              db,
              runPluginEvent(db, {
                dispatch: (dependencies, name, envelope, timeoutMs) =>
                  dispatchPluginEvent(
                    { db, bindings, ...dependencies },
                    name,
                    envelope,
                    timeoutMs,
                  ),
                callProgram: (install, request) =>
                  callService(bindings, install, request),
              }),
              controller.scheduledTime,
            ),
        )
        .catch((cause) =>
          pluginServiceLogger.error("Plugin event sweep failed.", {
            event: "plugin_event_sweep_failed",
            cause,
          }),
        ),
    );
  }
  // Events between plugins: once an hour, deliveries no sweep could claim
  // in time fail, and events past the days their keys are kept go. Only
  // staging runs the daily tick, so this rides the minute one.
  if (
    bindings.DB !== undefined &&
    new Date(controller.scheduledTime).getUTCMinutes() === EVENT_PRUNE_MINUTE
  ) {
    const db = bindings.DB;
    context.waitUntil(
      import("./plugins/events/outbox.js")
        .then(({ prunePluginEvents }) =>
          prunePluginEvents(db, controller.scheduledTime),
        )
        .catch((cause) =>
          pluginServiceLogger.error("Plugin event prune failed.", {
            event: "plugin_event_prune_failed",
            cause,
          }),
        ),
    );
  }
  // Plugins' URL listeners: open what runs, empty what no longer does.
  context.waitUntil(
    import("./plugins/hosts/durable/listeners.js")
      .then(({ sweepPluginListeners }) =>
        sweepPluginListeners(
          bindings,
          new Date(controller.scheduledTime),
          (promise) => context.waitUntil(promise),
        ),
      )
      .catch((cause) =>
        pluginServiceLogger.error("Plugin listener sweep failed.", {
          event: "plugin_listener_sweep_failed",
          cause,
        }),
      ),
  );
  // Plugins' own objects: destroy the removed, close the off, move the
  // updated to their new code (plugins/objects/sweep.ts).
  context.waitUntil(
    import("./plugins/objects/sweep.js")
      .then(({ sweepPluginObjects }) =>
        sweepPluginObjects(
          bindings,
          new Date(controller.scheduledTime),
          (promise) => context.waitUntil(promise),
        ),
      )
      .catch((cause) =>
        pluginServiceLogger.error("Plugin object sweep failed.", {
          event: "plugin_object_sweep_failed",
          cause,
        }),
      ),
  );
  // A new Thread whose request ended before its agent admitted the first
  // message must not sit silent, so its delivery retries on every tick.
  context.waitUntil(
    // Imported on use: it loads DxAgent, which the cron needs only here.
    import("./threads/initial-dispatch-delivery.js")
      .then(({ sweepPendingInitialDispatches }) =>
        sweepPendingInitialDispatches(bindings, controller.scheduledTime),
      )
      .then((outcomes) => {
        if (outcomes.length > 0)
          threadPersistenceLogger.info("Pending first messages delivered.", {
            event: "thread_initial_dispatch_sweep_completed",
            admitted: outcomes.filter(({ kind }) => kind === "admitted").length,
            failed: outcomes.filter(({ kind }) => kind === "failed").length,
            pending: outcomes.filter(({ kind }) => kind === "pending").length,
          });
      })
      .catch((cause) =>
        threadPersistenceLogger.error("Pending first message sweep failed.", {
          event: "thread_initial_dispatch_sweep_failed",
          cause,
        }),
      ),
  );
  // Changes mutation leases a command never released (thread-changes/).
  context.waitUntil(
    import("./thread-changes/repository-d1.js")
      .then(({ sweepExpiredMutationLeases }) =>
        bindings.DB === undefined
          ? 0
          : sweepExpiredMutationLeases(bindings.DB, controller.scheduledTime),
      )
      .catch((cause) =>
        threadPersistenceLogger.error("Expired Changes lease sweep failed.", {
          event: "thread_changes_lease_sweep_failed",
          cause,
        }),
      ),
  );
  // A turn whose settlement dx missed would show as running forever: the
  // header's Orb, the Space card and tab, the sidebar (threads/activity.ts).
  context.waitUntil(
    import("./threads/activity.js")
      .then(({ reconcileStaleThreadActivity }) =>
        reconcileStaleThreadActivity(
          bindings,
          controller.scheduledTime,
          threads,
        ),
      )
      .then((settled) => {
        if (settled > 0)
          threadPersistenceLogger.info("Missed turn settlements recorded.", {
            event: "thread_activity_reconciled",
            settled,
          });
      })
      .catch((cause) =>
        threadPersistenceLogger.error("Thread activity reconcile failed.", {
          event: "thread_activity_reconcile_failed",
          cause,
        }),
      ),
  );
  // A temporary Thread storage file lasts three hours, so its sweep cannot
  // wait for the daily tick either.
  context.waitUntil(
    sweepThreadStorage(
      bindings,
      attachmentTransfer(bindings),
      controller.scheduledTime,
    )
      .then((deleted) => {
        if (deleted > 0)
          threadStorageLogger.info("Expired Thread storage files deleted.", {
            event: "thread_storage_sweep_completed",
            deleted,
          });
      })
      .catch((cause) =>
        threadStorageLogger.error("Thread storage sweep failed.", {
          event: "thread_storage_sweep_failed",
          cause,
        }),
      ),
  );
  // A removed install's web/ files, when its removal or its workspace's
  // deletion could not delete them (settings/plugins/bundles/web-files.ts).
  const webFilesDb = bindings.DB;
  if (webFilesDb !== undefined)
    context.waitUntil(
      purgeRemovedInstallWebFiles(webFilesDb, bindings.DX_STORAGE, {
        limit: 20,
      }),
    );
  // Once an hour, a live install's objects that no file row of its active
  // version names: an update that failed or died, or a delete that failed.
  if (
    webFilesDb !== undefined &&
    new Date(controller.scheduledTime).getUTCMinutes() ===
      WEB_FILES_SWEEP_MINUTE
  )
    context.waitUntil(
      sweepInstallWebFiles(webFilesDb, bindings.DX_STORAGE, {
        limit: WEB_FILES_SWEEP_INSTALLS,
        now: controller.scheduledTime,
      }),
    );
  // A removed install's files, when its removal or its workspace's deletion
  // could not delete them; once an hour, writes whose Worker died, each
  // install's counter set from its rows, and departed people's files
  // (plugins/files/store.ts).
  if (webFilesDb !== undefined) {
    context.waitUntil(
      purgeRemovedInstallFiles(webFilesDb, bindings.DX_STORAGE, { limit: 20 }),
    );
    if (
      new Date(controller.scheduledTime).getUTCMinutes() ===
      PLUGIN_FILES_PASS_MINUTE
    ) {
      context.waitUntil(
        hourlyFilesPass(webFilesDb, bindings.DX_STORAGE, {
          limit: PLUGIN_FILES_PASS_LIMIT,
          writingMs: PLUGIN_LIMITS["files.put"].writingMinutes * 60_000,
          now: controller.scheduledTime,
        }),
      );
      // People who left a workspace whose apps still hold their files, when
      // the purge at their leaving failed: it reads every person's file
      // row, so once an hour, not each minute.
      context.waitUntil(
        purgeDepartedPersonFiles(webFilesDb, bindings.DX_STORAGE, {
          limit: 20,
        }),
      );
    }
  }
  // Schedules and GitHub events wake Threads; a dx run ends with its turn,
  // so nothing else would (automations/wake.ts).
  context.waitUntil(
    sweepAutomations(bindings, new Date(controller.scheduledTime), threads),
  );
  // Plugin services: their schedules, and keeping services and plugin Orbs
  // in step with installs (plugins/services/lifecycle.ts).
  context.waitUntil(
    Promise.all([
      sweepServiceSchedules(
        bindings,
        new Date(controller.scheduledTime),
        (promise) => context.waitUntil(promise),
      ),
      sweepPluginServices(
        bindings,
        new Date(controller.scheduledTime),
        (promise) => context.waitUntil(promise),
        executionWorkspaces(),
      ),
    ]).catch((cause: unknown) =>
      pluginServiceLogger.error("Plugin service sweep failed.", {
        event: "plugin_service_sweep_failed",
        cause,
      }),
    ),
  );
  // A bug report the central deployment did not take yet is retried while
  // it may still arrive (bug-reports/forwarding.ts).
  context.waitUntil(
    sweepBugReportForwards(bindings, new Date(controller.scheduledTime)).catch(
      (cause) =>
        bugReportLogger.error("Bug report forward sweep failed.", {
          event: "bug_report_forward_sweep_failed",
          cause,
        }),
    ),
  );
  // Standalone artifacts that lived in an artifact home until 0198: their
  // R2 objects move from the home's prefix to their own.
  context.waitUntil(
    moveHomeArtifacts(bindings)
      .then((moved) => {
        if (moved > 0)
          threadArtifactLogger.info("Home artifacts moved.", {
            event: "standalone_artifact_moved",
            moved,
          });
      })
      .catch((cause) =>
        threadArtifactLogger.error("Home artifact move failed.", {
          event: "standalone_artifact_move_failed",
          cause,
        }),
      ),
  );
  // Notify agent's trailing wakes: each closed window others joined gets
  // one, built now (thread-artifacts/agent-wake-window.ts).
  context.waitUntil(
    sweepArtifactAgentWakes(bindings, {
      now: controller.scheduledTime,
      threads,
    }).catch((cause) =>
      threadArtifactLogger.error("Artifact trailing wake sweep failed.", {
        event: "thread_artifact_trailing_sweep_failed",
        cause,
      }),
    ),
  );
  // An idle Orb whose provider cannot pause it by itself (Agent37) pauses
  // within a minute of its deadline.
  context.waitUntil(
    sweepIdleDeadlines(
      bindings,
      {
        agent37: (sweepBindings, instanceId, threadId) =>
          pauseIdleAgent37Instance(sweepBindings, instanceId, threadId),
      },
      controller.scheduledTime,
    )
      .then((paused) => {
        if (paused > 0)
          orbProvidersLogger.info("Idle Orbs paused.", {
            event: "orb_idle_paused",
            paused,
          });
      })
      .catch((cause) =>
        orbProvidersLogger.error("Idle Orb sweep failed.", {
          event: "orb_idle_sweep_failed",
          cause,
        }),
      ),
  );
  // Orb time a deployment meters is charged every 2 to 3 minutes while the
  // Orb runs and once more when it stops (public dx meters nothing), by the
  // policy this cron run's Thread workspaces service was built with.
  context.waitUntil(
    Promise.resolve()
      .then(() =>
        executionWorkspaces().orbBilling.settle?.(controller.scheduledTime),
      )
      .then((stopped) => {
        if (stopped !== undefined && stopped > 0)
          orbProvidersLogger.info("Orbs out of credit stopped.", {
            event: "orb_time_out_of_credit",
            stopped,
          });
      })
      .catch((cause) =>
        orbProvidersLogger.error("Orb time settlement failed.", {
          event: "orb_time_settle_failed",
          cause,
        }),
      ),
  );
  // Grants past their date lapse, where a deployment registers expiring
  // grants (public dx has none).
  const expiryDatabase = bindings.DB;
  if (expiryDatabase !== undefined)
    context.waitUntil(
      import("./execution/credit-expiry-registration.js")
        .then(({ registeredCreditExpiry }) =>
          registeredCreditExpiry(expiryDatabase, controller.scheduledTime),
        )
        .then((expired) => {
          if (expired > 0)
            orbProvidersLogger.info("Expired grants written off.", {
              event: "credit_expiry_swept",
              expired,
            });
        })
        .catch((cause) =>
          orbProvidersLogger.error("Credit expiry sweep failed.", {
            event: "credit_expiry_sweep_failed",
            cause,
          }),
        ),
    );
  // Orbs left unused past the deployment's retention go, and their Threads
  // stay archived for good, where a deployment registers a retention
  // (public dx keeps every Orb).
  context.waitUntil(
    import("./execution/orb-retention-registration.js")
      .then(({ registeredOrbRetention }) =>
        registeredOrbRetention(bindings, {
          now: controller.scheduledTime,
          waitUntil: (promise) => context.waitUntil(promise),
        }),
      )
      .catch((cause) =>
        orbProvidersLogger.error("Orb retention sweep failed.", {
          event: "orb_retention_sweep_failed",
          cause,
        }),
      ),
  );
  scheduleWorkspaceUsageBackfill(bindings, context);
  if (controller.cron === THREAD_SWEEP_CRON) return;
  scheduleUsageRetention(controller, bindings, context);
  // Bodies of deleted artifacts still stored: a deleted account's Threads'
  // artifacts, or a delete whose purge failed.
  context.waitUntil(
    sweepDeletedArtifacts(bindings).catch((cause) =>
      threadArtifactLogger.error("Deleted artifact sweep failed.", {
        event: "thread_artifact_sweep_failed",
        cause,
      }),
    ),
  );
  const transfer = attachmentTransfer(bindings);
  if (transfer === undefined) return;
  context.waitUntil(
    purgeUnsentAttachments(bindings, transfer, controller.scheduledTime, {
      limit: 500,
    })
      .then((deleted) =>
        attachmentLogger.info("Unsent attachments purged.", {
          event: "attachment_retention_completed",
          deleted,
        }),
      )
      .catch(() =>
        attachmentLogger.error("Unsent attachment retention failed.", {
          event: "attachment_retention_failed",
        }),
      ),
  );
};
