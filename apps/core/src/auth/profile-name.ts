import { fillPlaceholderDisplayName } from "../settings/account/repository-d1.js";

/**
 * Fills a name the user never set from a provider that knows it, such as
 * Google linking to an account a magic link created without one. Names the
 * user already has, or edited, stay as they are.
 */
export const fillMissingName = async (
  db: D1Database,
  userId: string,
  providerName: unknown,
) => {
  const name =
    typeof providerName === "string"
      ? providerName.trim().slice(0, 128).trim()
      : "";
  if (name.length === 0) return;
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE "user" SET name = ?, updatedAt = ? WHERE id = ? AND trim(name) = ''`,
      )
      .bind(name, now, userId),
    fillPlaceholderDisplayName(db, userId, name, now),
  ]);
};
