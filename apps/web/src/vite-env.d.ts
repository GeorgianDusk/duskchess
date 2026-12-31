/// <reference types="vite/client" />
import type { DuskConnectButtonElement } from "@dusk-network/connect/ui";
import type { DuskWallet } from "@dusk-network/connect";
import type { DetailedHTMLProps, HTMLAttributes } from "react";

declare global {
  interface ImportMetaEnv {
    /** The Phase 1 escrow, 64 hex characters without 0x. Until it is set, no staked match can start. */
    readonly VITE_ESCROW_CONTRACT_ID?: string;
  }
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "dusk-connect-button": DetailedHTMLProps<HTMLAttributes<DuskConnectButtonElement>, DuskConnectButtonElement> & {
        /** DC-02: dark only, so no other value type-checks. */
        theme: "dark";
        wallet: DuskWallet;
        "app-name"?: string;
      };
    }
  }
}
