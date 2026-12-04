import type { DxChangeItem, DxCredentials, PluginPrompt } from "@dx/api";
import { type CardLine, cardLineMarks, cardLines } from "@dx/client";
import type { ThreadId } from "@dx/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { KeyRound, SlidersHorizontal, TriangleAlert } from "lucide-react";
import { Fragment } from "react";
import { toast } from "sonner";
import { Button } from "../../../shared/ui/button.js";
import { Input } from "../../../shared/ui/input.js";
import { answerPluginPrompt } from "./plugin-ui-mutations.js";

type DxPrompt = Extract<PluginPrompt, { kind: "change" | "secret" }>;

/**
 * dx's own cards above the composer (`manage_dx`): a settings change the
 * agent asks the owner to apply, showing exactly what changes, or a secret
 * the owner types here and dx stores directly. Only the owner answers;
 * others see who must.
 */
export function DxPromptCard({
  threadId,
  prompt,
  queued,
  isOwner,
  onCredentials,
}: {
  readonly threadId: ThreadId;
  readonly prompt: DxPrompt;
  readonly queued: number;
  readonly isOwner: boolean;
  /**
   * What the applied change made that only this person sees, such as a
   * trigger's new URL. The card leaves once answered, so its parent shows
   * them.
   */
  readonly onCredentials: (shown: ShownCredentials) => void;
}) {
  const client = useQueryClient();
  const answer = useMutation({
    mutationFn: (value: null | boolean | string) =>
      answerPluginPrompt(client, threadId, prompt.id, value),
    onSuccess: (data, value) => {
      // Drop the typed secret from the mutation's state at once.
      answer.reset();
      if (data?.credentials !== undefined && prompt.kind === "change")
        onCredentials({
          ...data.credentials,
          title: prompt.title,
          scope: prompt.scope,
        });
      if (data?.applied === false && data.error !== undefined)
        toast.error("dx could not apply it", { description: data.error });
      else if (data?.applied === true)
        toast.success(
          prompt.kind === "secret" ? `Saved ${prompt.name}` : "Applied",
          {
            description: prompt.kind === "secret" ? prompt.scope : prompt.title,
          },
        );
      else if (value === null || value === false) toast("Cancelled");
    },
  });
  const send = (value: null | boolean | string) => {
    if (!answer.isPending) answer.mutate(value);
  };
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (prompt.kind === "change") send(true);
    else {
      const value = String(
        new FormData(event.currentTarget).get("value") ?? "",
      );
      if (value.trim() !== "") send(value);
    }
  };
  const Icon = prompt.kind === "secret" ? KeyRound : SlidersHorizontal;
  return (
    <div className="plugin-ui-row">
      <form
        className="plugin-prompt-card dx-prompt-card"
        aria-label={`dx asks: ${prompt.title}`}
        data-kind={prompt.kind}
        data-destructive={
          prompt.kind === "change" && prompt.destructive === true
            ? "true"
            : undefined
        }
        onSubmit={submit}
        autoComplete="off"
      >
        <Icon aria-hidden="true" />
        <div className="plugin-prompt-copy">
          <span className="plugin-prompt-source">
            dx · {prompt.scope}
            {queued > 0 ? ` · ${queued} more waiting` : ""}
          </span>
          <strong>{prompt.title}</strong>
          {prompt.askedIn === undefined ? null : (
            <p className="plugin-prompt-message dx-prompt-asked-in">
              <TriangleAlert aria-hidden="true" />
              {prompt.askedIn}
            </p>
          )}
          {prompt.message === undefined ? null : (
            <p className="plugin-prompt-message">
              {/* Beside dx's line, the agent's words read as its own. */}
              {prompt.askedIn === undefined ? null : (
                <span className="dx-prompt-reason-label">The agent says: </span>
              )}
              <CardText text={prompt.message} />
            </p>
          )}
          {prompt.kind === "change" ? (
            <ChangeItems items={prompt.items} />
          ) : isOwner ? (
            <div className="plugin-prompt-field">
              <label htmlFor={`${prompt.id}-value`}>
                <code>{prompt.name}</code>
              </label>
              <Input
                id={`${prompt.id}-value`}
                name="value"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={prompt.replaces === true ? "New value" : "Value"}
                disabled={answer.isPending}
                // The card exists to take this value; focus saves a click.
                autoFocus
              />
              <span className="dx-prompt-hint">
                {prompt.replaces === true ? "Replaces the stored value. " : ""}
                Stored encrypted in {prompt.scope}. The agent never sees it.
              </span>
            </div>
          ) : null}
          {isOwner ? null : (
            <p className="plugin-prompt-message">
              Only the Thread's owner can answer this.
            </p>
          )}
          {!(answer.error instanceof Error) ? null : (
            <p className="plugin-prompt-error" role="alert">
              {answer.error.message}
            </p>
          )}
          {isOwner ? (
            <div className="plugin-prompt-actions">
              <Button
                variant="ghost"
                size="sm"
                disabled={answer.isPending}
                onClick={() => send(prompt.kind === "change" ? false : null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                variant={
                  prompt.kind === "change" && prompt.destructive === true
                    ? "destructive"
                    : "default"
                }
                disabled={answer.isPending}
              >
                {answer.isPending
                  ? prompt.kind === "secret"
                    ? "Saving…"
                    : "Applying…"
                  : prompt.kind === "secret"
                    ? "Save secret"
                    : (prompt.confirmLabel ?? "Apply")}
              </Button>
            </div>
          ) : null}
        </div>
      </form>
    </div>
  );
}

export type ShownCredentials = DxCredentials & {
  readonly title: string;
  readonly scope: string;
};

/**
 * What a change does, item by item, every item open: nothing on a card is
 * folded away from the owner. Hidden characters show as marks and long runs
 * of blank lines as one line saying how many (`cardLines`), each with a note
 * under the item's label.
 */
function ChangeItems({
  items,
}: {
  readonly items: ReadonlyArray<DxChangeItem>;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="dx-change-items">
      {items.map((item) => (
        <ChangeItem key={item.label} item={item} />
      ))}
    </ul>
  );
}

function ChangeItem({ item }: { readonly item: DxChangeItem }) {
  const lines = cardLines(item.content, item.format);
  const marks = cardLineMarks(lines);
  const note =
    marks.hidden || marks.blankRuns ? (
      <span className="dx-change-note" role="note">
        <TriangleAlert aria-hidden="true" />
        {[
          marks.hidden ? "Has hidden characters, marked below." : "",
          marks.blankRuns ? "Has long runs of blank lines, counted below." : "",
        ]
          .filter((text) => text !== "")
          .join(" ")}
      </span>
    ) : null;
  if (item.format === "text")
    return (
      <li className="dx-change-text">
        <span className="dx-change-label">{item.label}</span>
        {note}
        <p>
          {lines.map((line, index) => (
            <Fragment key={line.at}>
              {index > 0 ? "\n" : null}
              <CardLineText line={line} />
            </Fragment>
          ))}
        </p>
      </li>
    );
  const raw = item.content.split("\n");
  const added =
    item.format === "diff"
      ? raw.filter((line) => line.startsWith("+")).length
      : raw.length;
  const removed =
    item.format === "diff"
      ? raw.filter((line) => line.startsWith("-")).length
      : 0;
  return (
    <li className="dx-change-file">
      <div className="dx-change-head">
        <span className="dx-change-label">{item.label}</span>
        <span className="dx-change-count">
          {item.format === "diff" ? (
            <>
              <span className="diff-added">+{added}</span>
              <span className="diff-removed">−{removed}</span>
            </>
          ) : (
            `${added} ${added === 1 ? "line" : "lines"}`
          )}
        </span>
      </div>
      {note}
      <pre className="dx-change-code" data-format={item.format}>
        {lines.map((line) => (
          <span
            key={line.at}
            data-line={
              item.format !== "diff"
                ? undefined
                : line.kind === "line" &&
                    line.prefix === "" &&
                    line.parts[0]?.kind === "text" &&
                    line.parts[0].text.startsWith("@@")
                  ? "hunk"
                  : line.prefix === "+"
                    ? "add"
                    : line.prefix === "-"
                      ? "remove"
                      : undefined
            }
          >
            {line.prefix}
            <CardLineText line={line} />
            {line.prefix === "" &&
            line.kind === "line" &&
            line.parts.length === 0
              ? " "
              : null}
          </span>
        ))}
      </pre>
    </li>
  );
}

/** Free text, such as the agent's reason, with the same marks as a value. */
function CardText({ text }: { readonly text: string }) {
  return cardLines(text, "text").map((line, index) => (
    <Fragment key={line.at}>
      {index > 0 ? "\n" : null}
      <CardLineText line={line} />
    </Fragment>
  ));
}

/** One shown line: its text, hidden characters as marks, or a blank run. */
function CardLineText({ line }: { readonly line: CardLine }) {
  if (line.kind === "blank-lines")
    return (
      <mark className="dx-change-mark" data-mark="blank-lines">
        {line.count} blank lines
      </mark>
    );
  return line.parts.map((part) =>
    part.kind === "text" ? (
      <Fragment key={part.at}>{part.text}</Fragment>
    ) : (
      <mark
        key={part.at}
        className="dx-change-mark"
        data-mark="hidden"
        title={`Hidden character ${part.codePoint}`}
      >
        {part.codePoint}
      </mark>
    ),
  );
}
