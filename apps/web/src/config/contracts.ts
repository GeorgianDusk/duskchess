/** The escrows this build knows, and where its own files are. No server, and no host but the Dusk node. */
import { buildRegistry } from "@duskchess/escrow-client";

/** "./" in a build, so the same files work at a domain's root and in any folder below it. */
export const APP_BASE = (import.meta.env.BASE_URL || "./").replace(/\/*$/, "/");

export const REGISTRY = buildRegistry({
  driverBase: `${APP_BASE}drivers/`,
  phase1ContractId: import.meta.env.VITE_ESCROW_CONTRACT_ID,
});
