import {
  useAccess,
  useAction,
  useClientStorage,
  useLocale,
  usePrefersReducedMotion,
  useView,
} from "@capybara-hq/plugin-client";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { MemoryDetail, MemoryNodesPage, MemoryPageData, MemorySearchHit } from "../../page.js";
import { COPY } from "../i18n.js";
import {
  asDetail,
  asHits,
  asNodesPage,
  asPageData,
  type Loaded,
  MAX_PAGES,
  mergeEdges,
  mergeNodes,
  messageOf,
  SEARCH_DEBOUNCE_MS,
  sameSelection,
  selPayload,
} from "./data.js";

type ActionFn = ReturnType<typeof useAction>;
type SetLoaded = Dispatch<SetStateAction<Loaded | null>>;
type SetHits = Dispatch<SetStateAction<MemorySearchHit[] | null>>;

function adoptLoadedState(
  cur: Loaded | null,
  d: MemoryPageData,
  force: boolean,
  genRef: { current: number },
): Loaded {
  if (cur !== null && cur.source === d) return cur;
  if (!force && cur !== null && !sameSelection(cur.source, d)) return cur;
  genRef.current += 1;
  return {
    source: d,
    nodes: d.nodes,
    edges: d.edges,
    cursor: d.cursor,
    pages: 1,
    gen: genRef.current,
  };
}

function clearCursorForGen(prev: Loaded | null, expectedGen: number): Loaded | null {
  if (prev === null || prev.gen !== expectedGen) return prev;
  return { ...prev, cursor: null };
}

function applyMorePage(
  prev: Loaded | null,
  expectedGen: number,
  page: MemoryNodesPage,
): Loaded | null {
  if (prev === null || prev.gen !== expectedGen) return prev;
  const atLimit = page.cursor === prev.cursor || prev.pages + 1 >= MAX_PAGES;
  return {
    ...prev,
    nodes: mergeNodes(prev.nodes, page.nodes),
    edges: mergeEdges(prev.edges, page.edges),
    cursor: atLimit ? null : page.cursor,
    pages: prev.pages + 1,
  };
}

function patchNodeDescription(prev: Loaded | null, detail: MemoryDetail): Loaded | null {
  if (prev === null) return prev;
  return {
    ...prev,
    nodes: prev.nodes.map((n) =>
      n.id === detail.id ? { ...n, description: detail.description } : n,
    ),
  };
}

function removeHitById(prev: MemorySearchHit[] | null, memoryId: string): MemorySearchHit[] | null {
  if (prev === null) return prev;
  return prev.filter((x) => x.id !== memoryId);
}

function isSearchStale(
  seq: number,
  searchSeq: { current: number },
  loadedRef: { current: Loaded | null },
  source: MemoryPageData,
): boolean {
  return (
    seq !== searchSeq.current ||
    loadedRef.current === null ||
    !sameSelection(loadedRef.current.source, source)
  );
}

/**
 * Fullscreen overlay toggle: fills the browser tab (fixed overlay) rather than the display's
 * Fullscreen API, and leaves on an unhandled Escape outside text inputs.
 */
function useFullscreen() {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // An Escape something else consumed (the canvas closing the panel, a dropdown or dialog
      // closing itself) is not also a request to leave fullscreen: one key, one action.
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // A text field keeps Escape (the search field clears itself with it)
      const target = e.target;
      if (target instanceof Element && target.closest("input, textarea, select") !== null) return;
      setFullscreen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [fullscreen]);
  const toggleFullscreen = useCallback(() => setFullscreen((full) => !full), []);
  return { fullscreen, toggleFullscreen };
}

/** Adopts page data from the host's view, or falls back to `select` once ready. */
function useServerViewAdoption(
  view: ReturnType<typeof useView>["view"],
  status: ReturnType<typeof useView>["status"],
  loadedRef: { current: Loaded | null },
  adopt: (d: MemoryPageData, force: boolean) => void,
  action: ActionFn,
  fail: (e: unknown) => void,
) {
  const asked = useRef(false);
  const seenView = useRef<unknown>(undefined);
  useEffect(() => {
    if (seenView.current === view && view !== null) return;
    seenView.current = view;
    const d = asPageData(view?.data);
    if (d !== null) {
      adopt(d, false);
      return;
    }
    if (status === "ready" && loadedRef.current === null && !asked.current) {
      asked.current = true;
      action("select", { payload: {} })
        .then((r) => {
          const p = asPageData(r.view?.data);
          if (p !== null) adopt(p, true);
        })
        .catch(fail);
    }
  }, [view, status, loadedRef, adopt, action, fail]);
}

/** Fetches remaining pages with `more` until the cursor is null or `MAX_PAGES` is reached. */
function useMorePagination(
  loaded: Loaded | null,
  loadedRef: { current: Loaded | null },
  setLoaded: SetLoaded,
  action: ActionFn,
  fail: (e: unknown) => void,
) {
  const gen = loaded?.gen;
  const cursor = loaded?.cursor ?? null;
  useEffect(() => {
    const cur = loadedRef.current;
    if (cur === null || cursor === null || cur.gen !== gen) return;
    let live = true;
    const stop = () => setLoaded((l) => clearCursorForGen(l, cur.gen));
    action("more", { payload: { ...selPayload(cur.source), cursor } })
      .then((r) => {
        if (!live) return;
        const p = asNodesPage(r.view?.data);
        if (p === null) {
          stop();
          return;
        }
        setLoaded((l) => applyMorePage(l, cur.gen, p));
      })
      .catch((e: unknown) => {
        if (!live) return;
        fail(e);
        stop();
      });
    return () => {
      live = false;
    };
  }, [gen, cursor, loadedRef, setLoaded, action, fail]);
}

/** Debounced search while typing and immediate search on Enter, dropping stale answers. */
function useMemorySearch(
  loadedRef: { current: Loaded | null },
  searchSeq: { current: number },
  action: ActionFn,
  fail: (e: unknown) => void,
) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<MemorySearchHit[] | null>(null);

  const runSearch = useCallback(
    async (q: string) => {
      const cur = loadedRef.current;
      if (cur === null || cur.source.selection.agentId === null) return;
      const seq = ++searchSeq.current;
      if (q.trim() === "") {
        setHits(null);
        return;
      }
      try {
        const r = await action("search", { payload: { ...selPayload(cur.source), query: q } });
        if (isSearchStale(seq, searchSeq, loadedRef, cur.source)) return;
        const h = asHits(r.view?.data);
        if (h !== null) setHits(h);
      } catch (e) {
        if (!isSearchStale(seq, searchSeq, loadedRef, cur.source)) fail(e);
      }
    },
    [loadedRef, searchSeq, action, fail],
  );

  useEffect(() => {
    if (query.trim() === "") {
      searchSeq.current += 1;
      setHits(null);
      return;
    }
    const id = setTimeout(() => void runSearch(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [query, searchSeq, runSearch]);

  const clearSearch = useCallback(() => {
    searchSeq.current += 1;
    setQuery("");
    setHits(null);
  }, [searchSeq]);
  return { query, setQuery, hits, setHits, runSearch, clearSearch };
}

async function openMemoryAction(
  closePanel: () => void,
  memoryId: string,
  loadedRef: { current: Loaded | null },
  openRef: { current: string | null },
  setOpenId: Dispatch<SetStateAction<string | null>>,
  setDetail: Dispatch<SetStateAction<MemoryDetail | null>>,
  setNotice: Dispatch<SetStateAction<string | null>>,
  action: ActionFn,
  fail: (e: unknown) => void,
): Promise<void> {
  const cur = loadedRef.current;
  if (cur === null) return;
  openRef.current = memoryId;
  setOpenId(memoryId);
  setNotice(null);
  try {
    const r = await action("open", { payload: { ...selPayload(cur.source), memoryId } });
    if (openRef.current !== memoryId) return;
    const d = asDetail(r.view?.data);
    if (d === null) {
      // refused (the host shows the toast): nothing to show
      closePanel();
      return;
    }
    setDetail(d);
  } catch (e) {
    fail(e);
  }
}

async function saveMemoryAction(
  memoryId: string,
  description: string,
  body: string,
  loadedRef: { current: Loaded | null },
  setDetail: Dispatch<SetStateAction<MemoryDetail | null>>,
  setLoaded: SetLoaded,
  action: ActionFn,
  fail: (e: unknown) => void,
): Promise<boolean> {
  const cur = loadedRef.current;
  if (cur === null) return false;
  try {
    const r = await action("edit", {
      payload: { ...selPayload(cur.source), memoryId, description, body },
    });
    const d = asDetail(r.view?.data);
    if (d === null) return false;
    setDetail(d);
    setLoaded((l) => patchNodeDescription(l, d));
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

async function deleteMemoryAction(
  memoryId: string,
  loadedRef: { current: Loaded | null },
  adopt: (d: MemoryPageData, force: boolean) => void,
  closePanel: () => void,
  setHits: SetHits,
  action: ActionFn,
  fail: (e: unknown) => void,
): Promise<void> {
  const cur = loadedRef.current;
  if (cur === null) return;
  try {
    const r = await action("delete", { payload: { ...selPayload(cur.source), memoryId } });
    const p = asPageData(r.view?.data);
    if (p === null) return;
    adopt(p, true);
    closePanel();
    setHits((h) => removeHitById(h, memoryId));
  } catch (e) {
    fail(e);
  }
}

/** Manages the open memory panel and its open / save / delete actions. */
function useMemoryDetailActions(
  clearSearch: () => void,
  hits: MemorySearchHit[] | null,
  loadedRef: { current: Loaded | null },
  setLoaded: SetLoaded,
  adopt: (d: MemoryPageData, force: boolean) => void,
  setNotice: Dispatch<SetStateAction<string | null>>,
  setHits: SetHits,
  action: ActionFn,
  fail: (e: unknown) => void,
) {
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const openRef = useRef<string | null>(null);

  const searchInput = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const focusPanel = useRef(false);
  useLayoutEffect(() => {
    // List and search results share the same panel through loading and display.
    if (hits === null && openId !== null && focusPanel.current) {
      panelRef.current?.focus();
      focusPanel.current = false;
    }
  }, [hits, openId]);

  const closePanel = useCallback(() => {
    const panel = panelRef.current;
    if (panel?.contains(document.activeElement)) {
      // Changing views unmounts the opener. Focus the current selection before clearing it
      // so the canvas can restore the same node for arrow-key navigation.
      const origin = returnFocus.current;
      const target = origin?.isConnected
        ? origin
        : panel
            .closest(".cx-memory-body")
            ?.querySelector<HTMLElement>(
              '.cx-memory-main canvas, .cx-memory-row[aria-current="true"]',
            );
      if (target && !target.closest("[inert]")) target.focus();
      else searchInput.current?.focus();
    }
    returnFocus.current = null;
    focusPanel.current = false;
    openRef.current = null;
    setOpenId(null);
    setDetail(null);
  }, []);

  const open = useCallback(
    (memoryId: string, trigger: HTMLElement | "related" | null = null) => {
      if (trigger !== "related") returnFocus.current = trigger;
      // Enter on the graph keeps arrow-key navigation active until focus moves into details.
      focusPanel.current = trigger !== null && !(trigger instanceof HTMLCanvasElement);
      if (focusPanel.current && openRef.current === memoryId && panelRef.current) {
        panelRef.current.focus();
        focusPanel.current = false;
      }
      clearSearch();
      return openMemoryAction(
        closePanel,
        memoryId,
        loadedRef,
        openRef,
        setOpenId,
        setDetail,
        setNotice,
        action,
        fail,
      );
    },
    [loadedRef, setNotice, action, fail, closePanel, clearSearch],
  );
  const save = useCallback(
    (memoryId: string, description: string, body: string) =>
      saveMemoryAction(memoryId, description, body, loadedRef, setDetail, setLoaded, action, fail),
    [loadedRef, setLoaded, action, fail],
  );

  const remove = useCallback(
    (memoryId: string) =>
      deleteMemoryAction(memoryId, loadedRef, adopt, closePanel, setHits, action, fail),
    [loadedRef, adopt, closePanel, setHits, action, fail],
  );

  return { detail, openId, closePanel, open, save, remove, searchInput, panelRef };
}

export function useMemoryPage() {
  const { view, status, retry } = useView();
  const action = useAction();
  const access = useAccess();
  const { locale, t } = useLocale();
  const reduced = usePrefersReducedMotion();
  const storage = useClientStorage();

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const genRef = useRef(0);
  const loadedRef = useRef<Loaded | null>(null);
  loadedRef.current = loaded;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [mode, setMode] = useState<"graph" | "list" | null>(() => {
    const v = storage.get("view");
    return v === "graph" || v === "list" ? v : null;
  });
  const [fitSignal, setFitSignal] = useState(0);
  const { fullscreen, toggleFullscreen } = useFullscreen();

  const adopt = useCallback(
    (d: MemoryPageData, force: boolean) =>
      setLoaded((cur) => adoptLoadedState(cur, d, force, genRef)),
    [],
  );

  // `t` is a new function every render: read it through a ref so the callbacks stay stable
  const tRef = useRef(t);
  tRef.current = t;
  const fail = useCallback(
    (e: unknown) => setNotice(tRef.current(COPY.actionFailed) + messageOf(e)),
    [],
  );

  useServerViewAdoption(view, status, loadedRef, adopt, action, fail);
  useMorePagination(loaded, loadedRef, setLoaded, action, fail);

  // every search, and every change of selection, takes the next number: only the answer to the
  // latest search, made for the selection still shown, may set the results
  const searchSeq = useRef(0);
  const { query, setQuery, hits, setHits, runSearch, clearSearch } = useMemorySearch(
    loadedRef,
    searchSeq,
    action,
    fail,
  );
  const { detail, openId, closePanel, open, save, remove, searchInput, panelRef } =
    useMemoryDetailActions(
      clearSearch,
      hits,
      loadedRef,
      setLoaded,
      adopt,
      setNotice,
      setHits,
      action,
      fail,
    );

  const select = useCallback(
    async (payload: Record<string, string>) => {
      searchSeq.current += 1;
      setBusy(true);
      setNotice(null);
      try {
        const r = await action("select", { payload });
        const p = asPageData(r.view?.data);
        if (p !== null) {
          adopt(p, true);
          closePanel();
          setHits(null);
          setQuery("");
          setFitSignal((n) => n + 1);
        }
      } catch (e) {
        fail(e);
      } finally {
        setBusy(false);
      }
    },
    [action, adopt, closePanel, setHits, setQuery, fail],
  );

  const setViewMode = useCallback(
    (m: "graph" | "list") => {
      setMode(m);
      storage.set("view", m);
    },
    [storage],
  );

  const requestFit = useCallback(() => setFitSignal((n) => n + 1), []);

  return {
    access,
    searchInput,
    panelRef,
    clearSearch,
    status,
    retry,
    locale,
    t,
    reduced,
    loaded,
    busy,
    notice,
    detail,
    openId,
    query,
    setQuery,
    hits,
    mode,
    setViewMode,
    fitSignal,
    requestFit,
    fullscreen,
    toggleFullscreen,
    select,
    open,
    save,
    remove,
    runSearch,
    closePanel,
  };
}
