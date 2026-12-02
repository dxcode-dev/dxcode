import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadComposer } from "./thread-composer.js";
// The composer's file previews and the image viewer load lazily. Loaded
// with the file, the tests wait for them to render, not for cold imports
// that outlasted vi.waitFor's second on a loaded release runner.
import "../../shared/ui/image-viewer.js";
import "./image-attachment-previews.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => document.body.replaceChildren());

const mountComposer = async (options?: {
  busy?: boolean;
  attachment?: boolean;
  dictationAvailable?: boolean;
}) => {
  const onAbort = vi.fn();
  const onRemoveAttachment = vi.fn();
  const onSubmit = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  function Harness() {
    const [draft, setDraft] = React.useState("");
    return (
      <ThreadComposer
        attachments={
          options?.attachment
            ? [{ id: "image-1", filename: "one.png", previewUrl: "one" }]
            : []
        }
        busy={options?.busy ?? false}
        dictationAvailable={options?.dictationAvailable}
        draft={draft}
        onAbort={onAbort}
        onAttachmentsSelected={vi.fn()}
        onDraftChange={setDraft}
        onRemoveAttachment={onRemoveAttachment}
        onSubmit={onSubmit}
      />
    );
  }

  const queryClient = new QueryClient();
  await React.act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    ),
  );
  // Attachment thumbnails load with the first file (image-attachment-previews.tsx).
  if (options?.attachment)
    await vi.waitUntil(
      () => container.querySelector(".composer-attachments") !== null,
    );
  return { container, onAbort, onRemoveAttachment, onSubmit, root };
};

const type = async (textarea: HTMLTextAreaElement, value: string) => {
  await React.act(() => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("ThreadComposer", () => {
  it("submits Enter, preserves Shift+Enter, and ignores composing Enter", async () => {
    const mounted = await mountComposer();
    const textarea = mounted.container.querySelector("textarea");
    if (textarea === null) throw new Error("Expected composer editor.");
    await type(textarea, "hello");

    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Enter",
        shiftKey: true,
      }),
    );
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        isComposing: true,
        key: "Enter",
      }),
    );
    expect(mounted.onSubmit).not.toHaveBeenCalled();

    await React.act(() =>
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
      ),
    );
    expect(mounted.onSubmit).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(textarea);
  });

  it("gates empty send, retains send and stop while busy, and supports attachment removal", async () => {
    const idle = await mountComposer({ attachment: true });
    expect(idle.container.querySelector("textarea")?.placeholder).toBe("");
    expect(
      idle.container.querySelector<HTMLButtonElement>(
        '[aria-label="Send message"]',
      )?.disabled,
    ).toBe(false);
    const remove = idle.container.querySelector<HTMLButtonElement>(
      '[aria-label="Remove one.png"]',
    );
    remove?.click();
    expect(idle.onRemoveAttachment).toHaveBeenCalledWith("image-1");
    expect(document.activeElement).toBe(
      idle.container.querySelector("textarea"),
    );

    // A pointer click focuses the trigger before it opens the preview.
    const preview = idle.container.querySelector<HTMLButtonElement>(
      '[aria-label="Preview one.png"]',
    );
    preview?.focus();
    await React.act(() => preview?.click());
    // The viewer loads on first open.
    await vi.waitFor(() =>
      expect(
        document.querySelector('[aria-label="Close image preview"]'),
      ).not.toBeNull(),
    );
    await React.act(() =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="Close image preview"]')
        ?.click(),
    );
    // The preview unmounts once its exit transition ends, then returns focus
    // to its trigger.
    await React.act(() =>
      vi.waitFor(() => {
        expect(
          document.querySelector('[aria-label="Close image preview"]'),
        ).toBeNull();
        expect(document.activeElement).toBe(preview);
      }),
    );

    const busy = await mountComposer({ busy: true });
    const busyTextarea = busy.container.querySelector("textarea");
    const busySend = busy.container.querySelector<HTMLButtonElement>(
      '[aria-label="Send message during active run"]',
    );
    expect(busySend?.disabled).toBe(true);
    if (busyTextarea === null)
      throw new Error("Expected busy composer editor.");
    await type(busyTextarea, "Additional direction");
    expect(busySend?.disabled).toBe(false);
    busySend?.click();
    expect(busy.onSubmit).toHaveBeenCalledOnce();
    busy.container
      .querySelector<HTMLButtonElement>('[aria-label="Stop agent"]')
      ?.click();
    expect(busy.onAbort).toHaveBeenCalledOnce();
  });
});
