/**
 * The first messages `Threads.open` stored with new Threads, oldest first.
 * No Flue runtime admits them in workerd tests, so each one waits in
 * `thread_initial_dispatch` with the request Flue would receive.
 */
export const storedFirstMessages = async (db: D1Database) =>
  (
    await db
      .prepare(
        "SELECT thread_id, request_json FROM thread_initial_dispatch ORDER BY created_at, thread_id",
      )
      .all<{ thread_id: string; request_json: string }>()
  ).results.map(({ thread_id, request_json }) => ({
    id: thread_id,
    message: (JSON.parse(request_json) as { message: { body: string } })
      .message,
  }));
