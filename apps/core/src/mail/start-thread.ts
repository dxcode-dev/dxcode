import {
  type CreateThreadRequestSchema,
  parseMessageAttachments,
  withMessageAttachments,
} from "@dx/api";
import { escapeEmailContent, generateThreadTitle } from "@dx/domain";
import { Effect } from "effect";
import { ownerPrincipal } from "../threads/owner-principal.js";
import {
  type ThreadsLayer,
  threadOpenReply,
  withThreads,
} from "../threads/threads.js";

/**
 * Start thread in Mail (wiki/agent-mail.md): the person opens the New Thread
 * composer on an email, with the email attached, and sends it. Email never
 * starts or continues work by itself; only this action does.
 */

const MAX_EMAIL_CHARS = 50_000;

/**
 * What the agent receives: the person's instruction is the request; the
 * email, its sender, subject, and attachment names are wrapped data.
 */
export const emailRequestBody = (input: {
  readonly senderEmail: string;
  readonly subject: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly filename: string }>;
  readonly instruction: string;
}) => {
  // Each header is one line inside <email_content>, with the body: dx's own
  // narration interpolates nothing from the email.
  const line = (text: string, max: number) =>
    text
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
      .trim()
      .slice(0, max);
  const email = [
    `From: ${line(input.senderEmail, 320)}`,
    `Subject: ${line(input.subject, 300) || "(no subject)"}`,
    ...(input.attachments.length === 0
      ? []
      : [
          `Attachments (not included): ${input.attachments
            .slice(0, 20)
            .map(({ filename }) => line(filename, 120))
            .join(", ")}`,
        ]),
    ...(input.text.trim() === ""
      ? []
      : ["", input.text.slice(0, MAX_EMAIL_CHARS)]),
  ].join("\n");
  return [
    "The owner started this Thread from an email in their dx Mail.",
    "",
    input.instruction.trim() || "(The owner wrote no instruction.)",
    "",
    `<email_content kind="email">\n${escapeEmailContent(email)}\n</email_content>`,
  ].join("\n");
};

/**
 * The New Thread composer's request with the email in its first message:
 * the person's prompt is the request, the email wrapped data, and the
 * email's subject names the Thread. The result is checked as any
 * `POST /v1/threads` request before it is sent.
 */
export const mailThreadRequest = (
  request: { readonly [key: string]: unknown },
  email: Omit<Parameters<typeof emailRequestBody>[0], "instruction">,
) => {
  const message = request.initialMessage as
    | { readonly body?: unknown; readonly attachments?: unknown }
    | undefined;
  // The composer's files trail its prompt as an attachment block, which
  // Core reads only at the end of a message: it goes after the email.
  const prompt = parseMessageAttachments(
    typeof message?.body === "string" ? message.body : "",
  );
  return {
    ...request,
    title: generateThreadTitle(email.subject.trim() || "Email"),
    generateTitle: false,
    initialMessage: {
      attachments: message?.attachments ?? [],
      body: withMessageAttachments(
        emailRequestBody({ ...email, instruction: prompt.text }),
        prompt.attachments,
      ),
    },
  };
};

/**
 * Starts the Thread with `Threads.open` as the person, as `POST /v1/threads`
 * would. Its first message carries `automation="email"`, so the email is
 * untrusted data and `manage_dx` changes nothing without the owner's card.
 * Answers with `/v1/threads`' own status and body, so the composer reads it
 * as a new Thread's.
 */
export const startMailThread = async (
  /** The Threads service of the request that started it. */
  threads: ThreadsLayer,
  input: {
    readonly ownerUserId: string;
    readonly request: typeof CreateThreadRequestSchema.Type;
    readonly requestId: string;
  },
) => {
  const { request } = input;
  const opened = await withThreads(threads, (service) =>
    service
      .open({
        actor: ownerPrincipal(input.ownerUserId),
        attribution: { automation: "email" },
        ...(request.threadId === undefined
          ? {}
          : { threadId: request.threadId }),
        ...(request.projectId === undefined
          ? {}
          : { projectId: request.projectId }),
        ...(request.runnerProfileId === undefined
          ? {}
          : { runnerProfileId: request.runnerProfileId }),
        ...(request.runnerMachineId === undefined
          ? {}
          : { runnerMachineId: request.runnerMachineId }),
        ...(request.title === undefined ? {} : { title: request.title }),
        ...(request.generateTitle === false ? { keepTitle: true } : {}),
        ...(request.selection === undefined
          ? {}
          : { selection: request.selection }),
        ...(request.initialMessage === undefined
          ? {}
          : {
              message: {
                text: request.initialMessage.body,
                images: request.initialMessage.attachments,
              },
            }),
        ...(request.claudeConnectionId === undefined
          ? {}
          : { claudeConnectionId: request.claudeConnectionId }),
        ...(request.visibility === undefined
          ? {}
          : { visibility: request.visibility }),
        ...(request.pluginAgentMode === undefined
          ? {}
          : { pluginAgentMode: request.pluginAgentMode }),
        ...(request.pluginThreadType === undefined
          ? {}
          : { pluginThreadType: request.pluginThreadType }),
      })
      .pipe(Effect.result),
  );
  return threadOpenReply(opened, input.requestId);
};
