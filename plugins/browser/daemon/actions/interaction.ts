// DOM element locating, pointer/keyboard/form interactions, screenshots and tool op dispatch.

import type { Locator, Page } from "playwright-core";
import { fillForm } from "../devtools-form.js";
import { evaluateSite, type RegisterSiteGrant, storageSite } from "../devtools-site.js";
import { blockedByDialogText, type ToolRequest, type WatchState } from "../protocol.js";
import { takeSnapshot } from "../snapshot.js";
import type { ViewportController } from "./capture.js";
import type { SessionCore } from "./core.js";
import type { DialogsAuthController } from "./dialogs-auth.js";
import type { FilesController } from "./files.js";
import type { NavigationController } from "./navigation.js";
import type { PermissionsController } from "./permissions.js";
import type { TabsController } from "./tabs.js";
import { ACTION_TIMEOUT_MS, ActionError, MAX_SCREENSHOT_BYTES, REF_RE } from "./types.js";
import type { WaitController } from "./wait.js";

export type OpOutput = { text?: string; image?: string; watch?: WatchState };

/** Executes browser tool operations against the active page and domain controllers. */
export class InteractionController {
  constructor(
    private readonly core: SessionCore,
    private readonly viewport: ViewportController,
    private readonly dialogs: DialogsAuthController,
    private readonly permissions: PermissionsController,
    private readonly files: FilesController,
    private readonly navigation: NavigationController,
    private readonly tabs: TabsController,
    private readonly wait: WaitController,
  ) {}

  async exec(req: ToolRequest, register: RegisterSiteGrant): Promise<OpOutput> {
    const conv = req.conversationId;
    const activePage = () => this.activePageFor(conv, req.rootConversationId);

    switch (req.op) {
      case "navigate":
        return this.navigation.navigateOp(await activePage(), req);
      case "tabs":
        return this.tabs.tabsOp(req);
      case "dialog":
        return this.dialogs.dialogOp(req);
      case "wait":
        // never claims or opens a tab (it also runs while the person holds control)
        return this.wait.waitOp(req, this.core.currentPage(conv));
      case "watch_end":
        // an ordinary reply: it carries the conversation's notes (main adds the hand back note)
        return { watch: this.wait.watchEnd(req) };
      case "snapshot":
      case "console":
      case "network":
      case "permissions":
      case "viewport":
      case "pdf":
      case "evaluate":
      case "storage":
      case "screenshot":
        return this.execInspectOrDevtools(await activePage(), req, register);
      case "click":
      case "hover":
      case "drag":
      case "drag_at":
      case "click_at":
      case "type_at":
      case "scroll":
        return this.execPointer(await activePage(), req);
      case "fill_form":
      case "type":
      case "select":
      case "press":
      case "upload":
        return this.execInput(await activePage(), req);
    }
    throw new ActionError(
      "failed",
      `Unknown browser operation ${JSON.stringify((req as { op: unknown }).op)}.`,
    );
  }

  private async activePageFor(conv: string, root: string): Promise<Page> {
    const page = await this.tabs.pageFor(conv, root);
    await this.viewport.gate;
    return page;
  }

  private async execInspectOrDevtools(
    page: Page,
    req: Extract<
      ToolRequest,
      {
        op:
          | "snapshot"
          | "console"
          | "network"
          | "permissions"
          | "viewport"
          | "pdf"
          | "evaluate"
          | "storage"
          | "screenshot";
      }
    >,
    register: RegisterSiteGrant,
  ): Promise<OpOutput> {
    switch (req.op) {
      case "snapshot": {
        // the tree read evaluates in the page, which a modal dialog blocks
        const blocking = this.dialogs.blockingDialog(page);
        if (blocking !== undefined) return { text: blockedByDialogText(blocking) };
        return { text: await takeSnapshot(page) };
      }
      case "console":
        return { text: this.core.logs.get(page)?.console(req) ?? "No console history." };
      case "network":
        return { text: this.core.logs.get(page)?.network(req) ?? "No network history." };
      case "permissions":
        return { text: await this.permissions.permissionsOp(page, req, register) };
      case "viewport":
        return { text: await this.viewport.setConversationViewport(req.conversationId, req) };
      case "pdf":
        return { text: await this.files.savePdf(page, req) };
      case "evaluate":
        return {
          text: await evaluateSite(
            this.core.ctx,
            page,
            req,
            (ref) => this.locate(page, ref),
            register,
          ),
        };
      case "storage":
        return {
          text: await storageSite(
            this.core.ctx,
            page,
            req,
            (origin, inspect) => this.tabs.withLocalStoragePage(origin, inspect),
            register,
          ),
        };
      case "screenshot":
        return this.screenshotOp(page, req);
    }
  }

  private async execPointer(
    page: Page,
    req: Extract<
      ToolRequest,
      { op: "click" | "hover" | "drag" | "drag_at" | "click_at" | "type_at" | "scroll" }
    >,
  ): Promise<OpOutput> {
    switch (req.op) {
      case "click":
      case "hover":
        return this.clickOrHoverOp(page, req);
      case "drag": {
        const from = await this.locate(page, req.fromRef);
        const to = await this.locate(page, req.toRef);
        const end = await this.centerOf(to);
        if (end !== undefined) this.core.markClick(page, end.x, end.y);
        await this.navigation.settled(page, () => from.dragTo(to));
        return {};
      }
      case "drag_at":
        return this.dragAtOp(page, req);
      case "click_at":
      case "type_at": {
        this.checkPoint(page, req.x, req.y);
        this.core.markClick(page, Math.round(req.x), Math.round(req.y));
        await this.navigation.settled(page, () => page.mouse.click(req.x, req.y));
        if (req.op === "type_at") await page.keyboard.type(req.text);
        return {};
      }
      case "scroll":
        return this.scrollOp(page, req);
    }
  }

  private async execInput(
    page: Page,
    req: Extract<ToolRequest, { op: "fill_form" | "type" | "select" | "press" | "upload" }>,
  ): Promise<OpOutput> {
    switch (req.op) {
      case "fill_form":
        return {
          text: await fillForm(req.fields, (ref) => this.locate(page, ref), ACTION_TIMEOUT_MS),
        };
      case "type": {
        const loc = await this.locate(page, req.ref);
        await loc.fill(req.text);
        if (req.submit === true) await this.navigation.settled(page, () => loc.press("Enter"));
        return {};
      }
      case "select": {
        const loc = await this.locate(page, req.ref);
        const chosen = await this.navigation.settled(page, () => loc.selectOption(req.values));
        return { text: `Selected ${JSON.stringify(chosen)}.` };
      }
      case "press":
        await this.navigation.settled(page, () => page.keyboard.press(req.key));
        return {};
      case "upload": {
        const file = this.files.readUpload(req.path);
        const loc = await this.locate(page, req.ref);
        await loc.setInputFiles(file);
        return {};
      }
    }
  }

  private async clickOrHoverOp(
    page: Page,
    req: Extract<ToolRequest, { op: "click" | "hover" }>,
  ): Promise<OpOutput> {
    const loc = await this.locate(page, req.ref);
    if (req.op === "hover") {
      await loc.hover();
      return {};
    }
    const at = await this.centerOf(loc);
    if (at !== undefined) this.core.markClick(page, at.x, at.y);
    await this.navigation.settled(page, () => loc.click());
    return {};
  }

  private async dragAtOp(
    page: Page,
    req: Extract<ToolRequest, { op: "drag_at" }>,
  ): Promise<OpOutput> {
    this.checkPoint(page, req.fromX, req.fromY);
    this.checkPoint(page, req.toX, req.toY);
    this.core.markClick(page, Math.round(req.toX), Math.round(req.toY));
    await this.navigation.settled(page, async () => {
      await page.mouse.move(req.fromX, req.fromY);
      await page.mouse.down();
      try {
        await page.mouse.move(req.toX, req.toY, { steps: 10 });
      } finally {
        await page.mouse.up();
      }
    });
    return {};
  }

  private async scrollOp(
    page: Page,
    req: Extract<ToolRequest, { op: "scroll" }>,
  ): Promise<OpOutput> {
    if (req.ref !== undefined) {
      const loc = await this.locate(page, req.ref);
      await loc.scrollIntoViewIfNeeded();
      if (req.dy !== 0) {
        await loc.hover();
        await page.mouse.wheel(0, req.dy);
      }
    } else {
      await page.evaluate(`window.scrollBy(0, ${Number(req.dy) || 0})`);
    }
    return {};
  }

  private async screenshotOp(
    page: Page,
    req: Extract<ToolRequest, { op: "screenshot" }>,
  ): Promise<OpOutput> {
    const maxBytes = Math.min(MAX_SCREENSHOT_BYTES, Math.floor(req.maxBytes));
    if (!(maxBytes > 0)) throw new ActionError("failed", "screenshot needs a positive maxBytes.");
    const shot = await this.viewport.capture(page, {
      maxBytes,
      ...(req.fullPage === true ? { fullPage: true } : {}),
    });
    if (shot === null) {
      throw new ActionError(
        "failed",
        `The page does not fit in a ${maxBytes}-byte screenshot even at the smallest size; use snapshot instead.`,
      );
    }
    const vp = this.viewport.appliedViewport(page);
    return {
      image: shot.data,
      text: `Screenshot ${shot.width}x${shot.height} (viewport ${vp.width}x${vp.height}).`,
    };
  }

  private async locate(page: Page, ref: string): Promise<Locator> {
    if (!REF_RE.test(ref)) {
      throw new ActionError(
        "no_such_ref",
        `${JSON.stringify(ref)} is not an element ref; refs look like e12. Take a snapshot first.`,
      );
    }
    const loc = page.getByRef(ref);
    let n = 0;
    try {
      n = await loc.count();
    } catch {
      n = 0;
    }
    if (n === 0) {
      throw new ActionError(
        "no_such_ref",
        `No element has ref ${ref} on this page; take a new snapshot and use a ref from it.`,
      );
    }
    return loc.first();
  }

  private async centerOf(loc: Locator): Promise<{ x: number; y: number } | undefined> {
    const box = await loc.boundingBox().catch(() => null);
    if (box === null) return undefined;
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  }

  private checkPoint(page: Page, x: number, y: number): void {
    const { width, height } = this.viewport.appliedViewport(page);
    if (!(x >= 0 && y >= 0 && x < width && y < height)) {
      throw new ActionError(
        "failed",
        `(${x}, ${y}) is outside the ${width}x${height} viewport; use viewport pixel coordinates from a screenshot.`,
      );
    }
  }
}
