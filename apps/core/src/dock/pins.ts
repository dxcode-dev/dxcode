import type { DockPin } from "@dx/api";
import type { UserId } from "@dx/domain";

/**
 * The `dock_pin` table (migration 0290): the apps a person pins to their
 * dock, in order. Only this file writes it.
 */

/** The person's pins in order: `position` 0 first. */
export const readDockPins = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlyArray<DockPin>> => {
  const rows = await db
    .prepare(
      `SELECT kind, item_id FROM dock_pin
        WHERE user_id = ?1
        ORDER BY position, item_id`,
    )
    .bind(userId)
    .all<{ kind: string; item_id: string }>();
  return (rows.results ?? []).flatMap((row) =>
    row.kind === "app" ? [{ kind: "app" as const, id: row.item_id }] : [],
  );
};

/**
 * Replaces the person's pins with `pins`, in that order, in one batch: a
 * pin left out is unpinned. The caller has checked the ceiling and that no
 * pin repeats.
 */
export const writeDockPins = async (
  db: D1Database,
  userId: UserId,
  pins: ReadonlyArray<DockPin>,
  now = new Date(),
) => {
  const updatedAt = now.toISOString();
  await db.batch([
    db.prepare("DELETE FROM dock_pin WHERE user_id = ?1").bind(userId),
    ...pins.map((pin, position) =>
      db
        .prepare(
          `INSERT INTO dock_pin (user_id, kind, item_id, position, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)`,
        )
        .bind(userId, pin.kind, pin.id, position, updatedAt),
    ),
  ]);
};
