/** The standalone recovery page. `test/guards.test.ts` checks everything it imports. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ChainProvider } from "./chain/context";
import { restoreSiteTheme } from "./lib/site-theme";
import { RecoverApp } from "./RecoverApp";
import "./styles.css";

// The same theme as in the rest of the app. On a host of its own there is no choice to find, and it gets the default.
restoreSiteTheme();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ChainProvider>
      <RecoverApp />
    </ChainProvider>
  </StrictMode>
);
