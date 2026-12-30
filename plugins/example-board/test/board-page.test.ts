import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { BOARD_JS } from "../src/page.js";

it("reports shrinking content and follows visible keyboard focus unless scrolled away", () => {
  let height = 1200;
  let top = 410;
  const input = {
    value: "Draft",
    matches: () => true,
    getBoundingClientRect: () => ({ top, bottom: top + 24 }),
    scrollIntoView: vi.fn(),
  };
  const element = {
    append: vi.fn(),
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn(),
  };
  const listeners: Record<string, (event?: unknown) => void> = {};
  const parent = { postMessage: vi.fn() };
  const window = {
    parent,
    innerHeight: 480,
    addEventListener: (name: string, fn: () => void) => {
      listeners[name] = fn;
    },
  };
  const document = {
    body: { getBoundingClientRect: () => ({ height }) },
    addEventListener: vi.fn(),
    documentElement: { scrollHeight: 1200 },
    activeElement: input,
    getElementById: (id: string) => (id === "title" ? Object.assign(input, element) : element),
  };
  let report!: () => void;
  class ResizeObserver {
    constructor(callback: () => void) {
      report = callback;
    }
    observe() {}
  }
  runInNewContext(BOARD_JS, {
    document,
    window,
    ResizeObserver,
    fetch: () => new Promise(() => {}),
  });
  listeners.message?.({
    source: parent,
    data: { protocol: "capybara-embed/1", type: "init", token: "test" },
  });
  report();
  expect(input.scrollIntoView).not.toHaveBeenCalled();
  window.innerHeight = 350;
  listeners.resize?.();
  expect(input.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  expect(input.value).toBe("Draft");

  top = 640;
  listeners.scroll?.();
  height = 24_000;
  report();
  expect(parent.postMessage).toHaveBeenLastCalledWith(
    { protocol: "capybara-embed/1", type: "resize", height: 10_000 },
    "*",
  );
  expect(input.scrollIntoView).toHaveBeenCalledTimes(1);
  height = 220.5;
  top = 180;
  report();
  expect(parent.postMessage).toHaveBeenLastCalledWith(
    { protocol: "capybara-embed/1", type: "resize", height: 221 },
    "*",
  );
});
