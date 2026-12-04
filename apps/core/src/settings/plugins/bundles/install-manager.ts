/**
 * Proof that the person who caused a plugin call may change the install: a
 * workspace admin (`integrations:manage`), or a personal install's owner.
 * Only the plugin settings authorization builds it (`installManagerOf`),
 * from the access it decided, so a route cannot simply say "true": a hook
 * the table keeps to managers (`causedBy: "manager"`, such as
 * `conversation.places`) runs only with one. The brand is a type; a cast
 * anywhere else counts in `brand-forgeries` (BRAND_OWNERS in
 * scripts/check-core-architecture.mjs).
 *
 * Example: Settings asks Slack for its channels with the admin's
 * `InstallManager`; a member's read builds none, so dx never asks.
 */
declare const manages: unique symbol;

export type InstallManager = {
  readonly [manages]: "InstallManager";
  /** The person who may change the install. */
  readonly userId: string;
};

/** The access the settings authorization decided for one person. */
interface DecidedAccess {
  readonly canMutate: boolean;
}

/** The proof for `userId`, when their access lets them change the install. */
export const installManagerOf = (
  access: DecidedAccess,
  userId: string,
): InstallManager | undefined =>
  access.canMutate ? ({ userId } as InstallManager) : undefined;
