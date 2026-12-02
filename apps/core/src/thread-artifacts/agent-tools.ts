import {
  ARTIFACT_COMMENT_MAX_LENGTH,
  ARTIFACT_COMMENT_QUOTE_MAX_LENGTH,
  ARTIFACT_FOLDER_MAX_LENGTH,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_TITLE_MAX_LENGTH,
  type ThreadArtifact,
  type ThreadArtifactAuthor,
  type ThreadArtifactComment,
} from "@dx/api";
import type { ThreadId } from "@dx/domain";
import { defineTool, type ToolDefinition } from "@flue/runtime";
import * as v from "valibot";
import {
  findLibraryItem,
  type LibraryReader,
  listLibrary,
} from "../artifact-library/library.js";
import { createStandaloneArtifact } from "../artifact-library/standalone.js";
import { pluginOffMessage } from "../plugins/bundled-access.js";
import {
  publishArtifactInvalidation,
  publishRealtimeInvalidation,
} from "../realtime/publication.js";
import { threadMembers } from "../thread-sharing/members.js";
import {
  type ThreadToolsContext,
  toolThreads,
} from "../threads/agent-tools.js";
import { readCallingThread } from "../threads/calling-thread.js";
import { storeBoardImages } from "./artifact-images.js";
import { artifactCommented, artifactSaved } from "./ask-effects.js";
import {
  addArtifactComment,
  listArtifactComments,
  resolveArtifactComment,
} from "./comments.js";
import { artifactKind } from "./kinds.js";
import { personMention } from "./owner-ask.js";
import { editedByPeopleSince } from "./people-edits.js";
import { UNTRUSTED_NOTE, wrapPeopleText } from "./people-text.js";
import {
  type ArtifactThreadId,
  type ArtifactWithMarkdown,
  type ArtifactWriter,
  createArtifact,
  listArtifacts,
  newArtifactId,
  readArtifact,
  saveArtifact,
} from "./store.js";

/**
 * `artifact`: the agent lists, reads, creates, updates, and asks to delete
 * its Thread's artifacts. It acts as the Thread, through the same store the
 * routes use, so the compare-and-swap, limits, and retention hold for it.
 * Text people wrote (their edits, comments, and names) reaches the model
 * wrapped as untrusted data, and bounded.
 */

/** Lines one `read` returns. */
export const ARTIFACT_READ_LINES = 500;
/** The most characters of people's diff, comments, or a conflict's Markdown in one result. */
const COMMENT_TEXT_CHARS = 2_000;
const COMMENTS_SHOWN = 100;
const OUTLINE_ENTRIES = 200;
const CONFLICT_MARKDOWN_CHARS = 60_000;
const NOTE_ARTIFACTS = 10;

const authorName = (author: ThreadArtifactAuthor) =>
  author.kind === "agent"
    ? "agent"
    : wrapPeopleText(author.name ?? "a former member", 200);

/**
 * Applies `edits` in order, each against the text the previous one left.
 * Every `old_str` must appear exactly once; otherwise nothing applies.
 */
export const applyArtifactEdits = (
  markdown: string,
  edits: ReadonlyArray<{ readonly old_str: string; readonly new_str: string }>,
):
  | { readonly ok: true; readonly markdown: string }
  | { readonly ok: false; readonly message: string } => {
  let text = markdown;
  for (const [index, edit] of edits.entries()) {
    if (edit.old_str.length === 0)
      return {
        ok: false,
        message: `edits[${index}].old_str is empty. Give text that appears exactly once in the artifact.`,
      };
    const first = text.indexOf(edit.old_str);
    if (first === -1)
      return {
        ok: false,
        message: `edits[${index}].old_str was not found in the artifact. Read the artifact again and copy the text exactly. Nothing was saved.`,
      };
    if (text.indexOf(edit.old_str, first + 1) !== -1)
      return {
        ok: false,
        message: `edits[${index}].old_str appears more than once in the artifact. Include more surrounding text so it matches exactly once. Nothing was saved.`,
      };
    text =
      text.slice(0, first) +
      edit.new_str +
      text.slice(first + edit.old_str.length);
  }
  return { ok: true, markdown: text };
};

/**
 * Edits to a board's lines. Models copying a line into JSON often escape a
 * label's `\n` twice, so an edit that matches nowhere is tried again with
 * each doubled backslash read as one. A line still not found names its
 * element by id: it stands for that element's current line, since an agent
 * often copies the line it wrote, not the one dx stored (which adds sizes
 * and an image's stored address); `base_revision` already refuses an edit
 * made from an older board. When an id names no line, the error shows the
 * board's current line for each id the edit names.
 */
const applyBoardEdits = (
  text: string,
  edits: ReadonlyArray<{ readonly old_str: string; readonly new_str: string }>,
  { byId }: { readonly byId: boolean },
): ReturnType<typeof applyArtifactEdits> => {
  const applied = applyArtifactEdits(text, edits);
  if (applied.ok) return applied;
  const single = (value: string) => value.replaceAll("\\\\", "\\");
  const retried = applyArtifactEdits(
    text,
    edits.map((edit) => ({
      old_str: single(edit.old_str),
      new_str: single(edit.new_str),
    })),
  );
  if (retried.ok) return retried;
  const lines = text.split("\n");
  const currentLine = (line: string) => {
    const [kind, id] = line.trim().split(/\s+/);
    const found = lines.filter(
      (candidate) =>
        candidate === `${kind} ${id}` || candidate.startsWith(`${kind} ${id} `),
    );
    return found.length === 1 ? found[0] : undefined;
  };
  const matched = applyArtifactEdits(
    text,
    edits.map((edit) => ({
      old_str: single(edit.old_str)
        .split("\n")
        .map((line) =>
          lines.includes(line) ? line : (currentLine(line) ?? line),
        )
        .join("\n"),
      new_str: single(edit.new_str),
    })),
  );
  if (byId && matched.ok) return matched;
  const current = [
    ...new Set(
      edits.flatMap(({ old_str }) =>
        single(old_str)
          .split("\n")
          .filter((line) => !text.includes(line))
          .flatMap((line) => {
            const [kind, id] = line.trim().split(/\s+/);
            const found = lines.find((candidate) =>
              candidate.startsWith(`${kind} ${id} `),
            );
            return found === undefined ? [] : [found];
          }),
      ),
    ),
  ];
  return current.length === 0
    ? applied
    : {
        ok: false,
        message: `${applied.message} The board's current line for each element the edit names:\n${current.join("\n")}`,
      };
};

/**
 * A title for an artifact created without one: a document's first heading,
 * or a board's first text, else its first line.
 */
const fallbackTitle = (text: string, kind: string) => {
  const lines = text.split("\n").map((line) => line.trim());
  const found =
    kind === "board"
      ? lines
          .map((line) => /^text\s+\S+\s+"((?:[^"\\]|\\.)*)"/.exec(line)?.[1])
          .find((words) => words !== undefined)
          ?.replaceAll("\\n", " ")
          .replace(/\\(.)/g, "$1")
      : (lines.find((line) => /^#{1,6}\s/.test(line)) ??
        lines.find((line) => line !== ""));
  const title = (found ?? "").replace(/^#{1,6}\s+/, "").trim();
  return title === "" ? "Untitled" : title.slice(0, ARTIFACT_TITLE_MAX_LENGTH);
};

const isHeading = (line: string) => /^#{1,6}\s/.test(line);

/**
 * Lines `start` to `end` (1-based, inclusive) of at most 500, and, when that
 * is not the whole artifact, an outline of its headings with line numbers.
 */
export const pageArtifact = (
  markdown: string,
  startLine?: number,
  endLine?: number,
) => {
  const lines = markdown.split("\n");
  const total = lines.length;
  const start = Math.min(Math.max(startLine ?? 1, 1), total);
  const end = Math.min(
    Math.max(endLine ?? start + ARTIFACT_READ_LINES - 1, start),
    start + ARTIFACT_READ_LINES - 1,
    total,
  );
  const partial = start > 1 || end < total;
  let fenced = false;
  const outline: Array<{ line: number; heading: string }> = [];
  if (partial)
    for (const [index, line] of lines.entries()) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      else if (!fenced && isHeading(line) && outline.length < OUTLINE_ENTRIES)
        outline.push({ line: index + 1, heading: line });
    }
  return {
    markdown: lines.slice(start - 1, end).join("\n"),
    start_line: start,
    end_line: end,
    total_lines: total,
    ...(partial ? { outline } : {}),
  };
};

/** The link that opens an artifact, and embeds a board in a document. */
const artifactLink = (artifact: ThreadArtifact) => `/artifacts/${artifact.id}`;

const listing = (artifact: ThreadArtifact) => ({
  artifact_id: artifact.id,
  type: artifact.kind,
  folder: artifact.folder,
  title: artifact.title,
  revision: artifact.revision,
  last_saved_by: authorName(artifact.updatedBy),
  open_comments: artifact.openCommentCount,
  ...(artifact.audience === "agent" ? { audience: "agent" } : {}),
  updated_at: new Date(artifact.updatedAt).toISOString(),
});

/** Open comments as the model sees them: people's text wrapped, bounded. */
const commentView = (
  comments: ReadonlyArray<ThreadArtifactComment>,
  markdown: string,
) => {
  const open = comments.filter(
    (comment) => comment.parentId === null && comment.resolvedAt === null,
  );
  const lineOf = (offset: number) =>
    markdown.slice(0, offset).split("\n").length;
  const text = (comment: ThreadArtifactComment) =>
    comment.author.kind === "agent"
      ? comment.body
      : wrapPeopleText(comment.body, COMMENT_TEXT_CHARS);
  return {
    comments: open.slice(0, COMMENTS_SHOWN).map((comment) => ({
      comment_id: comment.id,
      quote: wrapPeopleText(comment.quote, ARTIFACT_COMMENT_QUOTE_MAX_LENGTH),
      ...(comment.target !== null
        ? { on: comment.target }
        : comment.anchor === null
          ? { detached: true }
          : { line: lineOf(comment.anchor.start) }),
      author: authorName(comment.author),
      text: text(comment),
      replies: comments
        .filter((reply) => reply.parentId === comment.id)
        .map((reply) => ({
          comment_id: reply.id,
          author: authorName(reply.author),
          text: text(reply),
        })),
    })),
    ...(open.length > COMMENTS_SHOWN
      ? { comments_not_shown: open.length - COMMENTS_SHOWN }
      : {}),
  };
};

/**
 * The note the agent sees when a turn starts: artifacts people saved after
 * the agent's newest revision, so it reads them before writing. Undefined
 * when there are none.
 */
export const artifactsEditedByPeopleNote = async (
  db: D1Database,
  threadId: string,
) => {
  // One round trip for both reads (#1793).
  const [edited, mentions] = await db.batch<{
    id: string;
    title: string;
    current_revision?: number;
  }>([
    db
      .prepare(
        `SELECT artifact.id, artifact.title, artifact.current_revision
         FROM thread_artifact AS artifact
        WHERE artifact.thread_id = ?1 AND artifact.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM thread_artifact_revision AS person
             WHERE person.artifact_id = artifact.id
               AND person.author_kind = 'user'
               AND person.revision > COALESCE((
                 SELECT MAX(agent.revision) FROM thread_artifact_revision AS agent
                  WHERE agent.artifact_id = artifact.id AND agent.author_kind = 'agent'
               ), 0)
          )
        ORDER BY artifact.updated_at DESC
        LIMIT ?2`,
      )
      .bind(threadId, NOTE_ARTIFACTS + 1),
    db
      .prepare(
        `SELECT DISTINCT artifact.id, artifact.title
         FROM thread_artifact_comment AS comment
         JOIN thread_artifact AS artifact ON artifact.id = comment.artifact_id
        WHERE artifact.thread_id = ?1 AND artifact.deleted_at IS NULL
          AND comment.author_kind = 'user'
          AND comment.body LIKE '%](agent)%'
          AND (SELECT resolved_at FROM thread_artifact_comment AS top
                WHERE top.id = COALESCE(comment.parent_id, comment.id)) IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM thread_artifact_comment AS reply
             WHERE reply.parent_id = COALESCE(comment.parent_id, comment.id)
               AND reply.author_kind = 'agent'
               AND reply.created_at > comment.created_at
          )
        LIMIT ?2`,
      )
      .bind(threadId, NOTE_ARTIFACTS),
  ]);
  const results = (edited?.results ?? []) as Array<{
    id: string;
    title: string;
    current_revision: number;
  }>;
  const mentioned = mentions?.results ?? [];
  if (results.length === 0 && mentioned.length === 0) return undefined;
  const commentLines =
    mentioned.length === 0
      ? []
      : [
          "Comments mention you and wait for your reply on these artifacts. Read each one's comments, make the change a comment asks for, and reply saying what you changed.",
          ...mentioned.map(
            (row) =>
              `- ${row.id}: ${wrapPeopleText(row.title, ARTIFACT_TITLE_MAX_LENGTH)}`,
          ),
        ];
  if (results.length === 0) return [...commentLines, UNTRUSTED_NOTE].join("\n");
  const lines = results
    .slice(0, NOTE_ARTIFACTS)
    .map(
      (row) =>
        `- ${row.id} (revision ${row.current_revision}): ${wrapPeopleText(row.title, ARTIFACT_TITLE_MAX_LENGTH)}`,
    );
  return [
    "People edited these artifacts since you last saved them. Read each one with the artifact tool before you update it, keep their wording unless asked otherwise, and work their changes in.",
    ...lines,
    ...(results.length > NOTE_ARTIFACTS
      ? ["More artifacts were edited; list them with the artifact tool."]
      : []),
    ...commentLines,
    UNTRUSTED_NOTE,
  ].join("\n");
};

export const ARTIFACTS_EDITED_SIGNAL = "artifacts_edited";

const commentOperation = v.object({
  add: v.optional(
    v.object({
      quote: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(ARTIFACT_COMMENT_QUOTE_MAX_LENGTH),
        v.description(
          "Text in the artifact the comment sits on, copied exactly; the first occurrence is used. On a board: the shape's id, or words of its label.",
        ),
      ),
      text: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(ARTIFACT_COMMENT_MAX_LENGTH),
      ),
    }),
  ),
  reply: v.optional(
    v.object({
      comment_id: v.pipe(v.string(), v.regex(/^cmt_[0-9a-f]{32}$/)),
      text: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(ARTIFACT_COMMENT_MAX_LENGTH),
      ),
    }),
  ),
  resolve: v.optional(
    v.object({
      comment_id: v.pipe(v.string(), v.regex(/^cmt_[0-9a-f]{32}$/)),
    }),
  ),
});

const DESCRIPTION = [
  'List, read, create, update, and delete artifacts: documents and drawing boards that belong to this Thread, which people open, edit, and comment on beside the conversation. Create one only when a person asks for a document or a board, or when a person will need to read or edit it after this turn: a spec or proposal to review, a report or runbook to share, a plan the team keeps updating, or a diagram. Everything else goes in your reply: small plans, questions, approvals, status updates, and one-off answers. "Approve merging PR #1931?" and "Plan: fix the button in three steps" are replies; "Write up the launch plan we will keep updating" and "Draw the sign-in flow" are artifacts. For your own notes on long-running work, create an artifact with audience "agent": it stays out of the artifact lists people see unless they choose to show agent notes, and it survives Orb resets. Keep scratch files, screenshots, and data exports under `~/.dx/work/<topic>/` in the workspace, outside the repository. For a diagram, flowchart, or sketch, create a drawing board (type "board"), described under Drawing boards below; load the drawing-boards skill before you draw or edit one. To change an artifact, update it by its artifact_id: create makes another artifact, so never create a copy to show a change.',
  "You read and write artifacts as Markdown: GitHub-flavored Markdown plus `- [ ]`/`- [x]` checklists; `@[Name](user:USER_ID)` mentions of people and `@[dx](agent)` of yourself; `{{date:YYYY-MM-DD}}` and `{{time:ISO_INSTANT}}` chips; `{{project:PROJECT_ID|Name}}` project chips; `{{dropdown:Todo|*Doing:blue|Done:green}}` chips, where `*` marks the selection and colors are gray, blue, green, yellow, red, and purple (inside a table cell, write each of a chip's `|` as `\\|`); and `{{toggle:key|Label}}`, a button each reader uses to show or hide the chips tagged with its key, as in `{{time#key:ISO_INSTANT}}`. A fenced `dx-view` block holding one self-contained HTML page renders as an interactive view; the creating-views skill explains how to write one. A fenced `mermaid` block renders as a diagram in the reader's theme colors; to color a node, add `style <id> fill:#hex` or a `classDef`. To show an image, store the file with `dxd files put <path>` in the workspace and write `![description](<printed url>)`; it stays with this Thread, so only people who can open it see it. People add images from the editor the same way. An artifact holds at most 2 MB of Markdown.",
  "Keep artifacts shallow, because people navigate them by hand. An artifact is one page: use headings for its sections, including parallel parts such as one per meeting or per option. Keep artifacts at the top level, and use a folder (one level, a single name) only to group several related artifacts. Before creating one, list the existing artifacts and extend a matching one instead of starting a parallel one.",
  "read returns at most 500 lines with the artifact's revision. When that is not the whole artifact, it adds an outline of the heading lines with their line numbers; start_line and end_line read other parts. It also returns the open comments and, when people saved changes after your last save, edited_by_people_since: a diff of what they changed.",
  "People edit artifacts while you work, so read an artifact before updating it. update names the revision you read in base_revision. When someone saved a newer revision, nothing is saved and the result returns the current Markdown: merge your change into it and update again with its revision. Keep people's wording unless they asked you to change it. Set force only when the user explicitly asks you to overwrite their newer changes. For small changes pass edits instead of the whole markdown: each old_str must appear exactly once in the whole artifact, and the edits apply together or not at all, so reading the part you change is enough.",
  "Comments sit on text and are never part of the Markdown; they stay on their text when you rewrite around it. Add, reply to, and resolve comments with comments on create or update. When a comment asks for a change, make it and reply saying what you changed. Resolving hides the comment and its replies, so resolve only when someone asks.",
  'Beyond this Thread: list with scope "all" lists every artifact this Thread\'s owner can open (their standalone artifacts from the Artifacts library, artifacts shared with them, and those of their other Threads and Spaces), with query to search titles. Each listed artifact shows where it lives and access: read works on any of them, update and comments need access owner or edit. create with standalone true makes a standalone artifact in the owner\'s Artifacts library instead of this Thread; it starts private to the owner, who shares it from the library. Every artifact opens at the link /artifacts/<artifact_id>; a line holding only that link in a document shows the linked artifact\'s preview. Never use artifacts from elsewhere to reach what the owner asked you not to touch. In a shared Thread, the tool reaches only artifacts of this Thread, its parent, and their child Threads: no scope "all" and no standalone.',
  "A new artifact is visible to everyone who can open this Thread. delete never deletes by itself: it shows the user a card to confirm. Delete only when the user asks.",
  "To ask someone in this Thread to act on an artifact, write a checklist item in it that mentions them, such as `- [ ] @[Name](user:USER_ID) Review the pricing table`; list returns `people`: who can open this Thread, each with the exact mention to copy. A mention notifies that person. When someone ticks an item or writes under it and sends it with Notify agent, or mentions you in a comment, this Thread wakes with a message saying so; read the artifact and carry on. Ask the owner for answers and approvals in your reply, not in an artifact.",
  UNTRUSTED_NOTE,
].join("\n\n");

const BOARD_DESCRIPTION = [
  'Drawing boards: a board is a canvas people draw on with you. You read and write it as text in the markdown field, one element per line: `<kind> <id> "label" key=value …`, such as `rect login "Log in" x=0 y=0 w=180 h=80 fill=blue`. The id comes right after the kind; the label and the keys are optional, and a key is always written key=value. Kinds: rect, ellipse, diamond, text (a free note; its words in quotes are required), arrow, line, frame (a labelled area), image (a picture: `image <id> src=<url> x=0 y=0 w=480`, where src is the URL `dxd files put` printed or a dx attachment URL from this Thread; dx copies it into the board storage, and with only w or h the other keeps its proportions), and freehand, which only people draw (its lines only move or resize it). Connect shapes with `arrow <id> <from_id> -> <to_id> "label"`, as in `arrow a1 cart -> pay "next"`; the id and the label may be left out, and dx draws the arrow between the shapes\' outlines. Write a line break in a label as \\n. A shape\'s label wraps to the shape\'s width, and the shape grows taller when the wrapped label needs it.',
  "Keys: x, y (the top-left corner, in pixels; y grows downward), w, h (shapes, frames, and images; text sizes to its words), fill and stroke (#rrggbb, or black, white, gray, red, pink, purple, blue, cyan, teal, green, yellow, orange; fill=none), width (stroke width), dash (solid, dashed, dotted), rough (0 clean, 1 hand-drawn, 2 sketchy), opacity, font (hand, normal, code), size (font size, 20 by default), align (text), head and tail (arrowheads: arrow, triangle, dot, bar, none), points (a line's or unconnected arrow's points relative to x,y, as 0,0;120,40), frame (the id of the frame it sits in; the frame hides what sticks out of it), link. Shapes written without x and y are laid out by dx below what is there, in rows following the arrows. An optional first line `board background=#rrggbb` sets the canvas color.",
  "Writing a board back: a line read and written back unchanged changes nothing; a changed attribute changes that element; a line left out deletes its element; a new id creates one. Ids are letters, digits, _ and -. Keep the ids people's shapes have. Use edits (old_str/new_str on whole lines) for small changes. When create or update returns layout_notes, the board was saved but reads badly once drawn, such as shapes on top of each other or an arrow through a shape: fix each note with update. Comments on a board sit on a shape: add one with quote set to the shape's id. To show a board inside a document, put the board's link (create and read return it) on a line of its own in the document, as a Markdown link such as `[Checkout flow](link)`: people see the board's preview there and open it to edit.",
].join("\n\n");

/**
 * Who can be mentioned in this Thread's artifacts: its owner first, then
 * its members while it is shared, each with the mention to copy. A name is
 * cut to what a mention can hold, so the mention always parses.
 */
const mentionablePeople = async (db: D1Database, threadId: string) => {
  const owner = await db
    .prepare(
      `SELECT "user".id, "user".name FROM threads
         JOIN "user" ON "user".id = threads.owner_user_id
        WHERE threads.id = ?`,
    )
    .bind(threadId)
    .first<{ id: string; name: string }>();
  const members = await threadMembers(db, threadId as ThreadId);
  const people = [
    ...(owner === null
      ? []
      : [{ id: owner.id, name: owner.name, owner: true }]),
    ...members
      .filter(({ userId }) => userId !== owner?.id)
      .map(({ userId, name }) => ({ id: userId, name, owner: false })),
  ].slice(0, 50);
  return people.map((person) => ({
    mention: personMention(person.id, person.name),
    ...(person.owner ? { owner: true } : {}),
  }));
};

/** The `artifact` tool for one Thread's agent. */
export const createArtifactTools = (
  threadId: string,
  getContext: () => ThreadToolsContext,
  submissionId?: string,
): ToolDefinition[] => [
  defineTool({
    name: "artifact",
    description: `${DESCRIPTION}\n\n${BOARD_DESCRIPTION}`,
    input: v.object({
      action: v.optional(
        v.pipe(
          v.picklist(["list", "read", "create", "update", "delete"]),
          v.description(
            "What to do. Left out: create for markdown without artifact_id, update for artifact_id with changes, read for artifact_id alone, else list.",
          ),
        ),
      ),
      scope: v.optional(
        v.pipe(
          v.picklist(["thread", "all"]),
          v.description(
            "list: thread (the default) for this Thread's artifacts, all for every artifact this Thread's owner can open.",
          ),
        ),
      ),
      query: v.optional(
        v.pipe(
          v.string(),
          v.maxLength(200),
          v.description("list with scope all: only titles containing this."),
        ),
      ),
      standalone: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "create: true for a standalone artifact in the owner's Artifacts library, not in this Thread.",
          ),
        ),
      ),
      type: v.optional(
        v.pipe(
          v.picklist(["document", "board"]),
          v.description(
            "create: document (Markdown, the default) or board (a drawing board, written as board text).",
          ),
        ),
      ),
      artifact_id: v.optional(
        v.pipe(
          v.string(),
          v.regex(/^art_[0-9a-f]{32}$/),
          v.description("The artifact, for read, update, and delete."),
        ),
      ),
      folder: v.optional(
        v.pipe(
          v.string(),
          v.maxLength(ARTIFACT_FOLDER_MAX_LENGTH),
          v.description(
            "list: only this folder ('' for the top level). create and update: the folder to put the artifact in, one name without '/'.",
          ),
        ),
      ),
      audience: v.optional(
        v.pipe(
          v.picklist(["people", "agent"]),
          v.description(
            "create and update: people (the default) for what people will read; agent for your own notes on long-running work, which people's artifact lists leave out unless they choose to show agent notes.",
          ),
        ),
      ),
      title: v.optional(
        v.pipe(
          v.string(),
          v.maxLength(ARTIFACT_TITLE_MAX_LENGTH),
          v.description(
            "create: the title; left out, the first heading, or a board's first text, names it. update: a new title.",
          ),
        ),
      ),
      markdown: v.optional(
        v.pipe(
          v.string(),
          v.description(
            "create: the whole artifact (for a board, its board text). update: the whole new artifact, instead of edits.",
          ),
        ),
      ),
      start_line: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description("read: the first line, from 1."),
        ),
      ),
      end_line: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description("read: the last line, at most 500 after start_line."),
        ),
      ),
      base_revision: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.description(
            "update: the revision you read. Required with markdown; with only edits, left out means the current revision.",
          ),
        ),
      ),
      edits: v.optional(
        v.pipe(
          v.array(
            v.object({
              old_str: v.pipe(
                v.string(),
                v.description(
                  "Text that appears exactly once in the artifact.",
                ),
              ),
              new_str: v.pipe(v.string(), v.description("Its replacement.")),
            }),
          ),
          v.minLength(1),
          v.maxLength(100),
          v.description(
            "update: replacements applied together, instead of markdown.",
          ),
        ),
      ),
      comments: v.optional(
        v.pipe(
          v.array(commentOperation),
          v.maxLength(50),
          v.description(
            "create and update: comment operations, each one of { add: { quote, text } }, { reply: { comment_id, text } }, or { resolve: { comment_id } }.",
          ),
        ),
      ),
      force: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "update: save over a newer revision. Only when the user explicitly asks to overwrite their changes.",
          ),
        ),
      ),
    }),
    run: async ({ data: given }) => {
      // A model sometimes leaves out action; the other fields say which.
      const data = {
        ...given,
        action:
          given.action ??
          (given.artifact_id === undefined
            ? given.markdown === undefined
              ? ("list" as const)
              : ("create" as const)
            : given.edits !== undefined ||
                given.markdown !== undefined ||
                given.comments !== undefined ||
                given.title !== undefined ||
                given.folder !== undefined ||
                given.audience !== undefined
              ? ("update" as const)
              : ("read" as const)),
      };
      const context = getContext();
      const writer: ArtifactWriter = {
        kind: "agent",
        ...(submissionId === undefined ? {} : { submissionId }),
      };
      const changed = (where: ArtifactThreadId, artifactId: string) =>
        where === null
          ? publishArtifactInvalidation(context.bindings, artifactId)
          : publishRealtimeInvalidation(
              context.bindings,
              where as ThreadId,
              "artifacts.invalidated",
            );
      const need = <T>(value: T | undefined, name: string): T => {
        if (value === undefined)
          throw new Error(`${data.action} needs ${name}.`);
        return value;
      };
      /**
       * New images the text names, copied into the artifact's own storage
       * before the text applies.
       */
      const imagesFor = async (
        handler: ReturnType<typeof artifactKind>,
        text: string,
        current: string,
        home: ArtifactThreadId,
        artifactId: string,
      ) => {
        const sources = handler.sources?.(text, current) ?? [];
        if (sources.length === 0) return undefined;
        return storeBoardImages(
          { ...context.bindings, DB: context.db },
          { threadId, home: { threadId: home, artifactId }, sources },
        );
      };
      /** The Thread's owner, whom it acts for, read once per call. */
      let calling: ReturnType<typeof readCallingThread> | undefined;
      const callingThread = () => {
        calling ??= readCallingThread(context.db, threadId);
        return calling;
      };
      /** The person this Thread acts for; artifacts elsewhere are theirs to open. */
      const ownerReader = async (): Promise<LibraryReader> => ({
        userId: (await callingThread()).ownerUserId,
        shared: true,
      });
      /**
       * While this Thread is shared, the root of its family: the tool then
       * reaches only that root's and its children's artifacts, never the
       * owner's library or their other Threads.
       */
      const sharedFamily = async () => (await callingThread()).sharedFamilyRoot;
      const SHARED_REACH =
        "it reaches only artifacts of its parent and child Threads";

      if (
        (data.action === "list" && data.scope === "all") ||
        (data.action === "create" && data.standalone === true)
      ) {
        if ((await sharedFamily()) !== undefined)
          throw new Error(
            `This Thread is shared, so ${SHARED_REACH}. ${data.action === "list" ? 'List without scope "all".' : "Create it without standalone."}`,
          );
      }

      if (data.action === "list" && data.scope === "all") {
        const items = await listLibrary(context.db, await ownerReader(), {
          filter: "everything",
          ...(data.query === undefined ? {} : { query: data.query }),
          limit: 200,
        });
        return {
          output: {
            artifacts: items.map((item) => ({
              artifact_id: item.id,
              type: item.kind,
              title: wrapPeopleText(item.title, ARTIFACT_TITLE_MAX_LENGTH),
              lives_in:
                item.threadId === threadId
                  ? "this Thread"
                  : item.source.kind === "standalone"
                    ? "Artifacts library"
                    : `${item.source.kind} ${item.threadId}: ${wrapPeopleText(item.source.title, 200)}`,
              owner: wrapPeopleText(item.owner.name ?? "a former member", 200),
              access: item.access,
              sharing: item.sharing,
              revision: item.revision,
              link: `/artifacts/${item.id}`,
              updated_at: new Date(item.updatedAt).toISOString(),
            })),
            note: items.length === 0 ? "No artifacts match." : UNTRUSTED_NOTE,
          },
        };
      }

      /**
       * Where `artifactId` lives: this Thread, another the owner may open,
       * or nowhere (`null`) for a standalone artifact the owner may open.
       * Writes need the owner's edit access there.
       */
      const locate = async (
        artifactId: string,
        write: boolean,
      ): Promise<ArtifactThreadId> => {
        if (
          (await readArtifact(context.bindings, threadId, artifactId)) !==
          undefined
        )
          return threadId;
        const item = await findLibraryItem(
          context.db,
          await ownerReader(),
          artifactId,
        );
        if (item === undefined)
          throw new Error(
            `Artifact ${artifactId} was not found, or this Thread's owner cannot open it.`,
          );
        const family = await sharedFamily();
        if (
          family !== undefined &&
          (item.threadId === null ||
            (await context.db
              .prepare(
                `SELECT 1 AS found FROM threads
                  WHERE id = ? AND owner_user_id = ? AND (id = ? OR parent_thread_id = ?)`,
              )
              .bind(
                item.threadId,
                (
                  await callingThread()
                ).ownerUserId,
                family,
                family,
              )
              .first("found")) === null)
        )
          throw new Error(
            `Artifact ${artifactId} is not reachable from this shared Thread: ${SHARED_REACH}.`,
          );
        if (write && item.access === "view")
          throw new Error(
            `This Thread's owner can only view artifact ${artifactId}; nothing was saved. Ask its owner for edit access.`,
          );
        return item.threadId;
      };

      if (data.action === "list") {
        const artifacts = await listArtifacts(
          context.bindings,
          threadId,
          data.folder === undefined ? {} : { folder: data.folder.trim() },
        );
        return {
          output: {
            artifacts: artifacts.map(listing),
            people: await mentionablePeople(context.db, threadId),
            ...(artifacts.length === 0
              ? { note: "This Thread has no artifacts yet." }
              : { note: UNTRUSTED_NOTE }),
          },
        };
      }

      const artifactId =
        data.action === "create"
          ? undefined
          : need(data.artifact_id, "artifact_id");
      // Delete stays in this Thread: its card is the owner's here.
      let target: ArtifactThreadId =
        artifactId === undefined || data.action === "delete"
          ? threadId
          : await locate(artifactId, data.action === "update");

      if (data.action === "read") {
        const current = await readArtifact(
          context.bindings,
          target,
          artifactId as string,
        );
        if (current === undefined)
          throw new Error(`Artifact ${artifactId} was not found.`);
        const comments =
          (await listArtifactComments(
            context.bindings,
            target,
            current.artifact.id,
          )) ?? [];
        const edited = await editedByPeopleSince(context, target, current);
        const text = artifactKind(current.artifact.kind).toText(
          current.markdown,
        );
        return {
          output: {
            artifact_id: current.artifact.id,
            type: current.artifact.kind,
            link: artifactLink(current.artifact),
            title: current.artifact.title,
            folder: current.artifact.folder,
            revision: current.artifact.revision,
            last_saved_by: authorName(current.artifact.updatedBy),
            ...pageArtifact(text, data.start_line, data.end_line),
            ...commentView(comments, text),
            ...(edited === undefined ? {} : { edited_by_people_since: edited }),
            note: UNTRUSTED_NOTE,
          },
        };
      }

      if (data.action === "delete") {
        const current = await readArtifact(
          context.bindings,
          target,
          artifactId as string,
        );
        if (current === undefined)
          throw new Error(`Artifact ${artifactId} was not found.`);
        return {
          output: {
            pending_confirmation: true,
            artifact_id: current.artifact.id,
            title: current.artifact.title,
            revision: current.artifact.revision,
            note: "Nothing is deleted yet. The user sees a card to confirm the delete. Tell them it is waiting for their confirmation, and do not ask again.",
          },
        };
      }

      if (data.edits !== undefined && data.markdown !== undefined)
        throw new Error("Pass edits or markdown, not both.");

      let saved: ArtifactWithMarkdown;
      /** The Markdown a save replaced; unset when nothing was saved. */
      let previous: string | undefined;
      if (data.action === "create") {
        const kind = data.type ?? "document";
        const handler = artifactKind(kind);
        const text = need(data.markdown, "markdown");
        // A standalone artifact keeps its images under its own id, so the
        // id comes first when the text adds images.
        const id = newArtifactId();
        const images = await imagesFor(
          handler,
          text,
          handler.emptyBody(),
          data.standalone === true ? null : target,
          id,
        );
        const body = handler.fromText(text, handler.emptyBody(), images);
        if (!body.ok) throw new Error(body.message);
        if (data.standalone === true) {
          if (data.audience === "agent")
            throw new Error(
              "Agent notes belong to this Thread; create them without standalone.",
            );
          const made = await createStandaloneArtifact(
            { ...context.bindings, DB: context.db },
            {
              ownerUserId: (await ownerReader()).userId,
              title: data.title ?? fallbackTitle(data.markdown ?? "", kind),
              kind,
              markdown: body.body,
              writer,
              id,
            },
          );
          if (made.kind === "invalid") throw new Error(made.message);
          if (made.kind === "off")
            throw new Error(pluginOffMessage("artifacts"));
          target = null;
          saved = made.value;
        } else
          saved = settle(
            await createArtifact(context.bindings, {
              threadId: target,
              title: data.title ?? fallbackTitle(data.markdown ?? "", kind),
              kind,
              markdown: body.body,
              ...(data.folder === undefined ? {} : { folder: data.folder }),
              ...(data.audience === undefined
                ? {}
                : { audience: data.audience }),
              writer,
            }),
          );
        previous = "";
      } else {
        const current = await readArtifact(
          context.bindings,
          target,
          artifactId as string,
        );
        if (current === undefined)
          throw new Error(`Artifact ${artifactId} was not found.`);
        // Edits alone may leave base_revision out: each old_str then has to
        // match the current text, so nothing newer from people is lost.
        const base =
          data.base_revision ??
          (data.edits !== undefined && data.markdown === undefined
            ? current.artifact.revision
            : need<number>(data.base_revision, "base_revision"));
        const rewrites =
          data.edits !== undefined ||
          data.markdown !== undefined ||
          data.title !== undefined ||
          data.folder !== undefined ||
          data.audience !== undefined;
        if (!rewrites && (data.comments ?? []).length === 0)
          throw new Error(
            "update needs edits, markdown, comments, title, folder, or audience.",
          );
        // Comments alone save no revision.
        saved = current;
        if (rewrites) {
          if (data.force !== true && current.artifact.revision !== base)
            return conflictOutput(current, base);
          // Edits apply to the text the agent read: a board's lines.
          const handler = artifactKind(current.artifact.kind);
          const currentText = handler.toText(current.markdown);
          let text = data.markdown ?? currentText;
          if (data.edits !== undefined) {
            const applied =
              current.artifact.kind === "board"
                ? applyBoardEdits(currentText, data.edits, {
                    // By id only when nothing newer from people can be lost:
                    // the agent read a revision, or saved this one itself.
                    byId:
                      data.base_revision !== undefined ||
                      current.artifact.updatedBy.kind === "agent",
                  })
                : applyArtifactEdits(currentText, data.edits);
            if (!applied.ok) throw new Error(applied.message);
            text = applied.markdown;
          }
          const body =
            text === currentText
              ? { ok: true as const, body: current.markdown }
              : handler.fromText(
                  text,
                  current.markdown,
                  await imagesFor(
                    handler,
                    text,
                    current.markdown,
                    target,
                    current.artifact.id,
                  ),
                );
          if (!body.ok) throw new Error(body.message);
          const markdown = body.body;
          // Written back as read, with nothing renamed or moved: no revision.
          const unchanged =
            markdown === current.markdown &&
            data.title === undefined &&
            data.folder === undefined &&
            (data.audience === undefined ||
              data.audience === (current.artifact.audience ?? "people"));
          if (!unchanged) {
            const result = await saveArtifact(context.bindings, {
              threadId: target,
              artifactId: current.artifact.id,
              baseRevision: current.artifact.revision,
              markdown,
              ...(data.title === undefined ? {} : { title: data.title }),
              ...(data.folder === undefined ? {} : { folder: data.folder }),
              ...(data.audience === undefined
                ? {}
                : { audience: data.audience }),
              ...(data.force === true ? { force: true } : {}),
              writer,
            });
            if (result.kind === "conflict")
              return conflictOutput(result.current, base);
            saved = settle(result);
            if (result.kind === "saved") previous = result.previous;
          }
        }
      }

      const commentResults = await applyCommentOperations(
        context,
        target,
        saved.artifact.id,
        data.comments ?? [],
        writer,
      );
      await changed(target, saved.artifact.id);
      if (previous !== undefined) {
        // Mentions the agent wrote notify their people; asks it wrote are
        // indexed. An agent's own save never wakes its Thread.
        const text = artifactKind(saved.artifact.kind).toText;
        const effects = artifactSaved(context.bindings, {
          threadId: target,
          artifactId: saved.artifact.id,
          title: saved.artifact.title,
          revision: saved.artifact.revision,
          before: text(previous),
          after: text(saved.markdown),
          writer,
        });
        if (context.waitUntil === undefined) await effects;
        else context.waitUntil(effects);
      }
      // A board the agent just wrote: what would read badly once drawn.
      const layoutNotes =
        previous === undefined
          ? []
          : (artifactKind(saved.artifact.kind).layoutNotes?.(saved.markdown) ??
            []);
      return {
        output: {
          saved: true,
          artifact_id: saved.artifact.id,
          ...(saved.artifact.kind === "document"
            ? {}
            : { type: saved.artifact.kind }),
          link: artifactLink(saved.artifact),
          ...(target === threadId ? {} : { lives_in: "elsewhere" }),
          title: saved.artifact.title,
          folder: saved.artifact.folder,
          ...(saved.artifact.audience === "agent" ? { audience: "agent" } : {}),
          revision: saved.artifact.revision,
          size_bytes: saved.artifact.sizeBytes,
          ...(commentResults.length === 0 ? {} : { comments: commentResults }),
          ...(layoutNotes.length === 0 ? {} : { layout_notes: layoutNotes }),
        },
      };
    },
  }),
];

const settle = (
  result: Awaited<ReturnType<typeof createArtifact>>,
): ArtifactWithMarkdown => {
  switch (result.kind) {
    case "saved":
      return result.value;
    case "not-found":
      throw new Error("That artifact is not in this Thread.");
    case "invalid":
      throw new Error(result.message);
    case "too-large":
      throw new Error(
        `The artifact would be ${result.sizeBytes} bytes; an artifact holds at most ${ARTIFACT_MAX_BYTES} bytes. Nothing was saved.`,
      );
    case "storage-full":
      throw new Error(
        "This Thread's artifacts are full. Ask the user to delete artifacts they no longer need. Nothing was saved.",
      );
    case "conflict":
      throw new Error("The artifact changed. Read it again and retry.");
  }
};

/** A refused update: the current text to merge into, bounded. */
const conflictOutput = (current: ArtifactWithMarkdown, base: number) => {
  const markdown = artifactKind(current.artifact.kind).toText(current.markdown);
  return conflictText(current, markdown, base);
};

const conflictText = (
  current: ArtifactWithMarkdown,
  markdown: string,
  base: number,
) => ({
  output: {
    saved: false,
    error: "ARTIFACT_CONFLICT",
    message: `Nothing was saved: the artifact is at revision ${current.artifact.revision}, newer than base_revision ${base}. Merge your change into the current Markdown below, keeping other people's changes, and update again with base_revision ${current.artifact.revision}.`,
    artifact_id: current.artifact.id,
    revision: current.artifact.revision,
    last_saved_by: authorName(current.artifact.updatedBy),
    ...(markdown.length <= CONFLICT_MARKDOWN_CHARS
      ? { markdown }
      : {
          ...pageArtifact(markdown),
          note_on_length:
            "The artifact is long: this is its start. Read other parts with start_line and end_line before merging.",
        }),
    note: UNTRUSTED_NOTE,
  },
});

const applyCommentOperations = async (
  context: ThreadToolsContext,
  threadId: ArtifactThreadId,
  artifactId: string,
  operations: ReadonlyArray<v.InferOutput<typeof commentOperation>>,
  writer: ArtifactWriter,
) => {
  const results: Array<Record<string, unknown>> = [];
  for (const [index, operation] of operations.entries()) {
    const kinds = [operation.add, operation.reply, operation.resolve].filter(
      (value) => value !== undefined,
    );
    if (kinds.length !== 1) {
      results.push({
        index,
        error:
          "Each comment operation is exactly one of add, reply, or resolve.",
      });
      continue;
    }
    const result =
      operation.add !== undefined
        ? await addArtifactComment(context.bindings, {
            threadId,
            artifactId,
            quote: operation.add.quote,
            body: operation.add.text,
            writer,
          })
        : operation.reply !== undefined
          ? await addArtifactComment(context.bindings, {
              threadId,
              artifactId,
              parentId: operation.reply.comment_id,
              body: operation.reply.text,
              writer,
            })
          : await resolveArtifactComment(context.bindings, {
              threadId,
              artifactId,
              commentId: operation.resolve?.comment_id ?? "",
            });
    if (result.kind === "saved" && operation.resolve === undefined) {
      // People the agent's comment mentions are notified.
      const effects = artifactCommented(
        context.bindings,
        {
          threadId,
          artifactId,
          commentId: result.comment.id,
          quote: result.comment.quote,
          body: result.comment.body,
          writer,
        },
        { threads: toolThreads(context) },
      );
      if (context.waitUntil === undefined) await effects;
      else context.waitUntil(effects);
    }
    results.push(
      result.kind === "saved"
        ? {
            index,
            comment_id: result.comment.id,
            ...(operation.resolve === undefined ? {} : { resolved: true }),
          }
        : {
            index,
            error:
              result.kind === "quote-not-found"
                ? "The quote is not in the artifact's current text."
                : result.kind === "comment-not-found"
                  ? "No such comment on this artifact."
                  : result.kind === "limit"
                    ? "This artifact holds as many comments as it can."
                    : result.kind === "invalid"
                      ? result.message
                      : "The artifact was not found.",
          },
    );
  }
  return results;
};
