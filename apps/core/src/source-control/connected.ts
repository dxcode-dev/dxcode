import type { SourceControlRegistry } from "./provider-registry.js";

/**
 * Which of `providers` (every enabled one unless given) the user connected,
 * in registry order, every provider asked at once.
 * Example: a user who connected Bitbucket but not GitHub answers
 * `["bitbucket"]`.
 */
export const connectedProviders = async (
  registry: SourceControlRegistry,
  userId: string,
  providers?: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const asked = registry.adapters.filter(
    (adapter) =>
      providers === undefined ||
      providers.includes(adapter.descriptor.provider),
  );
  const answers = await Promise.all(
    asked.map((adapter) => adapter.connected(userId)),
  );
  return asked.flatMap((adapter, index) =>
    answers[index] === true ? [adapter.descriptor.provider] : [],
  );
};
