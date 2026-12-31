import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { appRoot } from "../lib/route";
import { createApi } from "./api";
import { Connection } from "./connection";
import type { MatchState, ServerState, Spectated } from "./state";

const ServerContext = createContext<Connection | null>(null);

export function useConnection(): Connection {
  const connection = useContext(ServerContext);
  if (!connection) throw new Error("useConnection needs a ServerProvider");
  return connection;
}

export function useServer(): ServerState {
  const connection = useConnection();
  return useSyncExternalStore(connection.subscribe, connection.snapshot);
}

/** One of the visitor's own games, kept up to date while the caller is on screen. */
export function useMatch(matchId: string): MatchState | null {
  const connection = useConnection();
  useEffect(() => connection.follow(matchId), [connection, matchId]);
  return useServer().matches[matchId] ?? null;
}

export function useSpectated(matchId: string): Spectated | null {
  const connection = useConnection();
  useEffect(() => connection.watch(matchId), [connection, matchId]);
  return useServer().watched[matchId] ?? null;
}

export function ServerProvider(props: { children: ReactNode; connection?: Connection | undefined }) {
  const [connection] = useState(() => props.connection ?? new Connection({ root: appRoot(), api: createApi(appRoot()) }));
  useEffect(() => {
    connection.start();
    const hurry = (): void => {
      if (document.visibilityState !== "hidden") connection.hurry();
    };
    window.addEventListener("online", hurry);
    document.addEventListener("visibilitychange", hurry);
    return () => {
      window.removeEventListener("online", hurry);
      document.removeEventListener("visibilitychange", hurry);
      connection.stop();
    };
  }, [connection]);
  return <ServerContext value={connection}>{props.children}</ServerContext>;
}
