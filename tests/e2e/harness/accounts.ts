/** Who takes part. The three keys are the golden vector's (escrow spec §8), because the real driver refuses made-up ones. */
import { randomBytes } from "node:crypto";

export const DUSK = 1_000_000_000n;
export const STAKE = DUSK;
/** What every player starts with. */
export const START_LUX = 10n * DUSK;

export const ALICE =
  "21fgJjUnU3xLvL2GHfMZbiqeGudgBNKt9pEfuroZ78hfoyFEYBA5hGKhEjUeqT7N3ggNQ5gn7yM1ZGqtbm27hMxFc2o4on8wnhmu93tXNJf1Sk2zxh8uF2FQgMLZsKAHn9Y6";
export const BOB =
  "pGZyfpkeZmUfVRDQocDpP9UaGavrFyVrCNWZugtEhd7sVCy3YamN6Z6U7WqATrzzAG9S68wpRnFAoXR7uA9oorP7JAjvTZiojQiVpBX9vJx3B9cRmQPY6NNWRQebSiQFPh7";
export const REFEREE =
  "mS1dNRvQS81AJyLWxavvKPkaBMNb38iVqYnAPASANGR1sSWAty97q28pzEhLcqTRQppC8JyFDL71bg3gbAboT35SaH5bgHjMyGziwBYarYpDFVWCcijN9pUrvwcYpYLfNHu";

/** The Phase 1 escrow of these tests. The web build in `global-setup.ts` gets the same ID. */
export const CONTRACT_ID = "cc".repeat(32);

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let text = "";
  for (; n > 0n; n /= 58n) text = BASE58[Number(n % 58n)] + text;
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = `1${text}`;
  }
  return text;
}
/** An account that never reaches the driver, such as the one that pays for gas. */
export const anyAccount = (): string => base58(randomBytes(96));
