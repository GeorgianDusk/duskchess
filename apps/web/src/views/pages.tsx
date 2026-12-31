/**
 * The pages besides the lobby and a game, each in a file of its own, so the lobby opens without them. `main.tsx` has the
 * one that was asked for before it draws anything, and fetches the others while the visitor looks at the first page. So
 * hardly anybody ever waits for one, and none of them blinks when it opens.
 */
import { lazy, useState, type ComponentType } from "react";
import type { Route } from "../lib/route";

type Page<P extends object> = ComponentType<P> & { load(): Promise<unknown> };

/** A page that is fetched when it is first needed, or before that with `load`. */
export function later<P extends object>(fetchPage: () => Promise<ComponentType<P>>): Page<P> {
  let here: ComponentType<P> | null = null;
  const load = async (): Promise<ComponentType<P>> => (here ??= await fetchPage());
  const Lazy = lazy(async () => ({ default: await load() })) as unknown as ComponentType<P>;
  function Later(props: P) {
    // `lazy` waits a moment even for a page that is here, and the screen is empty for that long. Decided once, because
    // changing over later would throw away whatever the page remembers.
    const [View] = useState<ComponentType<P>>(() => here ?? Lazy);
    return <View {...props} />;
  }
  return Object.assign(Later, { load });
}

export const Licences = later(async () => (await import("./Licences")).Licences);
export const Practice = later(async () => (await import("./Practice")).Practice);
export const Profile = later(async () => (await import("./Profile")).Profile);
export const Recover = later(async () => (await import("./Recover")).Recover);
export const Watch = later(async () => (await import("./Watch")).Watch);

const PAGES: Partial<Record<Route["name"], { load(): Promise<unknown> }>> = {
  licences: Licences,
  practice: Practice,
  profile: Profile,
  recover: Recover,
  watch: Watch,
};

/** Fetches one page, or all of them. A failure isn't reported here: the page says so itself if someone opens it. */
export const loadPages = async (name?: Route["name"]): Promise<void> => {
  await Promise.allSettled((name ? [PAGES[name]] : Object.values(PAGES)).map((page) => page?.load()));
};
