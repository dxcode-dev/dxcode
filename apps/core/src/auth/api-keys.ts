/**
 * Deletes every key one configuration gave a person, and returns what it
 * deleted. The `apikey` table is Better Auth's API key plugin's
 * (better-auth.ts), which deletes one key at a time; this is the bulk delete
 * it lacks. Other configurations' keys stay: revoking every personal API
 * token (`user-keys`) leaves the person's daemon keys.
 */
export const deleteApiKeysOf = async (
  db: D1Database,
  configId: string,
  referenceId: string,
) =>
  (
    await db
      .prepare(
        `DELETE FROM apikey WHERE configId = ? AND referenceId = ?
             RETURNING id, permissions`,
      )
      .bind(configId, referenceId)
      .all<{ id: string; permissions: string | null }>()
  ).results;
