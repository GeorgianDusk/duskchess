/**
 * The Dusk.Chess preset: the only place in this package that says what the app is called.
 *
 * The package root exports these in place of the generic `createEscrowClient` and `openEscrow`, so Dusk.Chess never has to
 * repeat its own name and chain. `@duskchess/escrow-client/core` must never import this file.
 */
import { DUSK_TESTNET_CHAIN, type EscrowClientConfig } from "#config";
import {
  createEscrowClient as createCoreClient,
  openEscrow as openCoreEscrow,
  type EscrowClient,
  type EscrowClientParts,
  type OpenEscrowOptions,
} from "#escrow";

/** Dusk.Chess on `dusk:2`, with the default fees and deadline buffer. */
export const DUSKCHESS_CLIENT_CONFIG: EscrowClientConfig = Object.freeze({
  chain: DUSK_TESTNET_CHAIN,
  display: Object.freeze({ appName: "Dusk.Chess" }),
});

type WithPreset<T extends { config: EscrowClientConfig }> = Omit<T, "config"> & { config?: Partial<EscrowClientConfig> };

const withPreset = (config?: Partial<EscrowClientConfig>): EscrowClientConfig => ({
  ...DUSKCHESS_CLIENT_CONFIG,
  ...config,
  display: config?.display ?? DUSKCHESS_CLIENT_CONFIG.display,
});

/** The Dusk.Chess client over ready-made parts. The app uses `openEscrow`, which adds the driver pin. */
export const createEscrowClient = (parts: WithPreset<EscrowClientParts>): EscrowClient =>
  createCoreClient({ ...parts, config: withPreset(parts.config) });

/** Opens one Dusk.Chess escrow of the registry. */
export const openEscrow = (options: WithPreset<OpenEscrowOptions>): EscrowClient =>
  openCoreEscrow({ ...options, config: withPreset(options.config) });
