// @vitest-environment jsdom
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { BOARD_JS, boardHtml } from "../src/page.js";

// Keep the repository's Node test project free of global DOM declarations.
interface Control {
  click(): void;
  focus(): void;
  scrollIntoView(): void;
  textContent: string;
  value: string;
  hidden: boolean;
  getAttribute(name: string): string | null;
}
declare const document: {
  body: { innerHTML: string };
  activeElement: Control;
  querySelector(selector: string): Control | null;
  dispatchEvent(event: Event): void;
};
declare function getComputedStyle(element: typeof document.body): {
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
};

it("adds the panel inset only to the conversation board", () => {
  function padding(surface: "org" | "conversation") {
    document.body.innerHTML = boardHtml(surface);
    const style = getComputedStyle(document.body);
    return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft];
  }

  expect(padding("org")).toEqual(["2px", "2px", "8px", "2px"]);
  expect(padding("conversation")).toEqual(["12px", "16px", "16px", "16px"]);
});

function get(selector: string) {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`Missing ${selector}`);
  return el;
}
function pressEscape() {
  document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
}

it("uses scoped requests, preserves focus across live updates and restores it after moves and adds", async () => {
  document.body.innerHTML = boardHtml("conversation");
  get("#title").scrollIntoView = vi.fn();
  const card = { id: "abc/123", title: "<img src=x>", status: "todo" };
  const cards = [card];
  const requests = vi.fn(async (path: string, options: RequestInit) => {
    if (path === "events") return new Response(openStream());
    if (options.method === "POST") {
      if (rejectWrites) return new Response(null, { status: 403 });
      const body = JSON.parse(String(options.body));
      if (path === "cards")
        cards.push({ id: String(cards.length), title: body.title, status: "todo" });
      else {
        const moved = cards.find((item) => path === `cards/${encodeURIComponent(item.id)}`);
        if (!moved) return new Response(null, { status: 404 });
        moved.status = body.status;
        return Response.json({ card: moved });
      }
      return Response.json({ card: cards.at(-1) });
    }
    if (rejectReads) return new Response(null, { status: 503 });
    return Response.json({ cards });
  });
  let rejectReads = true;
  let rejectWrites = true;
  const reconnect = vi.fn<(callback: () => void, delay: number) => void>();
  let disconnect!: () => void;
  let send!: (event: string) => void;
  const openStream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        disconnect = () => controller.error(new Error("Offline"));
        send = (event) =>
          controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: {}\n\n`));
      },
    });
  const parent = { postMessage: vi.fn() };
  const listeners: Record<string, (event: unknown) => void> = {};
  const window = {
    parent,
    innerHeight: 480,
    addEventListener(name: string, fn: (event: unknown) => void) {
      listeners[name] = fn;
    },
  };
  runInNewContext(BOARD_JS, {
    window,
    document,
    fetch: requests,
    TextDecoder,
    setTimeout: reconnect,
  });
  const message = (type: string, token: string, source: object = parent) =>
    listeners.message?.({
      source,
      data: {
        protocol: "capybara-embed/1",
        type,
        token,
        locale: "zh",
        context: { conversationId: "private" },
      },
    });
  message("init", "ignore", {});
  expect(requests).not.toHaveBeenCalled();
  message("init", "test");
  expect(requests).toHaveBeenCalledWith("events", {
    headers: { authorization: "Bearer test" },
    credentials: "omit",
  });
  await vi.waitFor(() => expect(get("#read").textContent).toBe("读取卡片失败"));
  expect(get("#app").getAttribute("aria-busy")).toBe("false");
  expect(get("#read").getAttribute("data-tone")).toBe("warn");
  rejectReads = false;
  send("ready");
  await vi.waitFor(() => expect(get("article p").textContent).toBe(card.title));
  expect(document.querySelector("article img")).toBeNull();
  expect(get("#progress").textContent).toContain("已完成 0 / 1");
  expect(get("#connection").textContent).toBe("实时");
  expect(get(".moves").hidden).toBe(true);
  get(".more").click();
  get("#progress").click();
  expect(get(".moves").hidden).toBe(true);
  get(".more").click();
  get(".doing").focus();
  pressEscape();
  expect(document.activeElement).toBe(get(".more"));
  expect(get(".more").getAttribute("aria-expanded")).toBe("false");
  get(".more").click();
  get(".doing").focus();
  message("token", "renewed");
  cards.push({ id: "b", title: "Remote", status: "done" });
  send("cards");
  await vi.waitFor(() => expect(get("#progress").textContent).toContain("1 / 2"));
  expect(document.activeElement).toBe(get(".doing"));
  expect(get(".moves").hidden).toBe(false);
  get(".doing").click();
  await vi.waitFor(() => expect(get("#status").getAttribute("data-tone")).toBe("warn"));
  expect(requests).toHaveBeenLastCalledWith("cards/abc%2F123", {
    method: "POST",
    credentials: "omit",
    headers: { authorization: "Bearer renewed", "content-type": "application/json" },
    body: '{"status":"doing"}',
  });
  rejectWrites = false;
  get(".doing").click();
  await vi.waitFor(() => expect(document.activeElement).toBe(get('[data-status="doing"] .more')));
  expect(get(".moves").hidden).toBe(true);
  expect(get("#status").getAttribute("data-tone")).toBeNull();
  get("#create").click();
  expect(document.activeElement).toBe(get("#title"));
  get("#title").value = " Draft ";
  pressEscape();
  expect(document.activeElement).toBe(get("#create"));
  expect(get("#new").hidden).toBe(true);
  get("#create").click();
  rejectWrites = true;
  get("#add").click();
  await vi.waitFor(() => expect(get("#status").getAttribute("data-tone")).toBe("warn"));
  expect(get("#title").value).toBe(" Draft ");
  rejectWrites = false;
  get("#add").click();
  await vi.waitFor(() => expect(get("#progress").textContent).toContain("1 / 3"));
  expect(requests).toHaveBeenCalledWith(
    "cards",
    expect.objectContaining({ method: "POST", body: '{"title":"Draft"}' }),
  );
  expect(get("#title").value).toBe("");
  expect(get("#new").hidden).toBe(true);
  expect(document.activeElement).toBe(get("#create"));

  disconnect();
  await vi.waitFor(() => expect(get("#connection").textContent).toBe("正在重连..."));
  expect(get("#connection").getAttribute("data-tone")).toBe("warn");

  // Follow a keyboard user who opens another action while the create is in flight.
  get("#create").click();
  get("#title").value = "Later";
  get("#add").click();
  get(".more").click();
  get(".doing").focus();
  await vi.waitFor(() => expect(get("#progress").textContent).toContain("1 / 4"));
  expect(get("#new").hidden).toBe(true);
  expect(get(".moves").hidden).toBe(false);
  expect(document.activeElement).toBe(get(".doing"));
  expect(get("#connection").textContent).toContain("正在重连...");
  expect(get("#connection").getAttribute("data-tone")).toBe("warn");

  get(".done").click();
  await vi.waitFor(() => expect(get("#progress").textContent).toContain("2 / 4"));
  expect(get("#connection").getAttribute("data-tone")).toBe("warn");

  rejectWrites = true;
  get("#create").click();
  get("#title").value = "Retain me";
  get("#add").click();
  await vi.waitFor(() => expect(get("#status").textContent).toContain("保存更改失败"));
  expect(get("#connection").textContent).toContain("正在重连...");
  expect(reconnect).toHaveBeenCalledTimes(1);
  reconnect.mock.calls[0]?.[0]();
  expect(requests).toHaveBeenLastCalledWith("events", {
    headers: { authorization: "Bearer renewed" },
    credentials: "omit",
  });
  send("ready");
  await vi.waitFor(() => expect(get("#connection").textContent).toContain("实时"));
  expect(get("#connection").textContent).not.toContain("正在重连...");
  expect(get("#status").textContent).toContain("保存更改失败");
  expect(get("#title").value).toBe("Retain me");
});

it.each(["org", "conversation"] as const)(
  "reserves a touch label around the %s card title",
  (surface) => {
    const html = boardHtml(surface);
    document.body.innerHTML = html;
    expect(document.querySelector('#new label[for="title"] > input#title')).not.toBeNull();
    expect(html).toMatch(
      /@media \(pointer: coarse\)[^{]*\{[^@]*#new label\s*\{[^}]*min-height: 44px/,
    );
  },
);
