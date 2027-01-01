/** Public, data-free shell shared by the org page and conversation panel. */
export function boardHtml(surface: "org" | "conversation"): string {
  const padding = surface === "conversation" ? "12px 16px 16px" : "2px 2px 8px";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Board</title>
<style>
  :root { color-scheme: light dark; scroll-padding-block: 6px; }
  :root[data-theme=light] { color-scheme: light; }
  :root[data-theme=dark] { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; color: var(--cb-ink, CanvasText); background: var(--cb-bg, Canvas);
    font: 13px/20px var(--cb-font-prose, system-ui, sans-serif); padding: ${padding};
  }
  [hidden] { display: none!important; }
  button, input { font: inherit; color: inherit; min-width: 0; scroll-margin-block: 6px; }
  button {
    background: none; border: 0; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; padding: 0 9px; gap: 5px; height: 28px; border-radius: 6px; position: relative;
  }
  button:focus-visible, input:focus-visible { outline: 2px solid var(--cb-accent, Highlight); outline-offset: 1px; }
  button svg, h2 svg { width: 16px; height: 16px; flex: none; }
  button[aria-expanded=true], button:hover { background: var(--cb-hover); color: var(--cb-ink, CanvasText); }
  button.primary { background: var(--cb-ink, CanvasText); color: var(--cb-bg, Canvas); font-weight: 550; }
  button.primary:hover { opacity: .86; }
  #summary, form, header, h2, #progress { display: flex; align-items: center; }
  #summary { justify-content: space-between; gap: 6px; margin: 0 1px 13px; }
  #progress { gap: 8px; min-width: 0; font-size: 12px; color: var(--cb-muted, GrayText); font-variant-numeric: tabular-nums; }
  #progress i { width: clamp(38px, 9vw, 100px); height: 5px; background: var(--cb-selected); overflow: hidden; border-radius: 5px; }
  #progress i:before { content: ''; display: block; background: var(--cb-ok); height: 100%; width: var(--done, 0%); border-radius: 5px; }
  [role=status]:not([data-tone]) {
    position: absolute; width: 1px; height: 1px;
    overflow: hidden; clip-path: inset(50%); margin: 0; color: var(--cb-muted, GrayText); font-size: 12px;
  }
  [role=status][data-tone] { margin: 0 1px 8px; color: var(--cb-muted, GrayText); font-size: 12px; }
  [role=status][data-tone=warn] { color: var(--cb-warn, CanvasText); }
  #columns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-items: start; }
  section { min-width: 0; padding: 0 8px 8px; background: var(--cb-panel); border-radius: 10px; }
  header { height: 40px; gap: 8px; padding: 0 4px; }
  h2 { margin: 0; gap: 7px; font-size: 13px; font-weight: 600; line-height: 20px; }
  h2 svg, .moves svg { color: var(--cb-muted, GrayText); }
  [data-status=doing] h2 svg, .doing svg { color: var(--cb-accent, Highlight); }
  [data-status=done] h2 svg, .done svg { color: var(--cb-ok); }
  header span { color: var(--cb-muted, GrayText); font-size: 12px; font-variant-numeric: tabular-nums; }
  article {
    background: var(--cb-bg, Canvas); border: 1px solid var(--cb-line-card); border-radius: 7px;
    box-shadow: 0 1px 2px var(--cb-line-soft); padding: 11px 8px 11px 11px; position: relative;
  }
  [data-theme=dark] article { background: var(--cb-raised); }
  article + article { margin-top: 7px; }
  article p { margin: 0; padding-right: 32px; overflow-wrap: anywhere; line-height: 21px; text-wrap: pretty; }
  article:focus-within { border-color: var(--cb-line-strong); }
  .more { position: absolute; top: 7px; right: 5px; color: var(--cb-muted, GrayText); width: 28px; padding: 0; }
  .moves { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 9px; border-top: 1px solid var(--cb-line); padding-top: 7px; }
  .moves button { font-size: 12px; padding: 0 6px; }
  section > p {
    color: var(--cb-muted, GrayText); font-size: 12px; text-align: center;
    margin: 0; padding: 13px 0; border: 1px dashed var(--cb-line); border-radius: 7px;
  }
  form { gap: 8px; margin: 0 1px 14px; }
  #new label { display: flex; flex: 1; min-width: 0; align-items: center; }
  input {
    border: 1px solid var(--cb-line-strong); background: var(--cb-field); border-radius: 6px;
    padding: 0 8px; height: 32px; flex: 1;
  }
  input:focus-visible { box-shadow: 0 0 0 3px var(--cb-focus-ring); outline: none; border-color: var(--cb-accent, Highlight); }
  @media (max-width: 620px) {
    #columns { grid-template-columns: 1fr; gap: 10px; }
    #summary { margin-bottom: 10px; }
  }
  @media (pointer: coarse) {
    button:after { content: ''; position: absolute; inset: -8px 0; }
    .more { width: 32px; top: 8px; right: 6px; }
    .more:after { inset: -8px -6px; }
    .moves { gap: 16px 6px; padding: 10px 0 1px; }
    #summary, form { min-height: 44px; margin-bottom: 6px; }
    article { padding-block: 12px; }
    #new label { min-height: 44px; }
    input { font-size: 16px; }
  }
</style>
</head>
<body>
<main id="app" aria-busy="true">
  <p id="connection" role="status"></p>
  <p id="read" role="status"></p>
  <p id="status" role="status"></p>
  <div id="summary" hidden>
    <div id="progress"><i aria-hidden="true"></i><span id="count"></span></div>
    <button type="button" class="primary" id="create" aria-expanded="false" aria-controls="new"></button>
  </div>
  <form id="new" hidden>
    <label for="title"><input id="title" name="title" maxlength="200" required></label>
    <button class="primary" type="submit" id="add"></button>
    <button type="button" id="cancel"></button>
  </form>
  <div id="columns"></div>
</main>
<script src="board.js"></script>
</body>
</html>
`;
}

/** Served as board.js inside the sandboxed iframe. */
export const BOARD_JS = `(function () {
  "use strict";
  var PROTOCOL = "capybara-embed/1";
  var STATUSES = ["todo", "doing", "done"];
  var TEXT = {
    en: {
      todo: "To do", doing: "In progress", done: "Done",
      create: "Add card", add: "Add", cancel: "Cancel",
      change: "Change status, ", moved: "Moved to ", saveFailed: "Could not save changes",
      title: "New card title",
      empty: "No cards", move: "Move to", live: "Live",
      lost: "Reconnecting...", failed: "Could not load cards", added: "Card added", loading: "Loading..."
    },
    zh: {
      todo: "待办", doing: "进行中", done: "已完成",
      create: "添加卡片", add: "添加", cancel: "取消",
      change: "更改状态，", moved: "已移至", saveFailed: "保存更改失败",
      title: "新卡片标题",
      empty: "没有卡片", move: "移到", live: "实时", lost: "正在重连...",
      failed: "读取卡片失败", added: "已添加卡片", loading: "加载中..."
    }
  };
  var token = null;
  var locale = "en";
  var started = false;

  function t(key) { return (TEXT[locale] || TEXT.en)[key]; }
  function $(id) { return document.getElementById(id); }
  function post(msg) { msg.protocol = PROTOCOL; window.parent.postMessage(msg, "*"); }
  function setStatus(id, text, tone) {
    var el = $(id);
    el.textContent = text;
    if (tone) el.setAttribute("data-tone", tone); else el.removeAttribute("data-tone");
  }

  function applyTokens(tokens, theme) {
    var root = document.documentElement;
    if (theme === "dark" || theme === "light") root.setAttribute("data-theme", theme);
    if (!tokens || typeof tokens !== "object") return;
    Object.keys(tokens).forEach(function (name) {
      var value = tokens[name];
      if (name.indexOf("--cb-") === 0 && typeof value === "string" && value.length <= 200) {
        root.style.setProperty(name, value);
      }
    });
  }

  function api(path, method, body) {
    var headers = { authorization: "Bearer " + token };
    var init = { method: method || "GET", headers: headers, credentials: "omit" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    });
  }

  var scrolledAway = null;
  function trackScroll() {
    var el = document.activeElement;
    if (!el || !el.matches("input, button")) return;
    var rect = el.getBoundingClientRect();
    scrolledAway = rect.bottom <= 0 || rect.top >= window.innerHeight ? el : null;
  }

  function keepFocusVisible() {
    var el = document.activeElement;
    if (!el || el === scrolledAway || !el.matches("input:focus-visible, button:focus-visible")) return;
    var rect = el.getBoundingClientRect();
    if (rect.top < 4 || rect.bottom > window.innerHeight - 4) {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function resize() {
    // The root scroll height cannot shrink below the previous iframe height.
    var height = Math.ceil(document.body.getBoundingClientRect().height);
    // The bridge rejects values above 10000 before applying the host layout limit.
    post({ type: "resize", height: Math.min(height, 10000) });
    keepFocusVisible();
  }

  function icon(k) {
    const paths = {
      todo: '<circle cx="8" cy="8" r="5.8" stroke-dasharray="2.3 2.25"/>',
      doing: '<circle cx="8" cy="8" r="5.8"/><path d="M8 4a4 4 0 0 1 0 8Z" stroke="none" fill="currentColor"/>',
      done: '<circle cx="8" cy="8" r="6.6" stroke="none" fill="currentColor"/><path d="m5 8 2 2 4-4" stroke="var(--cb-bg)"/>',
      plus: '<path d="M8 2.8v10.4M2.8 8h10.4"/>',
      more: '<path stroke-width="2.4" d="M3 8h.01M8 8h.01M13 8h.01"/>'
    };
    return '<svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.45">'+paths[k]+'</svg>';
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // Only the fixed SVG paths above are markup. Titles are always text.
  function withIcon(node, name, label) {
    node.innerHTML = icon(name);
    if (label) node.append(label);
    return node;
  }

  function closeActions(focus) {
    const button = document.querySelector('.more[aria-expanded="true"]');
    if (!button) return;
    button.setAttribute("aria-expanded", "false");
    button.nextElementSibling.hidden = true;
    if (focus) button.focus();
  }

  const moving = new Set();
  async function move(card, to) {
    if (moving.has(card.id)) return;
    moving.add(card.id);
    try {
      await api("cards/" + encodeURIComponent(card.id), "POST", { status: to });
      setStatus("status", t("moved") + t(to));
      await load();
    } catch {
      setStatus("status", t("saveFailed"), "warn");
    } finally {
      moving.delete(card.id);
    }
  }

  function renderCard(card, openId) {
    const article = element("article");
    article.setAttribute("aria-label", card.title);
    const more = withIcon(element("button", "more"), "more");
    more.setAttribute("aria-label", t("change") + card.title);
    more.dataset.id = card.id;
    const moves = element("div", "moves");
    moves.hidden = card.id !== openId;
    more.setAttribute("aria-expanded", String(!moves.hidden));
    more.onclick = function () {
      const opening = moves.hidden;
      closeActions(false);
      if (!opening) return;
      moves.hidden = false;
      more.setAttribute("aria-expanded", "true");
      moves.scrollIntoView?.({ block: "nearest" });
    };
    for (const to of STATUSES) {
      if (to === card.status) continue;
      const action = withIcon(element("button", to), to, t(to));
      action.setAttribute("aria-label", t("move") + " " + t(to));
      action.onclick = function () {
        // Some browsers do not focus buttons on pointer activation.
        action.focus({ preventScroll: true });
        move(card, to);
      };
      moves.append(action);
    }
    article.append(element("p", "", card.title), more, moves);
    return article;
  }

  function render(cards) {
    const columns = $("columns");
    const active = document.activeElement;
    const keepScroll = active === scrolledAway;
    const focused = active.closest("article")?.querySelector(".more");
    const open = document.querySelector('.more[aria-expanded="true"]');
    const previous = open?.closest("section").dataset.status;
    const done = cards.filter(card => card.status === "done").length;
    $("progress").style.setProperty("--done", (cards.length ? 100 * done / cards.length : 0) + "%");
    $("count").textContent = t("done") + " " + done + " / " + cards.length;
    columns.replaceChildren();
    for (const status of STATUSES) {
      const section = element("section");
      section.dataset.status = status;
      section.setAttribute("aria-label", t(status));
      const header = element("header");
      const mine = cards.filter(card => card.status === status);
      header.append(withIcon(element("h2"), status, t(status)), element("span", "", String(mine.length)));
      section.append(header);
      if (!mine.length) section.append(element("p", "", t("empty")));
      for (const card of mine) {
        section.append(renderCard(card, previous === status ? open.dataset.id : null));
      }
      columns.append(section);
    }
    // A cards event may arrive before the POST resolves. Restore by identity, not list index.
    if (focused) {
      const more = Array.from(columns.querySelectorAll(".more")).find(b => b.dataset.id === focused.dataset.id);
      const actions = more?.nextElementSibling;
      const target = actions && !actions.hidden ? actions.querySelector("." + active.className) : null;
      const next = target || more || $("create");
      next.focus({ preventScroll: keepScroll });
      if (keepScroll) scrolledAway = next;
    }
    resize();
  }

  let revision = 0;
  async function load() {
    const request = ++revision;
    try {
      const data = await api("cards");
      if (request !== revision) return;
      render(data.cards);
      setStatus("read", "");
    } catch {
      if (request === revision) setStatus("read", t("failed"), "warn");
    } finally {
      if (request === revision) $("app").setAttribute("aria-busy", "false");
    }
  }

  // SSE uses fetch so the stream can carry the same Bearer token as the data routes.
  function listen() {
    fetch("events", { headers: { authorization: "Bearer " + token }, credentials: "omit" }).then(function (res) {
      if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buf = "";
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return;
          buf += decoder.decode(r.value, { stream: true });
          var i;
          while ((i = buf.indexOf("\\n\\n")) >= 0) {
            var block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            var event = "";
            block.split("\\n").forEach(function (line) {
              if (line.indexOf("event:") === 0) event = line.slice(6).trim();
            });
            if (event === "ready") { setStatus("connection", t("live")); load(); }
            if (event === "cards") load();
          }
          return pump();
        });
      }
      return pump();
    }).then(function () {
      setStatus("connection", t("lost"), "warn");
      setTimeout(listen, 500);
    }, function () {
      setStatus("connection", t("lost"), "warn");
      setTimeout(listen, 3000);
    });
  }

  function start() {
    const input = $("title");
    const form = $("new");
    const create = $("create");
    input.setAttribute("placeholder", t("title"));
    input.setAttribute("aria-label", t("title"));
    withIcon(create, "plus", t("create"));
    $("add").textContent = t("add");
    $("cancel").textContent = t("cancel");
    $("summary").hidden = false;

    function showForm(open) {
      form.hidden = !open;
      create.setAttribute("aria-expanded", String(open));
    }

    function toggle(open) {
      closeActions(false);
      showForm(open);
      (open ? input : create).focus();
    }

    create.onclick = () => toggle(form.hidden);
    $("cancel").onclick = () => toggle(false);
    document.addEventListener("click", function (event) {
      if (!event.target.closest("article")?.querySelector('.more[aria-expanded="true"]')) closeActions(false);
    });
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || event.isComposing) return;
      if (document.querySelector('.more[aria-expanded="true"]')) closeActions(true);
      else if (!form.hidden) toggle(false);
    });
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      const title = input.value.trim();
      if (!title || input.readOnly) return;
      input.readOnly = true;
      $("add").setAttribute("aria-disabled", "true");
      try {
        await api("cards", "POST", { title });
        input.value = "";
        const restoreFocus = form.contains(document.activeElement);
        showForm(false);
        if (restoreFocus) create.focus();
        setStatus("status", t("added"));
        post({ type: "toast", text: t("added") });
        load();
      } catch {
        setStatus("status", t("saveFailed"), "warn");
      } finally {
        input.readOnly = false;
        $("add").removeAttribute("aria-disabled");
      }
    });
    setStatus("read", t("loading"), "loading");
    window.addEventListener("focusout", function () { scrolledAway = null; });
    window.addEventListener("scroll", trackScroll);
    window.addEventListener("resize", keepFocusVisible);
    if (typeof ResizeObserver === "function") new ResizeObserver(resize).observe(document.body);
    load();
    listen();
  }

  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || typeof m !== "object" || m.protocol !== PROTOCOL) return;
    if (m.type === "init" && typeof m.token === "string") {
      token = m.token;
      locale = m.locale === "zh" ? "zh" : "en";
      document.documentElement.lang = locale;
      applyTokens(m.tokens, m.theme);
      if (!started) { started = true; start(); }
    } else if (m.type === "token" && typeof m.token === "string") {
      token = m.token;
    } else if (m.type === "theme") {
      applyTokens(m.tokens, m.theme);
    }
  });
})();
`;
