import type { AnchorHTMLAttributes } from "react";
import { hrefOf, navigate, type Route } from "../lib/route";

/** A link inside the app. It keeps the page, so the socket and a running transaction survive the click. */
type Target = Exclude<Route, { name: "not_found" }>;
type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  to: Target;
  /** How to get there, for a page change with an animation of its own. */
  go?: (to: Target) => void;
};

export function Link({ to, go = navigate, onClick, ...rest }: LinkProps) {
  return (
    <a
      {...rest}
      href={hrefOf(to)}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        go(to);
      }}
    />
  );
}
