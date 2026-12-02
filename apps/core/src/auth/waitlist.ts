const normalizedEmail = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : undefined;

/**
 * `approved` admits the address; `joined` means this request added it to
 * the waitlist, so it is the one time to tell the person; `waiting` is an
 * address already pending or rejected.
 */
export type WaitlistAdmission = "approved" | "joined" | "waiting";

export const waitlistAdmission =
  (db: D1Database) =>
  async (input: string): Promise<WaitlistAdmission> => {
    const email = normalizedEmail(input);
    if (email === undefined) return "waiting";
    const access = await db
      .prepare("SELECT status FROM auth_waitlist WHERE email = ?")
      .bind(email)
      .first<{ readonly status: string }>();
    if (access?.status === "approved") return "approved";
    if (access !== null) return "waiting";
    const now = new Date().toISOString();
    // Two requests racing for the same new address both reach here; only
    // the one whose insert lands reports `joined`.
    const inserted = await db
      .prepare(
        `INSERT INTO auth_waitlist (email, status, created_at, updated_at)
         VALUES (?, 'pending', ?, ?)
         ON CONFLICT(email) DO NOTHING`,
      )
      .bind(email, now, now)
      .run();
    return inserted.meta.changes === 1 ? "joined" : "waiting";
  };

/** An operator approval, such as the deployment's first administrator. */
export const waitlistApproved = async (db: D1Database, input: string) => {
  const email = normalizedEmail(input);
  if (email === undefined) return false;
  return (
    (await db
      .prepare("SELECT status FROM auth_waitlist WHERE email = ?")
      .bind(email)
      .first("status")) === "approved"
  );
};

/**
 * Approves the account's email past the waitlist, keeping the first approval
 * time. Example: joining a workspace by invite link approves the person, so
 * later sign-ins keep working after they leave the workspace.
 */
export const approveUserOnWaitlist = async (
  db: D1Database,
  userId: string,
  now: Date,
) => {
  await db
    .prepare(
      `INSERT INTO auth_waitlist (email, status, created_at, updated_at, approved_at)
       SELECT lower(trim(email)), 'approved', ?1, ?1, ?1 FROM "user" WHERE id = ?2
       ON CONFLICT(email) DO UPDATE SET status = 'approved',
         updated_at = excluded.updated_at,
         approved_at = COALESCE(auth_waitlist.approved_at, excluded.approved_at)`,
    )
    .bind(now.toISOString(), userId)
    .run();
};
