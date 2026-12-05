import {
  type ExperimentalFeatureId,
  productionExperimentalFeatureRegistry,
} from "@dx/domain";

/**
 * Whether each of `ids` is on for the person: their stored choice, else
 * the feature's default. One read of their preferences row answers all of
 * them, for the settings context the shell already loads. Example:
 * `{ "server-transcript": false, "new-shell": true }`.
 */
export const personalSwitches = async <Id extends string>(
  db: D1Database,
  userId: string,
  ids: ReadonlyArray<Id>,
): Promise<Readonly<Record<Id, boolean>>> => {
  const stored = await db
    .prepare(
      "SELECT preferences FROM personal_experimental_feature_preferences WHERE user_id = ?",
    )
    .bind(userId)
    .first<string>("preferences");
  let choices: ReadonlyArray<{ id?: unknown; enabled?: unknown }> = [];
  try {
    choices = stored === null ? [] : JSON.parse(stored);
  } catch {
    choices = [];
  }
  return Object.fromEntries(
    ids.map((id) => {
      const chosen = choices.find((choice) => choice.id === id)?.enabled;
      const fallback =
        productionExperimentalFeatureRegistry.features.find(
          (feature) => feature.id === (id as string as ExperimentalFeatureId),
        )?.defaultEnabled ?? false;
      return [id, typeof chosen === "boolean" ? chosen : fallback];
    }),
  ) as Record<Id, boolean>;
};
