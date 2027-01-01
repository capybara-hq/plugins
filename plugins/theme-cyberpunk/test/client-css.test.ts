import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Properties of the decoration stylesheet that jsdom cannot render (no layout, no corner-shape). */
const css = readFileSync(new URL("../client/styles/cyberpunk.css", import.meta.url), "utf8");
const THEME = '[data-cap-state~="theme=theme-cyberpunk/cyberpunk"]';
const ROOT = `:root:has(${THEME})`;

/** A rule with the chain of preludes it is nested in (outermost first) and its own declarations. */
interface Rule {
  chain: string[];
  body: string;
}

/** The declarations of a block, without its nested blocks (and their preludes). */
function ownDeclarations(inner: string): string {
  let out = "";
  let depth = 0;
  let pending = "";
  for (const c of inner) {
    if (depth === 0) {
      if (c === "{") {
        depth = 1;
        pending = "";
      } else if (c === ";") {
        out += `${pending};`;
        pending = "";
      } else pending += c;
    } else if (c === "{") depth++;
    else if (c === "}") depth--;
  }
  return out + pending;
}

/** Every block of the stylesheet, nested ones included (comments dropped; no braces in strings). */
function rules(text: string): Rule[] {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const walk = (from: number, to: number, chain: string[]) => {
    let start = from;
    let i = from;
    while (i < to) {
      const c = src[i];
      if (c === ";") start = i + 1;
      else if (c === "}") start = i + 1;
      else if (c === "{") {
        let depth = 1;
        let j = i + 1;
        while (j < to && depth > 0) {
          if (src[j] === "{") depth++;
          else if (src[j] === "}") depth--;
          j++;
        }
        const prelude = src.slice(start, i).replace(/\s+/g, " ").trim();
        const inner = src.slice(i + 1, j - 1);
        const own = ownDeclarations(inner);
        out.push({ chain: [...chain, prelude], body: own });
        walk(i + 1, j - 1, [...chain, prelude]);
        start = j;
        i = j;
        continue;
      }
      i++;
    }
  };
  walk(0, src.length, []);
  return out;
}

const all = rules(css);
const styleRules = all.filter((r) => !r.chain.some((p) => p.startsWith("@keyframes")));
const with_ = (decl: string) => styleRules.filter((r) => r.body.includes(decl));
const flat = (r: Rule) => r.chain.join(" > ");

describe("cyberpunk.css", () => {
  it("reserves compact targets and allows the boot message to wrap", () => {
    const compact = with_("min-height: var(--cb-touch-hit, 44px)").map(flat);
    for (const name of ["boot-skip", "hud-sound"]) {
      expect(compact.some((rule) => rule.includes("pointer: coarse") && rule.includes(name))).toBe(
        true,
      );
    }
    expect(with_("white-space: normal").some((r) => flat(r).includes("boot-label"))).toBe(true);
  });

  it("scopes every rule through :root:has(the theme token), so portaled parts get it too", () => {
    for (const r of styleRules) {
      const top = r.chain.find((p) => !p.startsWith("@"));
      if (top === undefined) continue; // an at-rule wrapper itself
      expect(top, flat(r)).toMatch(/^:root:has\(/);
      expect(top, flat(r)).toContain(THEME);
    }
    // the custom properties (the bevel size, the run colour) live on :root, not on the shell
    const vars = styleRules.find((r) => r.chain.length === 1 && r.chain[0] === ROOT);
    expect(vars?.body).toContain("--cx-theme-cyberpunk-cut:");
    expect(vars?.body).toContain("--cx-theme-cyberpunk-hud:");
    // the run states the same way
    for (const run of ["running", "waiting", "failed"]) {
      const r = styleRules.find(
        (x) => x.chain.length === 1 && x.chain[0]?.includes(`[data-cap-state~="run=${run}"]`),
      );
      expect(r?.chain[0], run).toMatch(/^:root:has\(/);
      expect(r?.body, run).toContain("--cx-theme-cyberpunk-hud:");
    }
  });

  it("bevels every chamfered part with corner-shape, so outlines and focus rings stay whole", () => {
    // clip-path cuts the border and the outer focus ring at the corners: parts use it only where
    // corner-shape (or overflow-clip-margin, for the run clip) is missing
    for (const r of with_("clip-path")) {
      if (flat(r).includes("data-cap-part")) {
        expect(
          r.chain.some((p) =>
            [
              "@supports not (corner-shape: bevel)",
              "@supports not (overflow-clip-margin: 4px)",
            ].includes(p),
          ),
          flat(r),
        ).toBe(true);
      }
    }
    const bevelled = with_("corner-shape: bevel")
      .filter((r) => r.chain.includes("@supports (corner-shape: bevel)"))
      .map(flat)
      .join(",");
    for (const p of ["card", "section", "composer", "dialog", "button", "input"]) {
      expect(bevelled).toContain(`[data-cap-part~="${p}"]`);
    }
  });

  it("cuts the same corners without corner-shape (Safari), the border drawn on the diagonal", () => {
    const fallback = styleRules.filter((r) =>
      r.chain.includes("@supports not (corner-shape: bevel)"),
    );
    const clipped = fallback
      .filter((r) => r.body.includes("clip-path: polygon("))
      .map((r) => r.chain[r.chain.length - 1] ?? "")
      .join(",");
    // every part corner-shape bevels, and the theme's own bevelled boxes
    const parts = styleRules
      .filter((r) => r.chain.includes("@supports (corner-shape: bevel)"))
      .flatMap((r) => [
        ...(r.chain[r.chain.length - 1] ?? "").matchAll(/data-cap-part~="([^"]+)"/g),
      ])
      .map((m) => m[1]);
    expect(parts.length).toBeGreaterThan(10);
    for (const p of parts) expect(clipped, p).toContain(`[data-cap-part~="${p}"]`);
    for (const r of with_("corner-shape: bevel").filter(
      (x) => !x.chain.some((p) => p.startsWith("@supports")),
    )) {
      const target = (r.chain[r.chain.length - 1] ?? "").replace(/^& /, "");
      if (target.includes("::after")) continue; // the waiting outline: drawn over the composer's cut
      expect(clipped, target).toContain(target);
    }
    // the cut keeps glows and the focus ring along the straight edges: holes at the corners only
    for (const r of fallback.filter((x) => x.body.includes("clip-path: polygon("))) {
      if (r.chain[r.chain.length - 1]?.includes("::before")) continue;
      expect(r.body, flat(r)).toMatch(/clip-path: polygon\(\s*evenodd,/);
      expect(r.body, flat(r)).toContain("var(--cx-theme-cyberpunk-far)");
    }
    // the diagonal: a skewed ::before taking the part's own border, or corner gradients
    const own = fallback.filter((r) => r.body.includes("border-left-color: inherit"));
    expect(own.length).toBeGreaterThan(0);
    for (const r of own) {
      expect(r.chain[r.chain.length - 1], flat(r)).toContain("::before");
      expect(r.body).toContain("border-left-style: inherit");
      expect(r.body).toContain("pointer-events: none");
    }
    const drawn = [
      ...own.map((r) => r.chain[r.chain.length - 1] ?? ""),
      ...fallback
        .filter((r) => r.body.includes("var(--cx-theme-cyberpunk-bevel) 0 calc(50% + 1px)"))
        .map((r) => r.chain[r.chain.length - 1] ?? ""),
    ].join(",");
    for (const p of parts.filter((x) => x !== "message.user.bubble")) {
      expect(drawn, p).toContain(`[data-cap-part~="${p}"]`);
    }
  });

  it("keeps a focus ring room past a clipped run part where overflow-clip-margin is missing", () => {
    // Safari has no overflow-clip-margin: an overflow clip there cuts the focus ring of a control
    // flush with the edge; the fallback clips with clip-path, which can reach past the box
    const clipped = styleRules.filter(
      (r) =>
        r.body.includes("overflow-clip-margin:") && !r.body.includes("overflow-clip-margin: 0"),
    );
    expect(clipped.length).toBeGreaterThan(0);
    const fallback = styleRules.filter((r) =>
      r.chain.includes("@supports not (overflow-clip-margin: 4px)"),
    );
    for (const r of clipped) {
      const target = r.chain[r.chain.length - 1] ?? "";
      // the composer's padding (space-2) already holds a control's ring inside the clip
      if (target.includes('[data-cap-part~="composer"]')) continue;
      const fb = fallback.find((x) => x.chain[x.chain.length - 1] === target);
      expect(fb, target).toBeDefined();
      expect(fb?.body).toContain("overflow: visible");
      expect(fb?.body).toMatch(/clip-path: inset\(-4px\)/);
    }
  });

  it("never rewrites what a button says (no uppercase transform)", () => {
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
  });

  it("keeps the run-state edges soft: no solid line on the title bar, a fading edge", () => {
    for (const r of with_("box-shadow"))
      expect(flat(r)).not.toContain('[data-cap-part~="title-bar"] ');
    expect(css).toMatch(/var\(--cx-theme-cyberpunk-edge\) 30% 70%,\s*transparent/);
  });

  it("moves only transform and opacity in the run animations", () => {
    for (const name of ["edge-x", "eq", "comet", "beam", "breathe"]) {
      const kf = all.filter((r) => r.chain[0] === `@keyframes cx-theme-cyberpunk-${name}`);
      expect(kf.length, name).toBeGreaterThan(0);
      for (const step of kf.slice(1)) {
        for (const decl of step.body
          .split(";")
          .map((d) => d.trim())
          .filter((d) => d !== "")) {
          expect(decl.split(":")[0]?.trim(), `${name}: ${decl}`).toMatch(/^(transform|opacity)$/);
        }
      }
    }
  });

  it("covers the shell on the first document of a sign-in until the boot component is in", () => {
    const cover = styleRules.find(
      (r) =>
        r.chain[0]?.includes('[data-cap-state~="sign-in=new"]') &&
        r.chain[r.chain.length - 1] === '& [data-cap-part~="shell"]::after',
    );
    expect(cover).toBeDefined();
    const top = cover?.chain[0] ?? "";
    expect(top).toContain(THEME);
    // it lifts once the boot screen or its gate marker is in
    expect(top).toMatch(
      /:not\(\s*:has\(\.cx-theme-cyberpunk-boot, \.cx-theme-cyberpunk-boot-gate\)\s*\)/,
    );
    // never blocks input, and fades by itself should the component never come
    expect(cover?.body).toContain("pointer-events: none");
    expect(cover?.body).toMatch(/animation: cx-theme-cyberpunk-cover-out [^;]* 5s forwards/);
  });

  it("stops every animation under reduced motion, outweighing the run-state rules", () => {
    const media = styleRules.filter(
      (r) => r.chain[0] === "@media (prefers-reduced-motion: reduce)",
    );
    const heavy = `:root:has(${THEME}[data-cap-state])`;
    expect(media.some((r) => r.chain[1] === heavy)).toBe(true);
    const stopped = media
      .filter((r) => r.body.includes("animation: none"))
      .map(flat)
      .join(",");
    const token = styleRules
      .filter((r) => r.chain[0]?.includes('[data-cap-state~="motion=reduced"]'))
      .filter((r) => r.body.includes("animation: none"))
      .map(flat)
      .join(",");
    const hidden = (rules: Rule[]) =>
      rules
        .filter((r) => r.body.includes("display: none"))
        .map(flat)
        .join(",");
    const reducedMedia = { stopped, hidden: hidden(media) };
    const reducedToken = {
      stopped: token,
      hidden: hidden(
        styleRules.filter((r) => r.chain[0]?.includes('[data-cap-state~="motion=reduced"]')),
      ),
    };
    // Every animated selector (outside the keyframes and the reduced-motion blocks) is stopped or
    // hidden by both blocks: through itself, or through the element that hides or stops it.
    const animated = styleRules.filter(
      (r) =>
        /(^|;)\s*animation:\s*(?!none)/.test(r.body) &&
        r.chain[0] !== "@media (prefers-reduced-motion: reduce)" &&
        !r.chain[0]?.includes("motion=reduced"),
    );
    expect(animated.length).toBeGreaterThan(10);
    for (const r of animated) {
      const target = (r.chain[r.chain.length - 1] ?? "")
        .replace(/^& /, "")
        .replace(/:nth-child\([^)]*\)/g, "");
      const via = target.startsWith(".cx-theme-cyberpunk-boot")
        ? ".cx-theme-cyberpunk-boot"
        : /glitch-[ab]$/.test(target)
          ? ".cx-theme-cyberpunk-glitch-layer"
          : target;
      for (const block of [reducedMedia, reducedToken]) {
        const covered = block.stopped.includes(via) || block.hidden.includes(via);
        expect(covered, `${flat(r)} via ${via}`).toBe(true);
      }
    }
  });

  describe("the composer's mobile form (the pill: part composer.box)", () => {
    // core's MOBILE_SIZE_QUERY: the composer turns into the pill below 600 or on a touch device
    const MOBILE =
      "@media (max-width: 599px), (pointer: coarse), (any-pointer: coarse) and (not (any-pointer: fine))";
    const BOX = '[data-cap-part~="composer.box"]';
    const target = (r: Rule) => r.chain[r.chain.length - 1] ?? "";
    const mobile = styleRules.filter((r) => r.chain.includes(MOBILE));

    it("gives the pill a text field's corners at the composer's cut, in both engines", () => {
      const bevel = styleRules.find(
        (r) => r.chain.includes("@supports (corner-shape: bevel)") && target(r) === `& ${BOX}`,
      );
      expect(bevel?.body).toContain("border-radius: var(--cx-theme-cyberpunk-cut) 0");
      expect(bevel?.body).toContain("corner-shape: bevel");
      const fallback = styleRules.filter((r) =>
        r.chain.includes("@supports not (corner-shape: bevel)"),
      );
      // the field's polygon (top-left and bottom-right) and its diagonals, at the composer's cut
      const clip = fallback.find((r) => target(r).includes(BOX) && r.body.includes("polygon("));
      expect(target(clip as Rule)).toContain('[data-cap-part~="input"]');
      const diagonals = fallback.find(
        (r) => target(r).includes(BOX) && r.body.includes("to bottom right"),
      );
      expect(target(diagonals as Rule)).toContain('[data-cap-part~="input"]');
      const own = fallback.find(
        (r) => target(r) === `& ${BOX}` && r.body.includes("border-radius"),
      );
      expect(own?.body).toContain("--cx-theme-cyberpunk-c: var(--cx-theme-cyberpunk-cut)");
      expect(own?.body).toContain("border-radius: 0");
      // send and the chip square their round corners beside a button's two cuts (Safari)
      const round = fallback.find(
        (r) => r.chain.includes(MOBILE) && target(r).includes('[data-cap-part~="composer.send"]'),
      );
      expect(target(round as Rule)).toContain('[data-cap-part~="composer.options"]');
      expect(round?.body).toContain("border-radius: 0");
    });

    it("draws the focus line on the text box only, never around the control row", () => {
      expect(css).not.toMatch(/\[data-cap-part~="composer"\]:focus-within/);
      const line = styleRules.find(
        (r) => target(r) === `& ${BOX}:focus-within` && r.body.includes("box-shadow"),
      );
      expect(line?.body).toContain("inset 0 0 0 1px rgba(255, 230, 0, 0.45)");
      // in the mobile form the composer around the pill draws nothing: no shadow, cut or diagonal
      const frame = mobile.filter((r) => target(r).includes('& [data-cap-part~="composer"]'));
      expect(frame.some((r) => r.body.includes("box-shadow: none"))).toBe(true);
      const safari = frame.find((r) => r.chain.includes("@supports not (corner-shape: bevel)"));
      expect(safari?.body).toContain("clip-path: none");
      expect(safari?.body).toContain("background-image: none");
    });

    it("runs the run effects along the pill, not the composer, and stops them under reduced motion", () => {
      for (const run of ["running", "waiting"]) {
        const inRun = mobile.filter((r) => r.chain[0]?.includes(`run=${run}`));
        expect(
          inRun.some(
            (r) =>
              target(r).includes('[data-cap-part~="composer"]::after') &&
              r.body.includes("content: none"),
          ),
          run,
        ).toBe(true);
        expect(
          inRun.some((r) => target(r).includes(`${BOX}::after`) && r.body.includes('content: ""')),
          run,
        ).toBe(true);
      }
      const hidden = styleRules.filter(
        (r) => r.body.includes("display: none") && target(r).includes(`${BOX}::before`),
      );
      expect(hidden).toHaveLength(2);
    });
  });
});
