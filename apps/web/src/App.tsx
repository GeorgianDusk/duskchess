import { Suspense, useEffect, useLayoutEffect, useRef } from "react";
import { useChain } from "./chain/context";
import { Avatar } from "./components/Avatar";
import { Boundary } from "./components/Boundary";
import { Frame, Wordmark } from "./components/Frame";
import { Link } from "./components/Link";
import { TxPanel } from "./components/TxPanel";
import { Notice } from "./components/ui";
import { startDelight } from "./lib/delight";
import { navigate, useRoute, type Route } from "./lib/route";
import { CROWDED, errorText } from "./server/connection";
import { useConnection, useServer } from "./server/context";
import { Join } from "./views/Join";
import { Lobby } from "./views/Lobby";
import { Licences, Practice, Profile, Recover, Watch } from "./views/pages";
import { Play } from "./views/Play";

const TITLES: Readonly<Record<Exclude<Route["name"], "play">, string>> = {
  home: "Dusk.Chess",
  join: "Join a game · Dusk.Chess",
  watch: "Watch · Dusk.Chess",
  practice: "Practice · Dusk.Chess",
  profile: "Profile · Dusk.Chess",
  recover: "Recover $DUSK · Dusk.Chess",
  licences: "Licences · Dusk.Chess",
  not_found: "Not found · Dusk.Chess",
};

function View({ route }: { route: Route }) {
  switch (route.name) {
    case "home":
      return <Lobby />;
    case "join":
      return <Join key={route.code} code={route.code} />;
    case "play":
      return <Play key={route.matchId} matchId={route.matchId} />;
    case "watch":
      return <Watch key={route.matchId} matchId={route.matchId} />;
    case "practice":
      return <Practice />;
    case "profile":
      return <Profile />;
    case "recover":
      return <Recover />;
    case "licences":
      return <Licences />;
    case "not_found":
      return (
        <section className="narrow">
          <h1>There is no page here</h1>
          <p>If you followed an invite, part of its code may be missing.</p>
          <Link to={{ name: "home" }} className="button primary">
            Go to the lobby
          </Link>
        </section>
      );
  }
}

/** Who this visitor is to the others, on every page. It leads to where that can be changed. */
function ProfilePill({ current }: { current: "page" | undefined }) {
  const { session } = useServer();
  return (
    <Link to={{ name: "profile" }} className="profile-pill" aria-current={current}>
      {session ? <Avatar avatar={session.avatar} handle={session.handle} /> : null}
      <span className="sr">Profile: </span>
      <span className="handle">{session?.handle ?? "Connecting…"}</span>
    </Link>
  );
}

/** Tells the styles how much room the notices above the page take, so the board under them gets that much smaller. */
function useBannerRoom() {
  const banners = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = banners.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const { style } = document.documentElement;
    const measure = (): void => {
      const height = box.offsetHeight;
      // With the gap between them and the page.
      style.setProperty("--banners", height ? `${height + 16}px` : "0px");
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(box);
    return () => {
      sizes.disconnect();
      style.removeProperty("--banners");
    };
  }, []);
  return banners;
}

export function App() {
  const route = useRoute();
  const connection = useConnection();
  const { summons, notice, outdated, crowded } = useServer();
  const { tx, dismiss } = useChain();

  // Someone sat down at this visitor's table, or they came back during a game.
  useEffect(() => {
    if (summons && (route.name === "home" || route.name === "join" || route.name === "practice")) navigate({ name: "play", matchId: summons });
  }, [summons, route.name]);
  // Nobody is pulled away from the recovery page or another game. They are told instead.
  const elsewhere = summons !== null && (route.name !== "play" || route.matchId !== summons) ? summons : null;
  useEffect(() => {
    if (route.name !== "play") document.title = TITLES[route.name];
  }, [route.name]);

  // Good news doesn't follow people to the next page. Anything unclear does.
  const settled = tx?.state.phase === "final" || tx?.state.phase === "not_sent";
  const at = useRef(route.name);
  useEffect(() => {
    if (at.current !== route.name && settled) dismiss();
    at.current = route.name;
  }, [route.name, settled, dismiss]);

  useEffect(startDelight, []);
  const banners = useBannerRoom();
  const current = (name: Route["name"]): "page" | undefined => (route.name === name ? "page" : undefined);
  return (
    <Frame
      brand={
        <Link to={{ name: "home" }} className="brand">
          <Wordmark />
        </Link>
      }
      nav={
        <>
          <Link to={{ name: "home" }} aria-current={current("home")}>
            Play
          </Link>
          <Link to={{ name: "practice" }} aria-current={current("practice")}>
            Practice
          </Link>
          <Link to={{ name: "recover" }} aria-current={current("recover")}>
            Recover
          </Link>
        </>
      }
      profileSlot={<ProfilePill current={current("profile")} />}
      footerLinks={
        <>
          <Link to={{ name: "licences" }}>Licences</Link>
          <Link to={{ name: "recover" }}>Recover $DUSK</Link>
        </>
      }
    >
      <div ref={banners} className="banners">
        {outdated ? (
          <Notice tone="warning" title="This page is older than the server">
            <button type="button" onClick={() => location.reload()}>
              Reload the page
            </button>
          </Notice>
        ) : null}
        {crowded ? (
          <div role="alert">
            <Notice tone="warning" title={CROWDED}>
              <button type="button" className="quiet" onClick={() => connection.hurry()}>
                Try again now
              </button>
            </Notice>
          </div>
        ) : null}
        {notice ? (
          <div role="alert">
            <Notice tone="warning" title={errorText(notice.code, notice.retryAfterMs)}>
              <button type="button" className="quiet" onClick={() => connection.dismissNotice()}>
                Dismiss
              </button>
            </Notice>
          </div>
        ) : null}
        {elsewhere ? (
          <div role="alert">
            <Notice tone="accent" title="Your game has started">
              <Link to={{ name: "play", matchId: elsewhere }} className="button primary">
                Go to the board
              </Link>
            </Notice>
          </div>
        ) : null}
        {/* A game has its own place for it, beside the board. */}
        {route.name === "play" ? null : <TxPanel plain={route.name !== "recover"} />}
      </div>
      <Boundary key={Object.values(route).join("/")}>
        <Suspense fallback={null}>
          <View route={route} />
        </Suspense>
      </Boundary>
    </Frame>
  );
}
