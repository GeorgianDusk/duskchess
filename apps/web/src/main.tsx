import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ChainProvider } from "./chain/context";
import { explorerTxUrl } from "./config/links";
import { appRoot, parseRoute } from "./lib/route";
import { restoreSiteTheme } from "./lib/site-theme";
import { ServerProvider } from "./server/context";
import "./styles.css";
import { loadPages } from "./views/pages";

restoreSiteTheme();

const root = createRoot(document.getElementById("root") as HTMLElement);
// The page someone came for is there from the first picture on. The others follow when there is nothing better to do.
void loadPages(parseRoute(location, appRoot().pathname).name).then(() => {
  root.render(
    <StrictMode>
      <ChainProvider explorerUrl={explorerTxUrl}>
        <ServerProvider>
          <App />
        </ServerProvider>
      </ChainProvider>
    </StrictMode>
  );
  const whenIdle = window.requestIdleCallback ?? ((work: () => void) => setTimeout(work, 1_000));
  whenIdle(() => void loadPages());
});
