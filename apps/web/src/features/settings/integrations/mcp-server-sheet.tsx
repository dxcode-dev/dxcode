import { buttonVariants } from "../../../shared/ui/button-variants.js";
import "./integrations.css";
import { ChevronDown, ChevronRight, RefreshCw, X } from "lucide-react";
import * as React from "react";
import { Button } from "../../../shared/ui/button.js";
import {
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import {
  MenuItemText,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
} from "../../../shared/ui/menu.js";
import {
  SheetClose,
  SheetContent,
  SheetRoot,
} from "../../../shared/ui/sheet.js";
import { SettingsToggle } from "../settings-primitives.js";
import { McpLogo } from "./integration-card.js";
import type { McpServersMutationAction } from "./mcp-mutations.js";
import {
  type McpPluginRunErrors,
  type McpPluginRunFields,
  mcpPluginRunErrors,
  mcpPluginRunErrorsAfterEdit,
  mcpPluginRunFieldsComplete,
  mcpPluginRunFieldsFor,
  mcpPluginServerUpdate,
} from "./mcp-plugin-run-fields.js";
import { McpPluginRunForm } from "./mcp-plugin-run-form.js";
import type {
  McpServerData,
  McpServerRunnerData,
  McpToolData,
} from "./mcp-queries.js";
import {
  type McpFieldErrors,
  type McpServerFields,
  mcpAuthLabel,
  mcpFieldErrorsAfterEdit,
  mcpFieldErrorsShown,
  mcpFieldsComplete,
  mcpFieldsFor,
  mcpServerStatus,
  mcpTemplateForEndpoint,
  mcpUpdateInput,
} from "./mcp-server-fields.js";
import { McpServerForm } from "./mcp-server-form.js";
import { McpServerProjects } from "./mcp-server-projects.js";

export type McpRun = <Errors = McpFieldErrors>(
  action: McpServersMutationAction,
  message: string,
  /** Receives server field errors instead of the page status. */
  onFieldErrors?: (errors: Errors) => void,
  /** Reads field errors from a failure; the URL server form's by default. */
  fieldErrorsOf?: (error: unknown) => Errors | undefined,
) => Promise<boolean>;

/** A panel that slides in from the right, or up from the bottom on a phone. */
function Sheet({
  open,
  label,
  onClose,
  children,
}: {
  readonly open: boolean;
  readonly label: string;
  readonly onClose: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <SheetRoot
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent className="mcp-sheet" aria-label={label}>
        {children}
        <SheetClose
          className={buttonVariants({
            variant: "subtle",
            size: "icon-xs",
            className: "mcp-sheet-close",
          })}
          aria-label="Close"
        >
          <X />
        </SheetClose>
      </SheetContent>
    </SheetRoot>
  );
}

const POLICY_COPY = {
  allow: {
    label: "Allow",
    detail: "Agents can call this tool.",
  },
  disabled: {
    label: "Disabled",
    detail: "Agents cannot call this tool.",
  },
  review: {
    label: "Review",
    detail: "New or changed. Agents cannot call it until you allow it.",
  },
} as const;

function ToolPolicyMenu({
  tool,
  disabled,
  onChoose,
}: {
  readonly tool: McpToolData;
  readonly disabled: boolean;
  readonly onChoose: (policy: "allow" | "disabled") => void;
}) {
  return (
    <MenuRoot>
      <MenuTrigger
        disabled={disabled}
        render={
          <Button
            size="xs"
            variant="ghost"
            type="button"
            className="mcp-tool-policy"
            data-policy={tool.policy}
            aria-label={`${tool.name}: ${POLICY_COPY[tool.policy].label}`}
          />
        }
      >
        {POLICY_COPY[tool.policy].label}
        <ChevronDown />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup
          value={tool.policy}
          onValueChange={(value) => onChoose(value as "allow" | "disabled")}
        >
          {(["allow", "disabled"] as const).map((policy) => (
            <MenuRadioItem key={policy} value={policy}>
              <MenuItemText
                title={POLICY_COPY[policy].label}
                description={POLICY_COPY[policy].detail}
              />
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </MenuRoot>
  );
}

/** Allowing a new or changed tool shows exactly what is being allowed. */
function ReviewToolDialog({
  server,
  tool,
  busy,
  run,
  onClose,
}: {
  readonly server: McpServerData;
  readonly tool?: McpToolData;
  readonly busy: boolean;
  readonly run: McpRun;
  readonly onClose: () => void;
}) {
  return (
    <DialogRoot
      open={tool !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {tool ? (
        <DialogContent size="xl" className="mcp-review-dialog">
          <DialogTitle>Allow {tool.name}?</DialogTitle>
          <DialogDescription>
            Allowing covers this exact name, description, and input schema. If
            the server changes the tool, it needs review again.
          </DialogDescription>
          {tool.description === "" ? null : (
            <p className="mcp-review-description">{tool.description}</p>
          )}
          <dl className="mcp-review-contract">
            <div>
              <dt>Server</dt>
              <dd>{server.name}</dd>
            </div>
            <div>
              <dt>SHA-256 contract</dt>
              <dd>
                <code>{tool.schemaHash}</code>
              </dd>
            </div>
          </dl>
          <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
          <footer className="mcp-dialog-actions">
            <Button size="xs" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              size="xs"
              disabled={busy}
              onClick={async () => {
                const done = await run(
                  {
                    type: "reviewTool",
                    serverId: server.id,
                    toolName: tool.name,
                    schemaHash: tool.schemaHash,
                    approved: true,
                  },
                  `${tool.name} allowed.`,
                );
                if (done) onClose();
              }}
            >
              Allow tool
            </Button>
          </footer>
        </DialogContent>
      ) : null}
    </DialogRoot>
  );
}

function DeleteServerDialog({
  server,
  open,
  busy,
  run,
  onCancel,
  onDeleted,
}: {
  readonly server: McpServerData;
  readonly open: boolean;
  readonly busy: boolean;
  readonly run: McpRun;
  readonly onCancel: () => void;
  readonly onDeleted: () => void;
}) {
  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      {open ? (
        <DialogContent>
          <DialogTitle>Delete {server.name}?</DialogTitle>
          <DialogDescription>
            Saved sign-ins, tokens, and connections to this server will be
            removed. New calls are blocked immediately; Thread history is
            unchanged.
          </DialogDescription>
          <footer className="mcp-dialog-actions">
            <Button size="xs" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                const done = await run(
                  { type: "delete", serverId: server.id },
                  `${server.name} deleted.`,
                );
                if (done) onDeleted();
              }}
            >
              Delete
            </Button>
          </footer>
        </DialogContent>
      ) : null}
    </DialogRoot>
  );
}

function ToolsPanel({
  server,
  disabled,
  run,
  onReview,
}: {
  readonly server: McpServerData;
  readonly disabled: boolean;
  readonly run: McpRun;
  readonly onReview: (tool: McpToolData) => void;
}) {
  const [open, setOpen] = React.useState(() =>
    server.tools.some((tool) => tool.policy === "review"),
  );
  const count = `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"}`;
  const refresh = (
    <Button
      size="icon-xs"
      variant="ghost"
      type="button"
      aria-label="Refresh tools"
      disabled={disabled}
      onClick={() =>
        void run({ type: "discover", serverId: server.id }, "Tools refreshed.")
      }
    >
      <RefreshCw />
    </Button>
  );
  if (server.tools.length === 0)
    return (
      <div className="mcp-tools mcp-tools-empty">
        <span>No tools discovered yet.</span>
        {refresh}
      </div>
    );
  return (
    <div className="mcp-tools" data-open={open || undefined}>
      <div className="mcp-tools-header">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <strong>{count}</strong>
          {open ? null : (
            <span>{server.tools.map((tool) => tool.name).join(", ")}</span>
          )}
        </button>
        {open ? refresh : null}
        <Button
          size="icon-xs"
          variant="ghost"
          type="button"
          aria-label={open ? "Collapse tools" : "Expand tools"}
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
        </Button>
      </div>
      {open ? (
        <ul>
          {server.tools.map((tool) => (
            <li key={tool.name}>
              <code>{tool.name}</code>
              <span title={tool.description}>{tool.description}</span>
              <ToolPolicyMenu
                tool={tool}
                disabled={disabled}
                onChoose={(policy) => {
                  if (policy === "allow" && tool.policy === "review") {
                    onReview(tool);
                    return;
                  }
                  if (policy === tool.policy) return;
                  void run(
                    {
                      type: "reviewTool",
                      serverId: server.id,
                      toolName: tool.name,
                      schemaHash: tool.schemaHash,
                      approved: policy === "allow",
                    },
                    `${tool.name} ${policy === "allow" ? "allowed" : "disabled"}.`,
                  );
                }}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function EditServer({
  server,
  busy,
  run,
  onDirtyChange,
  onDone,
}: {
  readonly server: McpServerData;
  readonly busy: boolean;
  readonly run: McpRun;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onDone: () => void;
}) {
  const id = React.useId();
  const [fields, setFields] = React.useState<McpServerFields>(() =>
    mcpFieldsFor(server),
  );
  const [errors, setErrors] = React.useState<McpFieldErrors>({});
  return (
    <form
      className="mcp-sheet-body"
      onSubmit={async (event) => {
        event.preventDefault();
        const saved = await run(
          {
            type: "update",
            serverId: server.id,
            input: mcpUpdateInput(fields, server),
          },
          `${fields.name.trim()} saved.`,
          setErrors,
        );
        if (saved) onDone();
      }}
    >
      <McpServerForm
        id={id}
        fields={fields}
        errors={errors}
        disabled={busy}
        server={server}
        template={mcpTemplateForEndpoint(fields.endpoint)}
        onChange={(next) => {
          setErrors(mcpFieldErrorsAfterEdit(errors, fields, next));
          setFields(next);
          onDirtyChange(true);
        }}
      />
      <p className="mcp-form-help">
        Changing the URL or authentication clears discovered tools and sign-ins.
      </p>
      <footer className="mcp-dialog-actions">
        <Button size="xs" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button
          size="xs"
          type="submit"
          disabled={
            busy ||
            !mcpFieldsComplete(fields, server) ||
            mcpFieldErrorsShown(errors)
          }
        >
          Save
        </Button>
      </footer>
    </form>
  );
}

/** Edits how a plugin's program runs the server; saving restarts it. */
function EditPluginServer({
  server,
  runner,
  busy,
  run,
  onDirtyChange,
  onDone,
}: {
  readonly server: McpServerData;
  readonly runner: Pick<McpServerRunnerData, "name" | "secrets">;
  readonly busy: boolean;
  readonly run: McpRun;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onDone: () => void;
}) {
  const id = React.useId();
  const [fields, setFields] = React.useState<McpPluginRunFields>(() =>
    mcpPluginRunFieldsFor(server),
  );
  const [errors, setErrors] = React.useState<McpPluginRunErrors>({});
  const input = mcpPluginServerUpdate(fields, server);
  return (
    <form
      className="mcp-sheet-body"
      onSubmit={async (event) => {
        event.preventDefault();
        if (Object.keys(input).length === 0) {
          onDone();
          return;
        }
        const saved = await run(
          { type: "update", serverId: server.id, input },
          input.run === undefined
            ? `${fields.name.trim()} saved.`
            : `${fields.name.trim()} saved and restarted on ${runner.name}.`,
          setErrors,
          mcpPluginRunErrors,
        );
        if (saved) onDone();
      }}
    >
      <McpPluginRunForm
        id={id}
        runner={runner}
        fields={fields}
        errors={errors}
        disabled={busy}
        onChange={(next) => {
          setErrors(mcpPluginRunErrorsAfterEdit(errors, fields, next));
          setFields(next);
          onDirtyChange(true);
        }}
      />
      <footer className="mcp-dialog-actions">
        <Button size="xs" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
        <Button
          size="xs"
          type="submit"
          disabled={busy || !mcpPluginRunFieldsComplete(fields)}
        >
          Save
        </Button>
      </footer>
    </form>
  );
}

/**
 * One server's settings: status, its tools and their policy, sign-in, and
 * deletion. Edit swaps in the same form used to connect it; a server a
 * plugin runs edits its command, environment, and secrets instead.
 */
export function McpServerSheet({
  server,
  runner,
  canMutate,
  busy,
  run,
  onSignIn,
  onDirtyChange,
  onClose,
}: {
  readonly server?: McpServerData;
  /** The plugin that runs `server`, when one does. */
  readonly runner?: McpServerRunnerData;
  readonly canMutate: boolean;
  readonly busy: boolean;
  readonly run: McpRun;
  readonly onSignIn: (server: McpServerData) => void;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onClose: () => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const [reviewing, setReviewing] = React.useState<McpToolData>();
  const [deleting, setDeleting] = React.useState(false);
  const close = () => {
    setEditing(false);
    onDirtyChange(false);
    onClose();
  };
  if (server === undefined) return null;
  const pluginRun = server.run !== undefined;
  const template = pluginRun
    ? undefined
    : mcpTemplateForEndpoint(server.endpoint);
  const status = mcpServerStatus(server);
  const disabled = !canMutate || busy;
  return (
    <Sheet open label={`${server.name} settings`} onClose={close}>
      <header className="mcp-sheet-header">
        <span className="integration-tile-icon" aria-hidden="true">
          <McpLogo template={template} />
        </span>
        <div>
          <h2>{server.name}</h2>
          <p className="mcp-sheet-meta">
            <span>
              {pluginRun
                ? `Runs on ${runner?.name ?? "a plugin"}`
                : server.endpoint}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              ID: <code>{server.moduleId}</code>
            </span>
            {pluginRun ? null : (
              <>
                <span aria-hidden="true">·</span>
                <span>{mcpAuthLabel(server)}</span>
              </>
            )}
          </p>
          <p className="integration-tile-status" data-tone={status.tone}>
            <span aria-hidden="true" />
            {server.authType === "oauth" && server.signedIn
              ? `Signed in · ${status.text}`
              : status.text}
          </p>
        </div>
        <div className="mcp-sheet-actions">
          {editing || !canMutate ? null : (
            <Button size="xs" variant="ghost" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
          {editing ? null : (
            <SettingsToggle
              checked={server.enabled}
              disabled={disabled}
              label={`${server.name} ${server.enabled ? "on" : "off"}`}
              onCheckedChange={(enabled) =>
                void run(
                  {
                    type: "update",
                    serverId: server.id,
                    input: { enabled },
                  },
                  `${server.name} turned ${enabled ? "on" : "off"}.`,
                )
              }
            />
          )}
        </div>
      </header>
      {editing && pluginRun ? (
        <EditPluginServer
          key={server.id}
          server={server}
          runner={runner ?? { name: "the plugin", secrets: [] }}
          busy={busy}
          run={run}
          onDirtyChange={onDirtyChange}
          onDone={() => {
            setEditing(false);
            onDirtyChange(false);
          }}
        />
      ) : editing ? (
        <EditServer
          key={server.id}
          server={server}
          busy={busy}
          run={run}
          onDirtyChange={onDirtyChange}
          onDone={() => {
            setEditing(false);
            onDirtyChange(false);
          }}
        />
      ) : (
        <div className="mcp-sheet-body">
          {server.authType === "oauth" ? (
            <section className="mcp-sheet-card" aria-label="Sign-in">
              <div>
                <strong>
                  {server.signedIn ? "Signed in" : "Sign in required"}
                </strong>
                <p>
                  {server.signedIn
                    ? "Your Threads call this server as you."
                    : server.scope === "workspace"
                      ? "Each member signs in with their own account. Threads use the sign-in of the person who started them."
                      : "Sign in on the provider's website so your Threads can call this server."}
                </p>
              </div>
              {server.signedIn ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      { type: "signOut", serverId: server.id },
                      `Signed out of ${server.name}.`,
                    )
                  }
                >
                  Sign out
                </Button>
              ) : (
                <Button
                  size="xs"
                  disabled={busy}
                  onClick={() => onSignIn(server)}
                >
                  Sign in
                </Button>
              )}
            </section>
          ) : null}
          <McpServerProjects
            server={server}
            canMutate={canMutate}
            busy={busy}
            run={run}
          />
          <ToolsPanel
            server={server}
            disabled={disabled}
            run={run}
            onReview={setReviewing}
          />
          {canMutate ? (
            <section className="mcp-sheet-card" aria-label="Delete MCP server">
              <div>
                <strong>Delete MCP Server</strong>
                <p>Removes this server and its saved sign-ins and tokens.</p>
              </div>
              <Button
                size="xs"
                variant="danger"
                disabled={busy}
                onClick={() => setDeleting(true)}
              >
                Delete
              </Button>
            </section>
          ) : null}
        </div>
      )}
      <ReviewToolDialog
        server={server}
        tool={reviewing}
        busy={busy}
        run={run}
        onClose={() => setReviewing(undefined)}
      />
      <DeleteServerDialog
        server={server}
        open={deleting}
        busy={busy}
        run={run}
        onCancel={() => setDeleting(false)}
        onDeleted={() => {
          setDeleting(false);
          close();
        }}
      />
    </Sheet>
  );
}
