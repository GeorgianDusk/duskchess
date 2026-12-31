// @vitest-environment jsdom
/** Pages that are fetched when they are needed: nothing blinks, nothing is lost, and a missing file isn't the end of the app. */
import { act, Suspense, useState, type ComponentType } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Boundary } from "../src/components/Boundary";
import { later } from "../src/views/pages";
import { button, cleanUp, click, hasButton, settle, show, text, until } from "./render";

afterEach(cleanUp);

const Counter = ({ name }: { name: string }) => {
  const [n, setN] = useState(0);
  return (
    <button type="button" onClick={() => setN(n + 1)}>
      {name} {n}
    </button>
  );
};

/** A page that arrives, or fails to, when the test says so. */
function slowPage() {
  let arrive = (): void => {};
  let fail = (_: Error): void => {};
  const fetchPage = vi.fn(
    () =>
      new Promise<ComponentType<{ name: string }>>((resolve, reject) => {
        arrive = () => resolve(Counter);
        fail = reject;
      })
  );
  return { Page: later(fetchPage), fetchPage, arrive: () => arrive(), fail: (error: Error) => fail(error) };
}

let open: (on: boolean) => void;
function Switch({ Page }: { Page: ComponentType<{ name: string }> }) {
  const [on, setOn] = useState(false);
  open = setOn;
  return (
    <>
      <header>Dusk.Chess</header>
      <main>
        <Boundary key={String(on)}>
          <Suspense fallback={<i>empty</i>}>{on ? <Page name="count" /> : <p>lobby</p>}</Suspense>
        </Boundary>
      </main>
    </>
  );
}
const shown = (): string => text(document.querySelector("main"));

it("shows a page as soon as it arrives, and keeps what happens on it", async () => {
  const { Page, arrive } = slowPage();
  await show(<Switch Page={Page} />);
  await act(async () => open(true));
  expect(shown()).toBe("empty");
  arrive();
  await until(() => hasButton("count 0"));
  await click(button("count 0"));
  await settle();
  expect(shown()).toBe("count 1");
});

it("opens a page that is already here in one step, without an empty moment", async () => {
  const { Page, fetchPage, arrive } = slowPage();
  const loading = Page.load();
  arrive();
  await loading;
  await show(<Switch Page={Page} />);
  for (let visit = 0; visit < 2; visit++) {
    // Not awaited: this is what stands there right after the click.
    act(() => open(true));
    expect(shown()).toBe("count 0");
    act(() => open(false));
    expect(shown()).toBe("lobby");
  }
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it("keeps the rest of the app when a page can't be fetched, and offers a reload", async () => {
  // React writes what the boundary caught to the console.
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const { Page, fail } = slowPage();
  await show(<Switch Page={Page} />);
  await act(async () => open(true));
  fail(new TypeError("Failed to fetch dynamically imported module"));
  await until(() => shown().includes("This page couldn’t be opened"));
  expect(hasButton("Reload the page")).toBe(true);
  expect(text(document.querySelector("header"))).toBe("Dusk.Chess");
  expect(said).toHaveBeenCalled();
  await act(async () => open(false));
  expect(shown()).toBe("lobby");
});
