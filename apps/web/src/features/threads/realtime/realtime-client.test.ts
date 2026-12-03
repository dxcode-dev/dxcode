// @vitest-environment happy-dom

import { ThreadId, UserId } from "@dx/domain";
import { QueryClient } from "@tanstack/react-query";
import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changesKeys } from "../changes/changes-queries.js";
import { threadFilesKeys } from "../files/files-queries.js";
import { threadKeys } from "../thread-queries.js";
import { THREAD_ROW_COALESCE_MS } from "../thread-row-queries.js";
import { RealtimeClient } from "./realtime-client.js";

class FakeSocket {
  readonly readyState = WebSocket.OPEN;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: string[] = [];
  readonly close = vi.fn(() => undefined);

  send(data: string) {
    this.sent.push(data);
  }

  receive(value: unknown) {
    this.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(value) }),
    );
  }
}

const userId = Schema.decodeUnknownSync(UserId)(
  "usr_00000000-0000-4000-8000-000000000001",
);
const threadId = Schema.decodeUnknownSync(ThreadId)(
  "thr_00000000-0000-4000-8000-000000000001",
);

afterEach(() => vi.useRealTimers());

describe("RealtimeClient", () => {
  it("uses one socket and invalidates existing Thread, readiness, and Changes queries", () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const sockets: FakeSocket[] = [];
    const client = new RealtimeClient(queryClient, userId, () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });

    client.start();
    client.start();
    expect(sockets).toHaveLength(1);
    sockets[0]?.receive({ type: "ready", revision: 0 });
    sockets[0]?.receive({
      type: "thread.invalidated",
      threadId,
      revision: 1,
    });
    sockets[0]?.receive({
      type: "readiness.invalidated",
      threadId,
      revision: 2,
    });
    sockets[0]?.receive({
      type: "changes.invalidated",
      threadId,
      revision: 3,
    });
    // Hints for one Thread coalesce; no list holds this one, so the lists
    // refetch.
    vi.advanceTimersByTime(THREAD_ROW_COALESCE_MS);

    expect(invalidate).toHaveBeenCalledWith(
      { queryKey: threadKeys.lists(userId) },
      { cancelRefetch: false },
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: threadKeys.detail(userId, threadId),
    });
    expect(invalidate).toHaveBeenCalledWith(
      { queryKey: changesKeys.ranges(threadId) },
      { cancelRefetch: false },
    );
    expect(invalidate).toHaveBeenCalledWith(
      { queryKey: [...threadFilesKeys.all(threadId), "tree"] },
      { cancelRefetch: false },
    );
    client.stop();
  });

  it("invalidates all realtime-backed queries and reconnects after a local gap", () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const sockets: FakeSocket[] = [];
    const client = new RealtimeClient(queryClient, userId, () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    client.start();
    sockets[0]?.receive({ type: "ready", revision: 4 });
    sockets[0]?.receive({
      type: "thread.invalidated",
      threadId,
      revision: 6,
    });

    expect(invalidate).toHaveBeenCalledWith({
      queryKey: threadKeys.all(userId),
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["thread-changes"] });
    expect(sockets[0]?.close).toHaveBeenCalledWith(4009, "revision-gap");
    sockets[0]?.onclose?.(new CloseEvent("close"));
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]).toBeDefined();
    client.stop();
  });

  it("ignores a socket that closes or speaks after the client restarted", () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const sockets: FakeSocket[] = [];
    const client = new RealtimeClient(queryClient, userId, () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });

    // A quick provider remount: the first socket's close lands after the
    // second socket is already live.
    client.start();
    client.stop();
    client.start();
    sockets[1]?.receive({ type: "ready", revision: 4 });
    sockets[1]?.receive({
      type: "workspace.status",
      threadId,
      status: "waking",
      revision: 5,
    });
    sockets[0]?.receive({ type: "notifications.invalidated", revision: 9 });
    sockets[0]?.onclose?.(new CloseEvent("close", { code: 1000 }));
    vi.advanceTimersByTime(60_000);

    expect(sockets).toHaveLength(2);
    expect(invalidate).not.toHaveBeenCalled();
    expect(client.workspaceStatus(threadId)).toBe("waking");
    sockets[1]?.receive({ type: "notifications.invalidated", revision: 6 });
    expect(invalidate).toHaveBeenCalledTimes(1);
    client.stop();
  });

  it("exposes cold workspace wake status until the workspace is ready", () => {
    const socket = new FakeSocket();
    const client = new RealtimeClient(new QueryClient(), userId, () => socket);
    const listener = vi.fn();
    const unsubscribe = client.observeWorkspaceStatus(threadId, listener);
    client.start();
    socket.receive({ type: "ready", revision: 0 });

    socket.receive({
      type: "workspace.status",
      threadId,
      status: "waking",
      revision: 1,
    });
    expect(client.workspaceStatus(threadId)).toBe("waking");

    socket.receive({
      type: "workspace.status",
      threadId,
      status: "ready",
      revision: 2,
    });
    expect(client.workspaceStatus(threadId)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    client.stop();
  });
});

describe("RealtimeClient presence", () => {
  it("stops joining a refused Thread until that Thread changes", () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const socket = new FakeSocket();
    const client = new RealtimeClient(queryClient, userId, () => socket);
    client.start();
    socket.receive({ type: "ready", revision: 0 });
    client.observeThread(threadId);
    const topic = `thread:${threadId}`;
    const joins = () =>
      socket.sent.filter(
        (message) => JSON.parse(message).type === "presence.join",
      ).length;
    expect(joins()).toBe(1);

    socket.receive({ type: "presence.denied", topic });
    vi.advanceTimersByTime(60_000);
    // No join retry and no heartbeat for a refused Thread.
    expect(joins()).toBe(1);
    expect(
      socket.sent.some(
        (message) => JSON.parse(message).type === "presence.heartbeat",
      ),
    ).toBe(false);

    // Sharing changed: one more try.
    socket.receive({ type: "thread.invalidated", threadId, revision: 1 });
    expect(joins()).toBe(2);
    client.stop();
  });

  it("reports who has a Thread open, once per user", () => {
    const socket = new FakeSocket();
    const client = new RealtimeClient(new QueryClient(), userId, () => socket);
    client.start();
    socket.receive({ type: "ready", revision: 0 });
    const other = Schema.decodeUnknownSync(UserId)(
      "usr_00000000-0000-4000-8000-000000000002",
    );
    socket.receive({
      type: "presence.snapshot",
      topic: `thread:${threadId}`,
      participants: [
        { userId, clientId: "00000000-0000-4000-8000-000000000001" },
        { userId: other, clientId: "00000000-0000-4000-8000-000000000002" },
        { userId: other, clientId: "00000000-0000-4000-8000-000000000003" },
      ],
    });
    expect(client.presentUsers(threadId)).toEqual([userId, other]);
    client.stop();
  });

  it("clears unread on the open thread or subthread when returning to a visible tab", async () => {
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      writes.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json({ status: "success", data: {} });
    });
    const parentId = threadId;
    const childId = Schema.decodeUnknownSync(ThreadId)(
      "thr_00000000-0000-4000-8000-000000000002",
    );
    const queryClient = new QueryClient();
    const listKey = [...threadKeys.lists(userId), "active", "roots"];
    queryClient.setQueryData(listKey, {
      pageParams: [undefined],
      pages: [
        {
          items: [
            {
              id: parentId,
              title: "Parent",
              unread: true,
              childCount: 1,
              childActivity: { working: 0, unread: 1, failed: 0 },
            },
          ],
          children: [
            {
              id: childId,
              title: "Child",
              parentThreadId: parentId,
              unread: true,
            },
          ],
        },
      ],
    });
    let visibility: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    const socket = new FakeSocket();
    const client = new RealtimeClient(queryClient, userId, () => socket);
    client.start();
    socket.receive({ type: "ready", revision: 0 });

    // User has the subthread open while the tab is hidden.
    const stopChild = client.observeThread(childId);
    expect(client.visibleThread()).toBeUndefined();

    // Returning to the tab marks the open subthread seen immediately and
    // decrements the parent's unread child count.
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(writes).toEqual([`POST /v1/threads/${childId}/seen`]);
    const afterChild = queryClient.getQueryData<{
      pages: Array<{
        items: Array<{
          id: string;
          unread?: true;
          childActivity?: { unread: number };
        }>;
        children: Array<{ id: string; unread?: true }>;
      }>;
    }>(listKey);
    expect(afterChild?.pages[0]?.children[0]?.unread).toBeUndefined();
    expect(afterChild?.pages[0]?.items[0]?.childActivity?.unread).toBe(0);
    // Parent itself was not open, so its own unread dot stays.
    expect(afterChild?.pages[0]?.items[0]?.unread).toBe(true);

    // Leaving the subthread and viewing the parent while hidden, then
    // returning to the tab, clears the parent's unread dot.
    stopChild();
    visibility = "hidden";
    const stopParent = client.observeThread(parentId);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(writes).toEqual([
      `POST /v1/threads/${childId}/seen`,
      `POST /v1/threads/${parentId}/seen`,
    ]);
    const afterParent = queryClient.getQueryData<{
      pages: Array<{ items: Array<{ id: string; unread?: true }> }>;
    }>(listKey);
    expect(afterParent?.pages[0]?.items[0]?.unread).toBeUndefined();

    stopParent();
    client.stop();
    vi.unstubAllGlobals();
  });

  it("strips unread and marks seen when a settled row arrives for the currently visible thread or subthread", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const projectId = "prj_00000000-0000-4000-8000-000000000001";
    const childId = Schema.decodeUnknownSync(ThreadId)(
      "thr_00000000-0000-4000-8000-000000000003",
    );
    const makeRow = (id: ThreadId, extra: Record<string, unknown> = {}) => ({
      id,
      title: id === childId ? "Child" : "Parent",
      projectId,
      visibility: "private",
      createdAt: "2026-12-03T07:00:00.000Z",
      updatedAt: "2026-12-03T07:00:00.000Z",
      lastActivityAt: "2026-12-03T07:00:00.000Z",
      activityStatus: "idle",
      lifecycleState: "active",
      agentUrl: `/v1/agents/dx/${id}`,
      mode: "medium",
      ...extra,
    });
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input);
      writes.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith(`/v1/threads/${childId}/list-item`)) {
        return Response.json({
          status: "success",
          data: makeRow(childId, {
            parentThreadId: threadId,
            activityStatus: "idle",
            lastActivityAt: "2026-12-03T07:05:00.000Z",
            updatedAt: "2026-12-03T07:05:00.000Z",
            unread: true,
          }),
        });
      }
      return Response.json({ status: "success", data: {} });
    });

    const queryClient = new QueryClient();
    const listKey = [...threadKeys.lists(userId), "active", "roots"];
    queryClient.setQueryData(listKey, {
      pageParams: [undefined],
      pages: [
        {
          items: [makeRow(threadId, { childCount: 1 })],
          children: [
            makeRow(childId, {
              parentThreadId: threadId,
              activityStatus: "working",
            }),
          ],
        },
      ],
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const socket = new FakeSocket();
    const client = new RealtimeClient(queryClient, userId, () => socket);
    client.start();
    socket.receive({ type: "ready", revision: 0 });
    const stopChild = client.observeThread(childId);

    // Server sends thread.invalidated and /list-item returns unread: true
    // (e.g. a brief presence gap raced with settlement).
    socket.receive({
      type: "thread.invalidated",
      threadId: childId,
      revision: 1,
    });
    await vi.advanceTimersByTimeAsync(THREAD_ROW_COALESCE_MS);

    const updated = queryClient.getQueryData<{
      pages: Array<{
        children: Array<{
          id: string;
          activityStatus: string;
          unread?: true;
        }>;
      }>;
    }>(listKey);
    expect(updated?.pages[0]?.children[0]?.activityStatus).toBe("idle");
    expect(updated?.pages[0]?.children[0]?.unread).toBeUndefined();
    expect(writes).toContain(`POST /v1/threads/${childId}/seen`);

    stopChild();
    client.stop();
    vi.unstubAllGlobals();
  });
});
