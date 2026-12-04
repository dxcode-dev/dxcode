import type { McpOAuthErrorCode } from "@dx/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import * as React from "react";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import { settle } from "../../../shared/settle.js";
import { Button } from "../../../shared/ui/button.js";
import {
  DialogContent,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import { Input } from "../../../shared/ui/input.js";
import { MemberPolicyToggle } from "../member-policy-toggle.js";
import { SettingsHeading } from "../settings-primitives.js";
import {
  IntegrationCard,
  IntegrationGroup,
  McpLogo,
} from "./integration-card.js";
import { MCP_TEMPLATES, type McpTemplate } from "./mcp-catalog.js";
import {
  beginMcpServerSignIn,
  mcpServersMutationOptions,
} from "./mcp-mutations.js";
import { mcpOAuthReturn } from "./mcp-oauth-return.js";
import {
  emptyMcpPluginRunFields,
  type McpPluginServerSubmit,
  mcpPluginRunErrors,
  mcpPluginRunFieldsForPreset,
  mcpPluginServerInput,
  mcpServerPlace,
  unusedMcpPresets,
} from "./mcp-plugin-run-fields.js";
import {
  AddServerButton,
  McpPluginAddDialog,
  type McpPluginAdding,
} from "./mcp-plugin-servers.js";
import {
  type McpServerData,
  type McpServerRunnerData,
  type McpServersTarget,
  mcpServersQueryOptions,
} from "./mcp-queries.js";
import {
  emptyMcpFields,
  type McpFieldErrors,
  type McpServerFields,
  mcpCreateInput,
  mcpFieldErrors,
  mcpFieldErrorsAfterEdit,
  mcpFieldErrorsShown,
  mcpFieldsComplete,
  mcpFieldsForTemplate,
  mcpServerStatus,
  mcpTemplateForEndpoint,
} from "./mcp-server-fields.js";
import { McpServerForm } from "./mcp-server-form.js";
import { type McpRun, McpServerSheet } from "./mcp-server-sheet.js";

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed.";

/** A card that may be hidden by the search, with what the search matches. */
export interface IntegrationEntry {
  readonly key: string;
  readonly search: string;
  readonly node: React.ReactNode;
}

const matches = (entry: IntegrationEntry, query: string) =>
  query.trim() === "" ||
  query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((word) => entry.search.toLowerCase().includes(word));

function ConnectDialog({
  template,
  open,
  busy,
  workspace,
  onSubmit,
  onDirtyChange,
  onClose,
}: {
  readonly template?: McpTemplate;
  readonly open: boolean;
  readonly busy: boolean;
  readonly workspace: boolean;
  readonly onSubmit: (
    fields: McpServerFields,
    onFieldErrors: (errors: McpFieldErrors) => void,
  ) => Promise<void>;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onClose: () => void;
}) {
  const id = React.useId();
  const [fields, setFields] = React.useState<McpServerFields>(() =>
    template === undefined ? emptyMcpFields : mcpFieldsForTemplate(template),
  );
  const [errors, setErrors] = React.useState<McpFieldErrors>({});
  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      {open ? (
        <DialogContent className="mcp-connect-dialog">
          <DialogTitle>Add MCP Server</DialogTitle>
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              await onSubmit(fields, setErrors);
            }}
          >
            <McpServerForm
              id={id}
              fields={fields}
              errors={errors}
              disabled={busy}
              template={template ?? mcpTemplateForEndpoint(fields.endpoint)}
              onChange={(next) => {
                setErrors(mcpFieldErrorsAfterEdit(errors, fields, next));
                setFields(next);
                onDirtyChange(true);
              }}
            />
            {workspace ? (
              <p className="mcp-form-help">
                Every member's Threads can use this server. With OAuth, each
                member signs in with their own account.
              </p>
            ) : null}
            <footer className="mcp-dialog-actions">
              <Button size="xs" variant="ghost" type="button" onClick={onClose}>
                Cancel
              </Button>
              <Button
                size="xs"
                type="submit"
                disabled={
                  busy ||
                  !mcpFieldsComplete(fields) ||
                  mcpFieldErrorsShown(errors)
                }
              >
                {busy ? "Connecting…" : "Connect"}
              </Button>
            </footer>
          </form>
        </DialogContent>
      ) : null}
    </DialogRoot>
  );
}

function PolicyCard({
  allowed,
  disabled,
  run,
}: {
  readonly allowed: boolean;
  readonly disabled: boolean;
  readonly run: McpRun;
}) {
  return (
    <IntegrationCard
      label="Personal MCP servers"
      icon={<McpLogo />}
      title="Personal MCP Servers"
      action={
        <MemberPolicyToggle
          checked={allowed}
          disabled={disabled}
          label="Allow personal MCP servers"
          subject="personal MCP servers"
          description="Members' next calls follow the new policy."
          onConfirm={(value) =>
            run(
              { type: "updatePolicy", allowPersonalServers: value },
              "Workspace MCP policy updated.",
            )
          }
        />
      }
      description="Allow personal MCP servers: members' Threads also use the servers they add in personal settings."
    />
  );
}

/** Source control cards, always in the same order. */
function SourceControlSection({
  entries,
}: {
  readonly entries: ReadonlyArray<IntegrationEntry>;
}) {
  return (
    <section
      className="integrations-section"
      aria-labelledby="integrations-section-integrations"
    >
      <header className="integrations-section-header">
        <h2 id="integrations-section-integrations">Integrations</h2>
      </header>
      <div className="integration-grid">
        {entries.map((entry) => entry.node)}
      </div>
    </section>
  );
}

/**
 * A card per channel plugin's setup: one column, since a card may hold a
 * table (Slack's Channels).
 */
function ChannelsSection({
  entries,
}: {
  readonly entries: ReadonlyArray<IntegrationEntry>;
}) {
  return (
    <section
      className="integrations-section"
      aria-labelledby="integrations-section-channels"
    >
      <header className="integrations-section-header">
        <h2 id="integrations-section-channels">Channels</h2>
      </header>
      <div className="integration-channels">
        {entries.map((entry) => entry.node)}
      </div>
    </section>
  );
}

/** MCP servers by state, and templates to add, once the servers read answers. */
function McpServersSection({
  canAdd,
  runners,
  onRun,
  error,
  placed,
  pending,
  enabled,
  disabled,
  suggested,
  onAdd,
  onRetry,
}: {
  readonly canAdd: boolean;
  readonly runners: ReadonlyArray<McpServerRunnerData>;
  readonly onRun: (runner: McpServerRunnerData) => void;
  readonly error: unknown;
  readonly placed: boolean;
  readonly pending: boolean;
  readonly enabled: ReadonlyArray<IntegrationEntry>;
  readonly disabled: ReadonlyArray<IntegrationEntry>;
  readonly suggested: ReadonlyArray<IntegrationEntry>;
  readonly onAdd: () => void;
  readonly onRetry: () => void;
}) {
  const empty = enabled.length + disabled.length + suggested.length === 0;
  return (
    <section
      className="integrations-section"
      aria-labelledby="integrations-section-mcp"
    >
      <header className="integrations-section-header">
        <h2 id="integrations-section-mcp">MCP</h2>
        {canAdd ? (
          <AddServerButton runners={runners} onAdd={onAdd} onRun={onRun} />
        ) : null}
      </header>
      {error === null ? null : (
        <p className="integrations-status" role="alert">
          {errorMessage(error)}{" "}
          <Button size="xs" variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </p>
      )}
      {!placed ? (
        pending ? (
          <p className="integrations-empty">Loading MCP servers…</p>
        ) : null
      ) : empty ? (
        <p className="integrations-empty">No MCP servers match.</p>
      ) : (
        <>
          <IntegrationGroup title="Enabled">
            {enabled.map((entry) => entry.node)}
          </IntegrationGroup>
          <IntegrationGroup title="Disabled">
            {disabled.map((entry) => entry.node)}
          </IntegrationGroup>
          <IntegrationGroup title="Suggested">
            {suggested.map((entry) => entry.node)}
          </IntegrationGroup>
        </>
      )}
    </section>
  );
}

/** Each runner's presets not yet added, as Suggested cards. */
const mcpPluginPresetEntries = ({
  runners,
  servers,
  canMutate,
  onAdd,
}: {
  readonly runners: ReadonlyArray<McpServerRunnerData>;
  readonly servers: ReadonlyArray<McpServerData>;
  readonly canMutate: boolean;
  readonly onAdd: (adding: McpPluginAdding) => void;
}): ReadonlyArray<IntegrationEntry> =>
  runners.flatMap((runner) =>
    unusedMcpPresets(runner, servers).map((preset) => ({
      key: `preset-${runner.pluginId}-${preset.id}`,
      search: `${preset.name} ${preset.description ?? ""} ${runner.name}`,
      node: (
        <IntegrationCard
          key={`preset-${runner.pluginId}-${preset.id}`}
          label={`${preset.name} MCP server`}
          icon={<McpLogo />}
          title={preset.name}
          mcp
          action={
            canMutate && runner.enabled ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={`Add ${preset.name} on ${runner.name}`}
                onClick={() =>
                  onAdd({
                    runner,
                    key: preset.id,
                    fields: mcpPluginRunFieldsForPreset(preset),
                  })
                }
              >
                Add
              </Button>
            ) : undefined
          }
          description={`${preset.description ?? preset.command} · Runs on ${runner.name}`}
        />
      ),
    })),
  );

const serverEntry = (
  server: McpServerData,
  runners: ReadonlyArray<McpServerRunnerData>,
  onOpen: (id: McpServerData["id"]) => void,
): IntegrationEntry => {
  const { template, where } = mcpServerPlace(server, runners);
  return {
    key: server.id,
    search: `${server.name} ${where} ${server.run?.command ?? ""}`,
    node: (
      <IntegrationCard
        key={server.id}
        label={`${server.name} MCP server`}
        icon={<McpLogo template={template} />}
        title={server.name}
        mcp
        action={
          <Button
            size="xs"
            variant="ghost"
            aria-label={`Configure ${server.name}`}
            onClick={() => onOpen(server.id)}
          >
            Configure
          </Button>
        }
        description={where}
        status={mcpServerStatus(server)}
      />
    ),
  };
};

const templateEntry = (
  template: McpTemplate,
  canMutate: boolean,
  workspace: boolean,
  onConnect: (template: McpTemplate) => void,
): IntegrationEntry => ({
  key: `template-${template.id}`,
  search: `${template.name} ${template.description}`,
  node: (
    <IntegrationCard
      key={`template-${template.id}`}
      label={`${template.name} MCP server`}
      icon={<McpLogo template={template} />}
      title={template.name}
      mcp
      action={
        canMutate ? (
          <Button
            size="xs"
            variant="ghost"
            aria-label={`${workspace ? "Enable" : "Connect"} ${template.name} MCP server`}
            onClick={() => onConnect(template)}
          >
            {workspace ? "Enable" : "Connect"}
          </Button>
        ) : undefined
      }
      description={template.description}
    />
  ),
});

/**
 * The Integrations & MCP page body: heading, search, then two sections.
 * Integrations holds the page's source control cards in a fixed order; each
 * shows its own status, so no card waits for or moves with another read. MCP
 * groups servers into Enabled and Disabled and suggests templates, placed once
 * the MCP servers read answers.
 */
/**
 * dx's own text for each `mcpError` code Core's OAuth callback sends. The
 * page never shows text from its address, so a crafted link cannot pose
 * as dx.
 */
const MCP_OAUTH_FAILURES: Record<McpOAuthErrorCode, string> = {
  invalid: "The sign-in link is invalid. Try again.",
  expired: "The sign-in expired. Try again.",
  declined: "The server declined the sign-in.",
  no_code: "The server returned no authorization code.",
  changed: "The server changed during sign-in. Try again.",
  failed: "The sign-in failed. Try again.",
};
const mcpOAuthFailure = (code: string | undefined) =>
  code !== undefined && Object.hasOwn(MCP_OAUTH_FAILURES, code)
    ? MCP_OAUTH_FAILURES[code as McpOAuthErrorCode]
    : MCP_OAUTH_FAILURES.failed;

export function McpIntegrations({
  target,
  description,
  scopeLink,
  integrations,
  channels = [],
  onDirtyChange,
}: {
  readonly target: McpServersTarget;
  readonly description: string;
  /** The link to the other settings scope, at the top right. */
  readonly scopeLink?: React.ReactNode;
  /** Source control cards, in the order they always show. */
  readonly integrations: ReadonlyArray<IntegrationEntry>;
  /** A setup card per channel plugin, after source control. */
  readonly channels?: ReadonlyArray<IntegrationEntry>;
  readonly onDirtyChange: (dirty: boolean) => void;
}) {
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const resource = useQuery(mcpServersQueryOptions(identity.id, target));
  const mutation = useMutation(
    mcpServersMutationOptions(queryClient, identity.id, target),
  );
  // Core's OAuth callback reported this; the route took it from the URL.
  const [returned] = React.useState(mcpOAuthReturn);
  const [status, setStatus] = React.useState<string | undefined>(() =>
    returned === undefined
      ? undefined
      : returned.connected
        ? "Signed in."
        : mcpOAuthFailure(returned.error),
  );
  const [busy, setBusy] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [connecting, setConnecting] = React.useState<{
    readonly template?: McpTemplate;
  }>();
  const [openServerId, setOpenServerId] = React.useState(returned?.serverId);
  const [adding, setAdding] = React.useState<McpPluginAdding>();
  const run: McpRun = async (
    action,
    message,
    onFieldErrors,
    fieldErrorsOf = mcpFieldErrors as never,
  ) => {
    setBusy(true);
    setStatus(undefined);
    const outcome = await settle(async () => {
      await mutation.mutateAsync(action);
      setStatus(message);
    });
    if (!outcome.ok) {
      const fieldErrors =
        onFieldErrors === undefined ? undefined : fieldErrorsOf(outcome.error);
      if (fieldErrors === undefined) setStatus(errorMessage(outcome.error));
      else onFieldErrors?.(fieldErrors);
    }
    setBusy(false);
    return outcome.ok;
  };
  const signIn = async (server: McpServerData) => {
    setBusy(true);
    setStatus(undefined);
    const outcome = await settle(() => beginMcpServerSignIn(target, server.id));
    if (outcome.ok) {
      onDirtyChange(false);
      window.location.assign(outcome.value);
      return;
    }
    setStatus(errorMessage(outcome.error));
    setBusy(false);
  };
  const connect = async (
    fields: McpServerFields,
    onFieldErrors: (errors: McpFieldErrors) => void,
  ) => {
    setBusy(true);
    setStatus(undefined);
    const outcome = await settle(() =>
      mutation.mutateAsync({ type: "create", input: mcpCreateInput(fields) }),
    );
    if (!outcome.ok) {
      const fieldErrors = mcpFieldErrors(outcome.error);
      if (fieldErrors === undefined) setStatus(errorMessage(outcome.error));
      else onFieldErrors(fieldErrors);
      setBusy(false);
      return;
    }
    const created = outcome.value as McpServerData;
    setConnecting(undefined);
    onDirtyChange(false);
    setBusy(false);
    if (created.authType === "oauth") {
      await signIn(created);
      return;
    }
    setStatus(
      created.healthStatus === "unhealthy"
        ? `${created.name} was added, but dx could not connect to it.`
        : `${created.name} connected.`,
    );
    setOpenServerId(created.id);
  };
  /** Adds a server on a plugin; field errors go to the form, others here. */
  const addPluginServer: McpPluginServerSubmit = async (
    runner,
    fields,
    onErrors,
  ) => {
    setBusy(true);
    setStatus(undefined);
    const outcome = await settle(() =>
      mutation.mutateAsync({
        type: "create",
        input: mcpPluginServerInput(fields, runner),
      }),
    );
    setBusy(false);
    if (!outcome.ok) {
      const errors = mcpPluginRunErrors(outcome.error);
      if (errors !== undefined) onErrors(errors);
      else
        setStatus(
          outcome.error instanceof Error
            ? outcome.error.message
            : "Request failed.",
        );
      return;
    }
    const created = outcome.value as McpServerData;
    setAdding(undefined);
    onDirtyChange(false);
    setOpenServerId(created.id);
    setStatus(
      created.healthStatus === "unhealthy"
        ? `${created.name} was added, but it did not answer yet. Open it to see why.`
        : `${created.name} runs on ${runner.name}.`,
    );
  };
  const canMutate = resource.data?.canMutate ?? false;
  const servers = resource.data?.items ?? [];
  const runners = resource.data?.runners ?? [];
  const workspace = target.scope === "workspace";
  const usedTemplates = new Set(
    servers.flatMap((server) => {
      const template = mcpTemplateForEndpoint(server.endpoint);
      return template === undefined ? [] : [template.id];
    }),
  );
  const policy =
    workspace && resource.data?.allowPersonalServers !== undefined
      ? {
          key: "policy",
          search: "personal mcp servers policy",
          node: (
            <PolicyCard
              key="policy"
              allowed={resource.data.allowPersonalServers}
              disabled={!canMutate || busy}
              run={run}
            />
          ),
        }
      : undefined;
  const visible = (entry: IntegrationEntry) => matches(entry, query);
  const sourceControl = integrations.filter(visible);
  const channelCards = channels.filter(visible);
  // MCP placement depends only on the MCP servers read.
  const mcpPlaced = resource.data !== undefined;
  const enabled = [
    ...(policy === undefined ? [] : [policy]),
    ...servers.flatMap((server) =>
      server.enabled ? [serverEntry(server, runners, setOpenServerId)] : [],
    ),
  ].filter(visible);
  const disabled = servers.flatMap((server) => {
    if (server.enabled) return [];
    const entry = serverEntry(server, runners, setOpenServerId);
    return visible(entry) ? [entry] : [];
  });
  const suggested = [
    ...mcpPluginPresetEntries({
      runners,
      servers,
      canMutate,
      onAdd: setAdding,
    }),
    ...MCP_TEMPLATES.flatMap((template) =>
      usedTemplates.has(template.id)
        ? []
        : [
            templateEntry(template, canMutate, workspace, (chosen) =>
              setConnecting({ template: chosen }),
            ),
          ],
    ),
  ].filter(visible);
  const openServer = servers.find(({ id }) => id === openServerId);
  return (
    <div className="integrations-settings">
      <SettingsHeading
        title="Integrations & MCP"
        description={description}
        actions={
          scopeLink === undefined ? undefined : (
            <div className="integrations-heading-actions">{scopeLink}</div>
          )
        }
      />
      <div className="integrations-search">
        <Search aria-hidden="true" />
        <Input
          type="search"
          aria-label="Search integrations"
          placeholder="Search integrations…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {status === undefined ? null : (
        <p className="integrations-status" role="status">
          {status}
        </p>
      )}
      {sourceControl.length === 0 ? null : (
        <SourceControlSection entries={sourceControl} />
      )}
      {channelCards.length === 0 ? null : (
        <ChannelsSection entries={channelCards} />
      )}
      <McpServersSection
        canAdd={canMutate}
        runners={runners}
        onRun={(runner) =>
          setAdding({ runner, key: "custom", fields: emptyMcpPluginRunFields })
        }
        error={resource.error}
        placed={mcpPlaced}
        pending={resource.isPending}
        enabled={enabled}
        disabled={disabled}
        suggested={suggested}
        onAdd={() => setConnecting({})}
        onRetry={() => void resource.refetch()}
      />
      <ConnectDialog
        key={connecting?.template?.id ?? (connecting ? "custom" : "idle")}
        template={connecting?.template}
        open={connecting !== undefined}
        busy={busy}
        workspace={workspace}
        onSubmit={connect}
        onDirtyChange={onDirtyChange}
        onClose={() => {
          setConnecting(undefined);
          onDirtyChange(false);
        }}
      />
      <McpPluginAddDialog
        adding={adding}
        busy={busy}
        onSubmit={addPluginServer}
        onDirtyChange={onDirtyChange}
        onClose={() => {
          setAdding(undefined);
          onDirtyChange(false);
        }}
      />
      <McpServerSheet
        key={openServer?.id ?? "closed"}
        server={openServer}
        runner={
          openServer === undefined
            ? undefined
            : mcpServerPlace(openServer, runners).runner
        }
        canMutate={canMutate}
        busy={busy}
        run={run}
        onSignIn={(server) => void signIn(server)}
        onDirtyChange={onDirtyChange}
        onClose={() => setOpenServerId(undefined)}
      />
    </div>
  );
}
