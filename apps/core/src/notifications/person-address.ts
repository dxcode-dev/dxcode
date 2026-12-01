import type { UserId } from "@dx/domain";

/**
 * Where dx reaches a person outside dx, by kind: `phone` first. The value is
 * personal data: it is never logged, and only its owner reads it back.
 * Only a confirmed address receives notifications; see migration 0252.
 */
export type AddressKind = "phone";

export interface PersonAddress {
  readonly value: string;
  readonly testRequestedAt?: string;
  readonly testedAt?: string;
  readonly confirmedAt?: string;
}

interface AddressRow {
  readonly value: string | null;
  readonly test_requested_at: string | null;
  readonly tested_at: string | null;
  readonly confirmed_at: string | null;
}

const fromRow = (row: AddressRow & { value: string }): PersonAddress => ({
  value: row.value,
  ...(row.test_requested_at === null
    ? {}
    : { testRequestedAt: row.test_requested_at }),
  ...(row.tested_at === null ? {} : { testedAt: row.tested_at }),
  ...(row.confirmed_at === null ? {} : { confirmedAt: row.confirmed_at }),
});

export const readAddress = async (
  db: D1Database,
  userId: UserId,
  kind: AddressKind,
): Promise<PersonAddress | undefined> => {
  const row = await db
    .prepare(
      `SELECT value, test_requested_at, tested_at, confirmed_at
         FROM person_address WHERE user_id = ?1 AND kind = ?2`,
    )
    .bind(userId, kind)
    .first<AddressRow>();
  return row === null || row.value === null
    ? undefined
    : fromRow({ ...row, value: row.value });
};

/**
 * Sets the address. A new value starts untested and unconfirmed; the same
 * value again keeps its test and confirmation.
 */
export const setAddress = async (
  db: D1Database,
  userId: UserId,
  kind: AddressKind,
  value: string,
  now = new Date(),
) => {
  await db
    .prepare(
      `INSERT INTO person_address (user_id, kind, value, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (user_id, kind) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at,
         tested_at = NULL,
         confirmed_at = NULL
       WHERE person_address.value IS NOT excluded.value`,
    )
    .bind(userId, kind, value, now.toISOString())
    .run();
};

/** Forgets the value; the test-call limits stay with the person. */
export const removeAddress = async (
  db: D1Database,
  userId: UserId,
  kind: AddressKind,
  now = new Date(),
) => {
  await db
    .prepare(
      `UPDATE person_address
          SET value = NULL, tested_at = NULL, confirmed_at = NULL,
              updated_at = ?3
        WHERE user_id = ?1 AND kind = ?2`,
    )
    .bind(userId, kind, now.toISOString())
    .run();
};

/**
 * Claims a test call: true when none was asked for in the last
 * `intervalSeconds` and fewer than `perDay` today. Claiming before calling
 * keeps a failing provider from being hammered, and changing the number
 * resets neither. The limits are the paying workspace's (limits.ts).
 */
export const claimAddressTest = async (
  db: D1Database,
  userId: UserId,
  kind: AddressKind,
  limits: { readonly perDay: number; readonly intervalSeconds: number },
  now = new Date(),
): Promise<boolean> => {
  const since = new Date(
    now.getTime() - limits.intervalSeconds * 1_000,
  ).toISOString();
  const day = now.toISOString().slice(0, 10);
  const result = await db
    .prepare(
      `UPDATE person_address
          SET test_requested_at = ?3,
              tests_on_day = CASE WHEN test_day = ?5 THEN tests_on_day + 1
                                  ELSE 1 END,
              test_day = ?5
        WHERE user_id = ?1 AND kind = ?2 AND value IS NOT NULL
          AND (test_requested_at IS NULL OR test_requested_at <= ?4)
          AND (test_day IS NOT ?5 OR tests_on_day < ?6)`,
    )
    .bind(userId, kind, now.toISOString(), since, day, limits.perDay)
    .run();
  return result.meta.changes > 0;
};

/** Records that a test call to `value` was accepted. */
export const recordAddressTested = async (
  db: D1Database,
  userId: UserId,
  kind: AddressKind,
  value: string,
  now = new Date(),
) => {
  await db
    .prepare(
      `UPDATE person_address SET tested_at = ?4
        WHERE user_id = ?1 AND kind = ?2 AND value = ?3`,
    )
    .bind(userId, kind, value, now.toISOString())
    .run();
};

/**
 * The person says the test call reached them. True when it was confirmed:
 * only an address a test call reached can be.
 */
export const confirmAddress = async (
  db: D1Database,
  userId: UserId,
  kind: AddressKind,
  now = new Date(),
): Promise<boolean> => {
  const result = await db
    .prepare(
      `UPDATE person_address SET confirmed_at = COALESCE(confirmed_at, ?3)
        WHERE user_id = ?1 AND kind = ?2 AND tested_at IS NOT NULL`,
    )
    .bind(userId, kind, now.toISOString())
    .run();
  return result.meta.changes > 0;
};
