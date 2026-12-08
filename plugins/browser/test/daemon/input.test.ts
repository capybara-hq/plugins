import { existsSync, mkdtempSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { launchChromium } from "../../daemon/chromium.js";
import { CursorResolver } from "../../daemon/cursor.js";
import type { ViewerOut } from "../../daemon/protocol.js";
import {
  openViewer,
  removeDir,
  request,
  startFixtureServer,
  startTestDaemon,
  type TestDaemon,
  type TestFrame,
  type ViewerMsg,
} from "./helpers.js";

type State = Extract<ViewerOut, { t: "state" }>;
const isState = (m: ViewerMsg): m is State => m.t === "state";
/** The page reports into its URL's fragment (a same-document navigation updates the state). */
const fragment = (m: State) => decodeURIComponent(new URL(activeUrl(m)).hash.slice(1));
const activeUrl = (m: State) => m.tabs.find((t) => t.active)?.url ?? "";
const reported = (prefix: string) => (m: ViewerMsg) => isState(m) && fragment(m).startsWith(prefix);

const INNER = `<!doctype html><body style="margin:0"><a href="#in" style="display:block;height:200px">inner</a>`;
const page = (crossOrigin: string) => `<!doctype html><title>t0</title>
<style>body{margin:0;font:16px sans-serif} .abs{position:absolute}</style>
<button id=b class=abs style="left:0;top:0;width:200px;height:100px">Press</button>
<a id=l class=abs href="#x" style="left:300px;top:0;display:block;width:200px;height:50px">link</a>
<input id=i class=abs style="left:0;top:200px;width:300px;height:30px">
<div class=abs style="left:0;top:300px;width:200px;height:60px;cursor:grab"></div>
<div id=host class=abs style="left:300px;top:300px;width:200px;height:60px"></div>
<p class=abs style="left:600px;top:0;width:400px;margin:0">Plain text paragraph here</p>
<div class=abs style="left:600px;top:400px;width:300px;height:100px"></div>
<a class=abs href="#under" style="left:1000px;top:0;display:block;width:200px;height:50px">under</a>
<div class=abs style="left:1000px;top:0;width:200px;height:50px;pointer-events:none;cursor:wait"></div>
<iframe class=abs src="${crossOrigin}/inner" style="left:0;top:500px;width:400px;height:200px;border:0"></iframe>
<script>
let moves = 0, clicks = 0;
addEventListener("mousemove", () => moves++);
addEventListener("keydown", (event) => {
  if (event.key === "j") report("j");
  if (event.key === "Shift") report("shift-down");
});
addEventListener("keyup", (event) => {
  if (event.key === "Shift") report("shift-up");
});
const report = (s) => history.replaceState(null, "", "#" + encodeURIComponent(s));
b.addEventListener("mousedown", () => report("held"));
b.addEventListener("click", (e) => {
  clicks++;
  report("c" + clicks + " m" + moves + " s" + (e.shiftKey ? 1 : 0));
});
i.addEventListener("input", () => report("v:" + i.value));
host.attachShadow({ mode: "open" }).innerHTML =
  '<a href="#s" style="display:block;height:60px">shadow</a>';
</script>`;

let inner: Awaited<ReturnType<typeof startFixtureServer>>;
let fx: Awaited<ReturnType<typeof startFixtureServer>>;
function inputDaemon() {
  const stateDir = mkdtempSync(join(tmpdir(), "cbd-input-"));
  let daemon: TestDaemon | undefined;
  let browser: Awaited<ReturnType<typeof launchChromium>> | undefined;
  return {
    stateDir,
    get daemon() {
      if (daemon === undefined) throw new Error("The test daemon has not started");
      return daemon;
    },
    get browser() {
      if (browser === undefined) throw new Error("The test browser has not started");
      return browser;
    },
    async start(start = startTestDaemon) {
      daemon = await start({
        stateDir,
        launch: async (plan, hooks) => {
          browser = await launchChromium(plan, hooks);
          return browser;
        },
      });
    },
    async stop() {
      const active = daemon;
      daemon = undefined;
      browser = undefined;
      try {
        await active?.stop();
      } finally {
        removeDir(stateDir);
      }
    },
  };
}
let fixture: ReturnType<typeof inputDaemon> | undefined;
const daemon = () => {
  if (fixture === undefined) throw new Error("The test does not own a daemon");
  return fixture.daemon;
};
const browserContext = () => {
  if (fixture === undefined) throw new Error("The test does not own a browser");
  return fixture.browser;
};
let holdNext: ((res: ServerResponse) => void) | undefined;
let heldResponse: ServerResponse | undefined;
const gates: (() => void)[] = [];
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  gates.push(release);
  return { promise, release };
}

const isFrame = (m: ViewerMsg): m is TestFrame => m.t === "frame";
const staleInput = (m: ViewerMsg) => m.t === "input-result" && m.status === "dropped";

function delayAttachment() {
  const started = gate();
  const finish = gate();
  const context = browserContext();
  const open = context.newCDPSession.bind(context);
  vi.spyOn(context, "newCDPSession").mockImplementationOnce(async (page) => {
    started.release();
    await finish.promise;
    return open(page);
  });
  return { started: started.promise, release: finish.release };
}
/** Resolves with the next /held response once its request arrived. */
const held = () =>
  new Promise<ServerResponse>((r) => {
    holdNext = r;
  });

beforeAll(async () => {
  // another port is another origin: the frame is cross-origin to the page
  inner = await startFixtureServer({ "/inner": INNER });
  fx = await startFixtureServer({
    "/input": page(inner.url),
    "/other": "<title>other</title>",
    "/early-cursor": `<!doctype html><a href="#link" style="display:block;width:200px;height:100px">Link</a>
<script>addEventListener("mousemove", (event) => history.replaceState(null, "", "#x" + event.clientX));</script>`,
    // answered when the test releases it: a navigation provably in flight
    "/held": (_req, res) => {
      const h = holdNext;
      holdNext = undefined;
      if (h) {
        heldResponse = res;
        h(res);
      } else res.writeHead(503).end("No test is waiting for this request");
    },
    // a page that breaks every builtin the main world offers a probe
    "/hostile": `<!doctype html><a href="#h" style="display:block;width:300px;height:80px">link</a>
<script>
Object.defineProperty(Object.prototype, "then", { value() {}, configurable: true });
window.getComputedStyle = () => ({ cursor: "wait" });
document.elementFromPoint = () => null;
Array.from = () => [];
</script>`,
  });
});

beforeEach(async () => {
  fixture = inputDaemon();
  await fixture.start();
});

afterEach(async () => {
  for (const release of gates.splice(0)) release();
  if (heldResponse && !heldResponse.writableEnded) heldResponse.end();
  heldResponse = undefined;
  holdNext = undefined;
  const active = fixture;
  fixture = undefined;
  try {
    await active?.stop();
  } finally {
    vi.restoreAllMocks();
  }
});

afterAll(async () => {
  await fx?.close();
  await inner?.close();
});

async function viewerOn(path: string) {
  const opened = await request(daemon().socketPath, { op: "navigate", url: `${fx.url}${path}` });
  if (!opened.ok) throw new Error(opened.message);
  const v = await openViewer(daemon().socketPath, { maxWidth: 640, maxHeight: 400 });
  // State arrives before the viewer has attached its page session. The first frame confirms
  // attachment, so input that expects a cursor reply cannot race the resolver's setup.
  await v.next((m) => m.t === "frame");
  return v;
}

async function takeOver(v: Awaited<ReturnType<typeof viewerOn>>) {
  const taken = v.after((m) => isState(m) && m.control === "user");
  v.send({ t: "takeover" });
  await taken;
}

const click = (v: Awaited<ReturnType<typeof viewerOn>>, x: number, y: number) => {
  v.send({ t: "mouse", kind: "down", x, y, button: "left" });
  v.send({ t: "mouse", kind: "up", x, y, button: "left" });
};

describe("browser daemon viewer input", () => {
  it("drops every input of a viewer in the watch state", async () => {
    const v = await viewerOn("/input");
    // the agent holds control: none of this may reach the page
    click(v, 100, 50);
    v.send({ t: "mouse", kind: "wheel", x: 100, y: 50, dx: 0, dy: 300 });
    click(v, 150, 215);
    v.send({ t: "key", kind: "char", key: "x", text: "x" });
    v.send({ t: "key", kind: "down", key: "z" });
    v.send({ t: "nav", url: `${fx.url}/other` });
    v.send({ t: "tab", action: "open" });
    // in order on one stream: after the takeover the same inputs act once
    await takeOver(v);
    click(v, 100, 50);
    const clicked = (await v.after(reported("c"))) as State;
    expect(fragment(clicked)).toMatch(/^c1 /);
    click(v, 150, 215);
    v.send({ t: "key", kind: "char", key: "y", text: "y" });
    const typed = (await v.after(reported("v:"))) as State;
    expect(fragment(typed)).toBe("v:y");
    expect(typed.tabs).toHaveLength(1);
    expect(activeUrl(typed).startsWith(`${fx.url}/input`)).toBe(true);
    v.send({ t: "handback" });
    await v.close();
  });

  it("reports old takeover events received after handback as dropped", async () => {
    const v = await viewerOn("/input");
    const frame = await v.next(isFrame);
    await takeOver(v);
    const old = await v.next((m) => isState(m) && m.control === "user");
    if (!isState(old)) throw new Error("Missing takeover state");
    const back = v.after((m) => isState(m) && m.control === "agent");
    v.send({ t: "handback" });
    await back;

    const start = v.messages.length;
    const target = { frameSeq: frame.seq, controlEpoch: old.controlEpoch };
    v.send({ t: "mouse", kind: "move", x: 25, y: 25, ...target });
    v.send({ t: "mouse", kind: "down", x: 100, y: 40, ...target });
    v.send({ t: "key", kind: "down", key: "j", ...target });
    // A takeover on the same stream is an ordering barrier for the three received messages.
    await takeOver(v);
    expect(v.messages.slice(start).filter((m) => m.t === "input-result")).toEqual([
      { t: "input-result", input: "mouse", kind: "move", status: "dropped" },
      { t: "input-result", input: "mouse", kind: "down", status: "dropped" },
      { t: "input-result", input: "key", kind: "down", status: "dropped" },
    ]);
    expect(v.messages.some((m) => isState(m) && /#(?:j|held)$/.test(activeUrl(m)))).toBe(false);
    await v.close();
  });

  it("drops input still queued when control returns to the agent", async () => {
    const v = await viewerOn("/input");
    await takeOver(v);
    // the person's navigation is in flight (its answer held), the click queued behind it
    const arrived = held();
    v.send({ t: "nav", url: `${fx.url}/held` });
    const res = await arrived;
    click(v, 100, 50);
    const back = v.after((m) => isState(m) && m.control === "agent");
    v.send({ t: "handback" });
    await back;
    // the navigation finishes (input already running goes on); the click's turn comes after it
    res.writeHead(200, { "content-type": "text/html" }).end(page(inner.url));
    const loaded = await request(daemon().socketPath, {
      op: "wait",
      text: "Press",
      timeoutMs: 5000,
    });
    expect(loaded.ok).toBe(true);
    const snap = await request(daemon().socketPath, { op: "snapshot" });
    if (!snap.ok) throw new Error(snap.message);
    expect(snap.page?.url).toBe(`${fx.url}/held`);
    await v.close();
  });

  it("drops another viewer's queued input when one hands back, and after handoff_clear", async () => {
    for (const how of ["viewer", "handoff"] as const) {
      const v1 = await viewerOn("/input");
      const v2 = await openViewer(daemon().socketPath, { maxWidth: 640, maxHeight: 400 });
      await v2.next(isFrame);
      await takeOver(v1);
      await v2.next((m) => isState(m) && m.control === "user");
      // the second panel's navigation is in flight, its click queued behind it
      const arrived = held();
      v2.send({ t: "nav", url: `${fx.url}/held` });
      const res = await arrived;
      click(v2, 100, 50);
      const back = v2.after((m) => isState(m) && m.control === "agent");
      if (how === "viewer") v1.send({ t: "handback" });
      else {
        await request(daemon().socketPath, {
          op: "handoff_notice",
          callId: "h1",
          message: "sign in",
        });
        await request(daemon().socketPath, { op: "handoff_clear", callId: "h1", handback: true });
      }
      await back;
      res.writeHead(200, { "content-type": "text/html" }).end(page(inner.url));
      expect(
        (await request(daemon().socketPath, { op: "wait", text: "Press", timeoutMs: 5000 })).ok,
      ).toBe(true);
      const snap = await request(daemon().socketPath, { op: "snapshot" });
      if (!snap.ok) throw new Error(snap.message);
      expect(snap.page?.url, how).toBe(`${fx.url}/held`);
      await v1.close();
      await v2.close();
    }
  });

  it("releases keys the person still holds when control returns to the agent or the viewer ends", async () => {
    for (const end of ["handback", "close"] as const) {
      const v = await viewerOn("/input");
      await takeOver(v);
      // Observe the page's key event before surrendering control. Cursor replies are best-effort.
      const pressed = v.after(reported("shift-down"));
      v.send({ t: "key", kind: "down", key: "Shift" });
      await pressed;
      const watch =
        end === "handback"
          ? v
          : await openViewer(daemon().socketPath, { maxWidth: 640, maxHeight: 400 });
      const released = watch.after(reported("shift-up"));
      if (end === "handback") {
        const back = v.after((m) => isState(m) && m.control === "agent");
        v.send({ t: "handback" });
        await back;
      } else {
        await v.close();
        // the grace period would hand back after a minute; the agent's tools need it now
        await watch.next(isState);
        const back = watch.after((m) => isState(m) && m.control === "agent");
        watch.send({ t: "handback" });
        await back;
      }
      await released;
      // the agent's click is a plain click, not a Shift-click (a new window)
      const r = await request(daemon().socketPath, { op: "click_at", x: 100, y: 50 });
      expect(r.ok).toBe(true);
      expect(r.ok && decodeURIComponent(new URL(r.page?.url ?? "").hash)).toMatch(/ s0$/);
      await watch.close();
    }
  });

  it("a button held at hand back is released off the element: no click for the agent", async () => {
    // a page of its own: no fragment left over from an earlier test's click
    const v = await viewerOn("/input?held-button");
    await takeOver(v);
    const page = browserContext()
      .pages()
      .find((p) => p.url().endsWith("/input?held-button"));
    if (!page) throw new Error("Missing input page");
    const released = gate();
    const up = page.mouse.up.bind(page.mouse);
    vi.spyOn(page.mouse, "up").mockImplementationOnce(async (opts) => {
      await up(opts);
      released.release();
    });
    const pressed = v.after(reported("held"));
    v.send({ t: "mouse", kind: "down", x: 100, y: 50, button: "left" });
    await pressed;
    const back = v.after((m) => isState(m) && m.control === "agent");
    v.send({ t: "handback" });
    await back;
    await released.promise;
    // The observed press never became a click.
    const snap = await request(daemon().socketPath, { op: "snapshot" });
    if (!snap.ok) throw new Error(snap.message);
    expect(snap.page?.url).toBe(`${fx.url}/input?held-button#held`);
    await v.close();
  });

  it("a key held on one tab is released on that tab, not the one active at hand back", async () => {
    const v = await viewerOn("/input");
    await takeOver(v);
    const first = (await v.next(isState)).tabs.find((t) => t.active)?.id ?? "";
    v.send({ t: "key", kind: "down", key: "Shift" });
    // the person opens another tab while holding Shift, then hands back
    const opened = v.after((m) => isState(m) && m.tabs.length === 2);
    v.send({ t: "tab", action: "open" });
    await opened;
    const back = v.after((m) => isState(m) && m.control === "agent");
    v.send({ t: "handback" });
    await back;
    expect(
      (await request(daemon().socketPath, { op: "tabs", action: "switch", tabId: first })).ok,
    ).toBe(true);
    const r = await request(daemon().socketPath, { op: "click_at", x: 100, y: 50 });
    expect(r.ok && decodeURIComponent(new URL(r.page?.url ?? "").hash)).toMatch(/ s0$/);
    const list = await request(daemon().socketPath, { op: "tabs", action: "list" });
    for (const line of (list.ok ? (list.text ?? "") : "").split("\n")) {
      const id = line.split(/[: ]/)[0] ?? "";
      if (id !== "" && id !== first)
        await request(daemon().socketPath, { op: "tabs", action: "close", tabId: id });
    }
    await v.close();
  });

  it("resolves the cursor without the page's code: a page breaking its builtins changes nothing", async () => {
    const v = await viewerOn("/hostile");
    await takeOver(v);
    const got = v.after((m) => m.t === "cursor");
    v.send({ t: "mouse", kind: "move", x: 100, y: 40 });
    expect(await got).toEqual({ t: "cursor", cursor: "pointer" });
    v.send({ t: "handback" });
    await v.close();
  });

  it("coalesces mouse moves: a burst of moves does not hold back the click after it", async () => {
    const v = await viewerOn("/input");
    await takeOver(v);
    for (let i = 0; i < 100; i++)
      v.send({ t: "mouse", kind: "move", x: 10 + (i % 150), y: 20 + (i % 50) });
    click(v, 100, 50);
    const st = (await v.after(reported("c"))) as State;
    const moves = Number(/m(\d+)/.exec(fragment(st))?.[1]);
    // the page saw a handful of moves, not 100 (each costs Chromium a frame, about 16 ms)
    expect(moves).toBeLessThan(10);
    v.send({ t: "handback" });
    await v.close();
  });

  it("answers the page's cursor under the pointer after a move, only when it changed", async () => {
    const v = await viewerOn("/input");
    await takeOver(v);
    const expectCursor = async (x: number, y: number, cursor: string) => {
      const got = v.after((m) => m.t === "cursor");
      v.send({ t: "mouse", kind: "move", x, y });
      expect(await got).toEqual({ t: "cursor", cursor });
    };
    await expectCursor(400, 25, "pointer"); // a link
    await expectCursor(150, 215, "text"); // a text field
    await expectCursor(100, 330, "grab"); // cursor: grab
    await expectCursor(400, 330, "pointer"); // a link in an open shadow root
    await expectCursor(620, 10, "text"); // text
    // a pointer-events: none overlay over a link: Chromium shows the link's cursor
    await expectCursor(1050, 25, "pointer");
    await expectCursor(700, 450, "default"); // nothing
    await expectCursor(100, 600, "pointer"); // a link in a cross-origin frame
    v.send({ t: "handback" });
    await v.close();
  });

  it("rejects clicks and keys for the old frame during a real tab switch", async () => {
    const old = await request(daemon().socketPath, { op: "navigate", url: `${fx.url}/input?old` });
    const next = await request(daemon().socketPath, {
      op: "tabs",
      action: "open",
      url: `${fx.url}/input?new`,
    });
    if (!old.ok || !next.ok || !old.page || !next.page) throw new Error("Could not open both tabs");
    const oldId = old.page.tabId;
    const newId = next.page.tabId;
    await request(daemon().socketPath, { op: "tabs", action: "switch", tabId: oldId });
    const v = await openViewer(daemon().socketPath, { maxWidth: 640, maxHeight: 400 });
    const first = await v.next(isFrame);
    await takeOver(v);
    const epoch = (await v.next((m) => isState(m) && m.control === "user")) as State;
    const attachment = delayAttachment();
    const switched = v.after((m) => isState(m) && m.shown === newId);
    v.send({ t: "tab", action: "switch", tabId: newId });
    await switched;
    await attachment.started;
    const target = { frameSeq: first.seq, controlEpoch: epoch.controlEpoch };
    for (const input of [
      { t: "mouse", kind: "down", x: 100, y: 40 },
      { t: "mouse", kind: "up", x: 100, y: 40 },
      { t: "key", kind: "down", key: "j" },
    ] as const) {
      const rejected = v.after(staleInput);
      v.send({ ...input, ...target });
      await rejected;
    }
    const frame = v.after(isFrame);
    attachment.release();
    await frame;
    const pageB = browserContext()
      .pages()
      .find((p) => p.url().endsWith("/input?new"));
    if (!pageB) throw new Error("Missing new page");
    const mouseUp = vi.spyOn(pageB.mouse, "up");
    const keyUp = vi.spyOn(pageB.keyboard, "up");
    const mouseMove = vi.spyOn(pageB.mouse, "move");
    for (const input of [
      { t: "mouse", kind: "up", x: 100, y: 40 },
      { t: "key", kind: "up", key: "j" },
    ] as const) {
      const rejected = v.after(staleInput);
      v.send(input);
      await rejected;
    }
    expect(mouseUp).not.toHaveBeenCalled();
    expect(keyUp).not.toHaveBeenCalled();
    expect(mouseMove).not.toHaveBeenCalled();
    const staleAfterAttachment = v.after(staleInput);
    v.send({ t: "key", kind: "down", key: "j", ...target });
    await staleAfterAttachment;
    expect(v.messages.some((m) => isState(m) && /#(?:j|c|held)/.test(activeUrl(m)))).toBe(false);
    const clicked = v.after(reported("c1"));
    click(v, 100, 40);
    await clicked;
    await v.close();
  });

  it("keeps the position when a same-page resize replaces the resolver mid-lookup", async () => {
    const v = await viewerOn("/early-cursor");
    await takeOver(v);
    const started = gate();
    const finish = gate();
    const at = vi.spyOn(CursorResolver.prototype, "at").mockImplementationOnce(async () => {
      started.release();
      await finish.promise;
      return "grab";
    });
    v.send({ t: "mouse", kind: "move", x: 100, y: 40 });
    await started.promise;
    const cursor = v.after((m) => m.t === "cursor");
    v.send({ t: "resize", maxWidth: 500, maxHeight: 400 });
    expect(await cursor).toEqual({ t: "cursor", cursor: "pointer" });
    expect(at.mock.calls).toEqual([
      [100, 40],
      [100, 40],
    ]);
    finish.release();
    await v.close();
  });

  it("discards a cursor result that completes after handback and takeover on the same page", async () => {
    const v = await viewerOn("/early-cursor");
    await takeOver(v);
    const first = await v.next(isFrame);
    const oldControl = (await v.next((m) => isState(m) && m.control === "user")) as State;
    const started = gate();
    const finish = gate();
    const at = vi.spyOn(CursorResolver.prototype, "at").mockImplementationOnce(async () => {
      started.release();
      await finish.promise;
      return "grab";
    });
    v.send({ t: "mouse", kind: "move", x: 400, y: 40 });
    await started.promise;
    const handedBack = v.after((m) => isState(m) && m.control === "agent");
    v.send({ t: "handback" });
    await handedBack;
    await takeOver(v);

    // Cross a stream round trip without queuing a replacement cursor position.
    finish.release();
    const rejected = v.after(staleInput);
    v.send({
      t: "key",
      kind: "down",
      key: "j",
      frameSeq: first.seq,
      controlEpoch: oldControl.controlEpoch,
    });
    await rejected;
    expect(v.messages.some((m) => m.t === "cursor")).toBe(false);

    const cursor = v.after((m) => m.t === "cursor");
    v.send({ t: "mouse", kind: "move", x: 100, y: 40 });
    expect(await cursor).toEqual({ t: "cursor", cursor: "pointer" });
    expect(at.mock.calls).toEqual([
      [400, 40],
      [100, 40],
    ]);
    await v.close();
  });

  it.each(["move", "down"] as const)(
    "does not continue an awaited mouse %s from the previous takeover",
    async (kind) => {
      const v = await viewerOn("/input");
      await takeOver(v);
      const active = browserContext()
        .pages()
        .find((p) => p.url().endsWith("/input"));
      if (!active) throw new Error("Missing input page");
      const started = gate();
      const finish = gate();
      const move = active.mouse.move.bind(active.mouse);
      vi.spyOn(active.mouse, "move").mockImplementationOnce(async (x, y) => {
        await move(x, y);
        started.release();
        await finish.promise;
      });
      const down = vi.spyOn(active.mouse, "down");
      const at = vi.spyOn(CursorResolver.prototype, "at");
      v.send({ t: "mouse", kind, x: 120, y: 40 });
      await started.promise;
      const handedBack = v.after((m) => isState(m) && m.control === "agent");
      v.send({ t: "handback" });
      await handedBack;
      await takeOver(v);
      finish.release();
      const clicked = v.after(reported("c1"));
      click(v, 100, 40);
      await clicked;
      expect(down).toHaveBeenCalledTimes(1);
      expect(at.mock.calls).not.toContainEqual([120, 40]);
      await v.close();
    },
  );

  it.each(["up", "wheel"] as const)(
    "reports a dispatched mouse %s and a dropped queued key when control changes",
    async (kind) => {
      const v = await viewerOn("/input");
      await takeOver(v);
      const page = browserContext()
        .pages()
        .find((p) => p.url().endsWith("/input"));
      if (!page) throw new Error("Missing input page");
      if (kind === "up") {
        const pressed = v.after(reported("held"));
        v.send({ t: "mouse", kind: "down", x: 100, y: 40 });
        await pressed;
      }
      const started = gate();
      const finish = gate();
      if (kind === "up") {
        const up = page.mouse.up.bind(page.mouse);
        vi.spyOn(page.mouse, "up").mockImplementationOnce(async (opts) => {
          await up(opts);
          started.release();
          await finish.promise;
        });
      } else {
        const wheel = page.mouse.wheel.bind(page.mouse);
        vi.spyOn(page.mouse, "wheel").mockImplementationOnce(async (dx, dy) => {
          await wheel(dx, dy);
          started.release();
          await finish.promise;
        });
      }
      const dispatched = v.after(
        (m) => m.t === "input-result" && m.input === "mouse" && m.kind === kind,
      );
      v.send({ t: "mouse", kind, x: 100, y: 40, dy: 150 });
      await started.promise;
      const dropped = v.after((m) => m.t === "input-result" && m.input === "key");
      v.send({ t: "key", kind: "down", key: "j" });
      const back = v.after((m) => isState(m) && m.control === "agent");
      v.send({ t: "handback" });
      await back;
      await takeOver(v);
      finish.release();
      expect(await dispatched).toMatchObject({ status: "dispatched" });
      expect(await dropped).toMatchObject({ status: "dropped" });
      expect(page.url()).not.toMatch(/#j$/);
      await v.close();
    },
  );

  it("removes the fixture directory after failed startup and failed stop", async () => {
    const beforeStart = inputDaemon();
    const launch = gate();
    const pending = beforeStart.start((opts) =>
      startTestDaemon({
        ...opts,
        launch: async () => {
          await launch.promise;
          throw new Error("startup failed");
        },
      }),
    );
    const failure = expect(pending).rejects.toThrow("startup failed");
    const socket = join(beforeStart.stateDir, "sock");
    try {
      // The real daemon must have started listening before Chromium fails its ready promise.
      await vi.waitFor(() => expect(existsSync(socket)).toBe(true));
      launch.release();
      await failure;
      expect(existsSync(socket)).toBe(false);
    } finally {
      launch.release();
      await beforeStart.stop();
    }
    expect(existsSync(beforeStart.stateDir)).toBe(false);

    const afterStart = inputDaemon();
    const original = fixture?.daemon;
    if (!original) throw new Error("Missing test daemon");
    await afterStart.start(async () => ({
      ...original,
      stop: async () => {
        throw new Error("stop failed");
      },
    }));
    await expect(afterStart.stop()).rejects.toThrow("stop failed");
    expect(existsSync(afterStart.stateDir)).toBe(false);
    expect(() => afterStart.daemon).toThrow("has not started");
  });

  it("pings a new viewer at once (the pacing's path round trip)", async () => {
    const v = await openViewer(daemon().socketPath, { maxWidth: 640, maxHeight: 400 });
    expect(await v.next((m) => m.t === "ping")).toMatchObject({ t: "ping", id: 1 });
    await v.close();
  });
});
