// The mocks plugin-durable-contract.test.ts and
// plugin-log-watch-example.test.ts install with vi.mock, and the state they
// record. This module imports nothing of Core at load, so a mock factory can
// import it before the module it replaces.

/** What the agent route received: dx's own Thread posts, without Flue. */
export const flue = {
  delivered: [] as Array<{ threadId: string; body: Record<string, unknown> }>,
  /** New Threads' first messages, as Flue's dispatch admitted them. */
  first: [] as Array<string>,
};

/** For vi.mock of @flue/runtime: Flue's dispatch admits a new Thread's first message. */
export const mockFlueRuntime = async (importOriginal: <T>() => Promise<T>) => {
  const actual = await importOriginal<typeof import("@flue/runtime")>();
  return {
    ...actual,
    dispatch: async (_agent: unknown, request: { id: string }) => {
      flue.first.push(request.id);
      const { initialSubmissionId } = await import(
        "../../src/threads/initial-dispatch.js"
      );
      return { submissionId: await initialSubmissionId(request.id as never) };
    },
  };
};

/** For vi.mock of the agent routes: they record dx's own Thread posts. */
export const mockAgentRoutes = async () => {
  const { Hono } = await import("hono");
  const { useAgentAdmission } = await import("../../src/agents/admission.js");
  // Flue: the agent routes serve it behind admission; Threads.post and
  // Threads.read reach it directly.
  const fake = new Hono();
  fake.get("/:threadId", () =>
    Response.json({ messages: [], settlements: [] }),
  );
  fake.post("/:threadId", async (context) => {
    flue.delivered.push({
      threadId: context.req.param("threadId"),
      body: await context.req.json(),
    });
    return Response.json(
      { submissionId: `sub-${flue.delivered.length}` },
      { status: 202 },
    );
  });
  const routes = useAgentAdmission(new Hono());
  routes.route("/", fake);
  return {
    dxAgentRoutes: routes,
    sendThreadAgent: (threadId: string, delivery: unknown, env: unknown) =>
      fake.request(
        `/${threadId}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(delivery),
        },
        env as never,
      ),
    readThreadAgent: (threadId: string, search: string, env: unknown) =>
      fake.request(`/${threadId}${search}`, {}, env as never),
  };
};
