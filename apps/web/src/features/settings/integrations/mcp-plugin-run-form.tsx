import * as React from "react";
import { Button } from "../../../shared/ui/button.js";
import {
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import { Input } from "../../../shared/ui/input.js";
import { Textarea } from "../../../shared/ui/textarea.js";
import {
  type McpPluginRunErrors,
  type McpPluginRunFields,
  mcpPluginRunErrorsAfterEdit,
  mcpPluginRunFieldsComplete,
} from "./mcp-plugin-run-fields.js";
import type { McpServerRunnerData } from "./mcp-queries.js";
import { Field } from "./mcp-server-form.js";

/**
 * How a plugin's program runs one MCP server: its name, the command and
 * its arguments, environment values, variables filled from the plugin's
 * secrets, and an optional install command.
 */
export function McpPluginRunForm({
  id,
  runner,
  fields,
  errors,
  disabled,
  onChange,
}: {
  readonly id: string;
  readonly runner: Pick<McpServerRunnerData, "name" | "secrets">;
  readonly fields: McpPluginRunFields;
  readonly errors: McpPluginRunErrors;
  readonly disabled: boolean;
  readonly onChange: (fields: McpPluginRunFields) => void;
}) {
  const edit =
    (key: keyof McpPluginRunFields) =>
    (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void =>
      onChange({ ...fields, [key]: event.target.value });
  return (
    <div className="mcp-server-form">
      <Field id={`${id}-name`} label="Name" error={errors.name}>
        <Input
          id={`${id}-name`}
          aria-invalid={errors.name !== undefined}
          value={fields.name}
          maxLength={80}
          required
          disabled={disabled}
          onChange={edit("name")}
        />
      </Field>
      <Field
        id={`${id}-command`}
        label="Command"
        error={errors.command}
        help={`${runner.name} starts it with bash on its Orb. A bare name runs from the PATH, such as npx or uvx.`}
      >
        <Input
          id={`${id}-command`}
          aria-invalid={errors.command !== undefined}
          value={fields.command}
          maxLength={1024}
          required
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          placeholder="npx"
          onChange={edit("command")}
        />
      </Field>
      <Field
        id={`${id}-args`}
        label="Arguments"
        error={errors.args}
        help="One per line."
      >
        <Textarea
          id={`${id}-args`}
          mono
          data-wrap
          rows={3}
          aria-invalid={errors.args !== undefined}
          value={fields.args}
          disabled={disabled}
          spellCheck={false}
          onChange={edit("args")}
        />
      </Field>
      <Field
        id={`${id}-env`}
        label="Environment"
        error={errors.env}
        help="One KEY=value per line. Values show here, so put tokens in Secrets."
      >
        <Textarea
          id={`${id}-env`}
          mono
          data-wrap
          rows={3}
          aria-invalid={errors.env !== undefined}
          value={fields.env}
          disabled={disabled}
          spellCheck={false}
          placeholder="LOG_LEVEL=info"
          onChange={edit("env")}
        />
      </Field>
      <Field
        id={`${id}-secrets`}
        label="Secrets"
        error={errors.secrets}
        help={
          runner.secrets.length === 0 ? (
            `${runner.name} may not read any secrets.`
          ) : (
            <>
              One VARIABLE=SECRET per line, from{" "}
              {runner.secrets.map((secret, index) => (
                <React.Fragment key={secret}>
                  {index === 0 ? null : ", "}
                  <code>{secret}</code>
                </React.Fragment>
              ))}
              . Set values in Secrets &amp; Env Vars.
            </>
          )
        }
      >
        <Textarea
          id={`${id}-secrets`}
          mono
          data-wrap
          rows={2}
          aria-invalid={errors.secrets !== undefined}
          value={fields.secrets}
          disabled={disabled || runner.secrets.length === 0}
          spellCheck={false}
          placeholder={
            runner.secrets[0] === undefined
              ? undefined
              : `API_TOKEN=${runner.secrets[0]}`
          }
          onChange={edit("secrets")}
        />
      </Field>
      <Field
        id={`${id}-install`}
        label="Install command"
        error={errors.install}
        help="Optional. Runs before the server starts, such as a download into $LOCAL_MCP_BIN."
      >
        <Textarea
          id={`${id}-install`}
          mono
          data-wrap
          rows={2}
          aria-invalid={errors.install !== undefined}
          value={fields.install}
          disabled={disabled}
          spellCheck={false}
          onChange={edit("install")}
        />
      </Field>
      {errors.form === undefined ? null : (
        <p className="mcp-field-error" role="alert">
          {errors.form}
        </p>
      )}
    </div>
  );
}

/** Adds a server a plugin runs, empty or from one of its presets. */
export function McpPluginServerDialog({
  runner,
  initial,
  open,
  busy,
  onSubmit,
  onDirtyChange,
  onClose,
}: {
  readonly runner?: McpServerRunnerData;
  readonly initial: McpPluginRunFields;
  readonly open: boolean;
  readonly busy: boolean;
  readonly onSubmit: (
    fields: McpPluginRunFields,
    onErrors: (errors: McpPluginRunErrors) => void,
  ) => Promise<void>;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onClose: () => void;
}) {
  const id = React.useId();
  const [fields, setFields] = React.useState(initial);
  const [errors, setErrors] = React.useState<McpPluginRunErrors>({});
  return (
    <DialogRoot
      open={open && runner !== undefined}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      {open && runner !== undefined ? (
        <DialogContent className="mcp-connect-dialog">
          <DialogTitle>Add MCP Server</DialogTitle>
          <DialogDescription>Runs on {runner.name}.</DialogDescription>
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              await onSubmit(fields, setErrors);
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
              <Button size="xs" variant="ghost" type="button" onClick={onClose}>
                Cancel
              </Button>
              <Button
                size="xs"
                type="submit"
                disabled={busy || !mcpPluginRunFieldsComplete(fields)}
              >
                {busy ? "Starting…" : "Add"}
              </Button>
            </footer>
          </form>
        </DialogContent>
      ) : null}
    </DialogRoot>
  );
}
