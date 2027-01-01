import { Frame, Wordmark } from "./components/Frame";
import { TxPanel } from "./components/TxPanel";
import { Recover } from "./views/Recover";

/** Everything it links to ships beside it, since this may be the only page on its host. */
export const RecoverApp = () => (
  <Frame
    brand={
      <span className="brand">
        <Wordmark />
      </span>
    }
    nav={
      <a href="#/recover" aria-current="page">
        Refunds
      </a>
    }
    footerLinks={
      <>
        <a href="licences.txt">Licences</a>
        <a href="#/recover">Refunds</a>
      </>
    }
  >
    <TxPanel />
    <Recover />
  </Frame>
);
