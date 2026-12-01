import type { AskChoice, AskData } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useIdentity } from "../../shared/auth/auth-context.js";
import { Button } from "../../shared/ui/button.js";
import { Notice } from "../../shared/ui/notice.js";
import "./ask-notice.css";
import {
  answerAskMutationOptions,
  threadAsksQueryOptions,
} from "../notifications/asks-queries.js";

/** What the person's answer came to, once dx replied. */
export interface AskNoticeResult {
  /** True when theirs was the answer; false when the ask had ended. */
  readonly answered: boolean;
  /** Who answered first, when it was someone else. */
  readonly answeredBy?: string;
  /** The label of the choice that answered it: "Acknowledge". */
  readonly choiceLabel?: string;
}

const onlyAcknowledge = (choices: ReadonlyArray<AskChoice>) =>
  choices.length === 1 && choices[0]?.id === "acknowledge";

const doneTitle = (result: AskNoticeResult) =>
  result.answered
    ? result.choiceLabel === undefined || result.choiceLabel === "Acknowledge"
      ? "Acknowledged"
      : `Answered: ${result.choiceLabel}`
    : result.answeredBy === undefined
      ? "Already handled"
      : `Already handled by ${result.answeredBy}`;

/**
 * An open ask in this Thread, as one notice above the composer: who asks,
 * what about, and a button per choice, such as "Log Watch asks you to
 * acknowledge: Database timeouts jumped" with Acknowledge. Once answered it
 * says how it ended until dismissed. `waiting` counts the person's other
 * open asks here.
 */
export function AskNoticeView({
  from,
  subject,
  choices,
  waiting = 0,
  pendingChoice,
  error,
  result,
  onChoose,
  onDismiss,
}: {
  readonly from: string;
  readonly subject?: string;
  readonly choices: ReadonlyArray<AskChoice>;
  readonly waiting?: number;
  /** The choice being sent: every button waits. */
  readonly pendingChoice?: string;
  readonly error?: string;
  readonly result?: AskNoticeResult;
  readonly onChoose: (choice: string) => void;
  readonly onDismiss: () => void;
}) {
  if (result !== undefined)
    return (
      <Notice
        tone="info"
        title={doneTitle(result)}
        onDismiss={onDismiss}
        dismissLabel="Dismiss"
      />
    );
  const more =
    waiting > 0 ? `${waiting} more waiting in this Thread.` : undefined;
  const description = [subject, more, error].filter(
    (line): line is string => line !== undefined && line !== "",
  );
  return (
    <Notice
      tone="warning"
      title={
        onlyAcknowledge(choices)
          ? `${from} asks you to acknowledge`
          : `${from} is waiting for your answer`
      }
      {...(description.length === 0
        ? {}
        : { description: description.join(" ") })}
      actions={choices.map((choice, index) => (
        <Button
          key={choice.id}
          type="button"
          size="xs"
          variant={index === 0 ? "default" : "outline"}
          disabled={pendingChoice !== undefined}
          onClick={() => onChoose(choice.id)}
        >
          {pendingChoice === choice.id ? `${choice.label}…` : choice.label}
        </Button>
      ))}
    />
  );
}

function ThreadAskNotice({
  userId,
  threadId,
}: {
  readonly userId: UserId;
  readonly threadId: ThreadId;
}) {
  const client = useQueryClient();
  const asks = useQuery(threadAsksQueryOptions(userId, threadId)).data ?? [];
  const answer = useMutation(answerAskMutationOptions(client, userId));
  const answeredHere =
    answer.data !== undefined && answer.data.ask.threadId === threadId
      ? answer.data
      : undefined;
  if (answeredHere !== undefined) {
    const { ask } = answeredHere;
    const choice = ask.choices.find(({ id }) => id === ask.answer?.choice);
    return (
      <AskNoticeRow>
        <AskNoticeView
          from={ask.from}
          choices={ask.choices}
          result={{
            answered: answeredHere.answered,
            ...(answeredHere.answered || ask.answer === undefined
              ? {}
              : { answeredBy: ask.answer.name }),
            ...(choice === undefined ? {} : { choiceLabel: choice.label }),
          }}
          onChoose={() => undefined}
          onDismiss={() => answer.reset()}
        />
      </AskNoticeRow>
    );
  }
  const ask: AskData | undefined = asks[0];
  if (ask === undefined) return null;
  return (
    <AskNoticeRow>
      <AskNoticeView
        from={ask.from}
        {...(ask.subject === undefined ? {} : { subject: ask.subject })}
        choices={ask.choices}
        waiting={asks.length - 1}
        {...(answer.isPending && answer.variables !== undefined
          ? { pendingChoice: answer.variables.choice }
          : {})}
        {...(answer.isError
          ? { error: "Your answer didn't reach dx. Try again." }
          : {})}
        onChoose={(choice) => answer.mutate({ ask, choice })}
        onDismiss={() => answer.reset()}
      />
    </AskNoticeRow>
  );
}

/**
 * The signed-in person's open asks in this Thread. Anyone an ask names sees
 * it, whatever their access to the Thread, archived or not.
 */
export function AskNotices({ threadId }: { readonly threadId: ThreadId }) {
  const identity = useIdentity();
  if (identity === undefined) return null;
  return <ThreadAskNotice userId={identity.identity.id} threadId={threadId} />;
}

/**
 * The composer dock lets clicks through to the transcript behind it; a
 * notice in it takes them back, at the composer's width.
 */
function AskNoticeRow({ children }: { readonly children: React.ReactNode }) {
  return <div className="ask-notice-row">{children}</div>;
}
