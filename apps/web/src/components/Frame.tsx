/** What every screen has: the header, the paused badge and the DC-01 notice. It knows no game server. */
import { defineDuskConnectButton } from "@dusk-network/connect/ui";
import { TESTNET_CHAIN_ID } from "@duskchess/escrow-client";
import { useRef, type ReactNode } from "react";
import { useChain } from "../chain/context";

defineDuskConnectButton();

export const DISCLAIMER =
  "Dusk.Chess is a personal project by George. It is not an official Dusk product. Testnet only (dusk:2): test-DUSK has no value.";

/** The name as it is drawn at the top of every page: four squares of a board, then the words. */
export const Wordmark = () => (
  <>
    <span className="mark" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
    Dusk.Chess
  </>
);

export const WalletButton = () => <dusk-connect-button theme="dark" wallet={useChain().wallet} app-name="Dusk.Chess" />;

/** On every page, so nobody finds out about a pause only after they tried to play (P1-D7). */
export function PausedBadge() {
  const { tip } = useChain();
  if (tip.status?.paused !== true) return null;
  return (
    <span className="badge warning paused" role="status" title="New $DUSK games are paused. Payouts and refunds still work.">
      Paused
      <span className="sr"> – new $DUSK games can’t start. Payouts and refunds still work.</span>
    </span>
  );
}

export function Frame(props: {
  brand: ReactNode;
  nav: ReactNode;
  footerLinks: ReactNode;
  /** Who is playing. The recovery page knows no players, so it has none. */
  profileSlot?: ReactNode;
  children: ReactNode;
}) {
  const { tip } = useChain();
  const main = useRef<HTMLElement>(null);
  return (
    <>
      <button type="button" className="skip" onClick={() => main.current?.focus()}>
        Skip to content
      </button>
      <header className="top">
        {props.brand}
        <nav aria-label="Main">{props.nav}</nav>
        <div className="top-end">
          <PausedBadge />
          {props.profileSlot}
          <WalletButton />
        </div>
      </header>
      <main ref={main} tabIndex={-1}>
        {props.children}
      </main>
      <footer>
        <p>{DISCLAIMER}</p>
        <div className="footer-end">
          <nav aria-label="Footer">{props.footerLinks}</nav>
          <span className="network num">
            {TESTNET_CHAIN_ID}
            {tip.height === null ? null : ` · block ${tip.height}`}
          </span>
        </div>
      </footer>
    </>
  );
}
