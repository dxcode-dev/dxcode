// A deployment registers its Orb billing policy here, built from the
// bindings each caller holds. Public dx bills nothing.
import type { Bindings } from "../http/types.js";
import { noOrbBilling, type OrbBillingPolicy } from "./orb-billing.js";

export const registeredOrbBilling = (
  _bindings: Pick<Bindings, "DB" | "DX_DEPLOYMENT_PRIVATE_CONFIG">,
): OrbBillingPolicy => noOrbBilling;
