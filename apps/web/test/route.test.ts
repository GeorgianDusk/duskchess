// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hrefOf, inviteUrl, parseRoute } from "../src/lib/route";
import viteConfig from "../vite.config";
import { CODE, MATCH } from "./fake-server";

const at = (pathname: string, hash = "", root = "/") => parseRoute({ pathname, hash }, root);

describe("addresses", () => {
  it("reads every page, as a path or as a hash", () => {
    const pages = [
      ["", { name: "home" }],
      ["index.html", { name: "home" }],
      [`join/${CODE}`, { name: "join", code: CODE }],
      [`play/${MATCH}`, { name: "play", matchId: MATCH }],
      [`watch/${MATCH.toUpperCase()}`, { name: "watch", matchId: MATCH }],
      ["practice", { name: "practice" }],
      ["profile", { name: "profile" }],
      ["recover", { name: "recover" }],
      ["licences/", { name: "licences" }],
    ] as const;
    for (const [path, route] of pages) {
      expect(at(`/${path}`), path).toEqual(route);
      expect(at(`/duskchess/${path}`, "", "/duskchess/"), path).toEqual(route);
      expect(at("/", `#/${path}`), path).toEqual(route);
    }
  });

  it("forgives a code that was typed by hand", () => {
    expect(at("/join/7k3m9-qxr2t")).toEqual({ name: "join", code: CODE });
    expect(at("/join/7K3M9QXR2")).toEqual({ name: "not_found" });
  });

  it.each(["/nowhere", "/play/123", "/join", "/join/%E0%A4%A", `/play/${MATCH}/x`])("has no page at %s", (path) => {
    expect(at(path)).toEqual({ name: "not_found" });
  });

  it("writes links that stay in the app's folder", () => {
    expect(hrefOf({ name: "home" })).toBe("./");
    expect(hrefOf({ name: "watch", matchId: MATCH })).toBe(`watch/${MATCH}`);
    expect(hrefOf({ name: "practice" })).toBe("practice");
    expect(hrefOf({ name: "profile" })).toBe("profile");
    expect(inviteUrl(CODE, new URL("https://x.test/duskchess/"))).toBe(`https://x.test/duskchess/join/${CODE}`);
    expect(viteConfig).toMatchObject({ base: "./" });
  });
});

describe("the first script in index.html", () => {
  const html = readFileSync(resolve(import.meta.dirname, "../index.html"), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  afterEach(() => {
    document.querySelector("base")?.remove();
    history.replaceState(null, "", "/");
  });

  it("comes before every relative address in the file", () => {
    expect(html.indexOf("<script>")).toBeLessThan(html.search(/(?:href|src)="/));
  });

  it.each([
    ["/", "/"],
    [`/join/${CODE}`, "/"],
    [`/play/${MATCH}/`, "/"],
    ["/recover", "/"],
    ["/practice", "/"],
    ["/duskchess/practice/", "/duskchess/"],
    ["/profile", "/"],
    ["/duskchess/profile/", "/duskchess/"],
    ["/index.html", "/"],
    ["/some/unknown/page", "/"],
    ["/duskchess/", "/duskchess/"],
    [`/duskchess/watch/${MATCH}`, "/duskchess/"],
    ["/duskchess/licences", "/duskchess/"],
    ["/a/b/index.html", "/a/b/"],
    ["//evil.example/", "/evil.example/"],
    ["///evil.example/", "/evil.example/"],
    [`//evil.example/play/${MATCH}`, "/evil.example/"],
    ["//evil.example/recover", "/evil.example/"],
    ["//", "/"],
    [`//join/${CODE}`, "/"],
  ])("gives %s the base %s", (path, base) => {
    // With the origin in front, because on its own `//evil.example/` is an address on another host.
    history.replaceState(null, "", location.origin + path);
    expect(location.pathname).toBe(path);
    new Function(script)();
    expect(new URL(document.baseURI).origin).toBe(location.origin);
    expect(new URL(document.baseURI).pathname).toBe(base);
    expect(new URL("./assets/index.js", document.baseURI).pathname).toBe(`${base}assets/index.js`);
  });
});
