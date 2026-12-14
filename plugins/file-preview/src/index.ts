import { defineExtension, FILE_PREVIEW_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { createUiAssets } from "./assets.js";
import { PREVIEWERS, toProvider } from "./previewers.js";

/**
 * File previewers for the conversation's right panel (`file-preview@1`): one embed per previewer,
 * all served by the same static embed app (`ui/`, built by `ui-src/build.ts`). The shell
 * `/ui/<id>` tells the app which renderer to run; the file arrives over the message bridge, so
 * every route here is a public GET that carries no data. No module state, no timers.
 */
export default defineExtension({
  name: "file-preview",
  version: "0.1.0-rc.10",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: FILE_PREVIEW_EXTENSION_POINT,
      purpose: {
        zh: "在对话右侧面板为平台提供代码、压缩包、表格、文档、PDF 和 SVG 文件的只读预览能力",
        en: "Registers read-only conversation previewers for code, archives, spreadsheets, Word documents, PDFs, and SVGs",
      },
    },
  ],
  ui: PREVIEWERS.map((p) => ({
    id: p.id,
    title: p.title,
    slot: "file.preview" as const,
    kind: "embed" as const,
    path: `/ui/${p.id}`,
  })),
  permissions: {
    // Literal paths so the permission check can read them; a test keeps them equal to PREVIEWERS
    http: [
      {
        method: "GET",
        path: "/ui/code",
        access: "public",
        purpose: {
          zh: "向浏览器返回代码预览嵌入页的静态 HTML 外壳，不含任何文件内容，文件数据仅通过消息桥传入",
          en: "Serves the static HTML shell for the code previewer embed; carries no file data, which arrives only over the message bridge",
        },
      },
      {
        method: "GET",
        path: "/ui/zip",
        access: "public",
        purpose: {
          zh: "向浏览器返回压缩包预览嵌入页的静态 HTML 外壳，不含任何文件内容，文件数据仅通过消息桥传入",
          en: "Serves the static HTML shell for the archive previewer embed; carries no file data, which arrives only over the message bridge",
        },
      },
      {
        method: "GET",
        path: "/ui/sheet",
        access: "public",
        purpose: {
          zh: "向浏览器返回表格预览嵌入页的静态 HTML 外壳，不含任何文件内容，文件数据仅通过消息桥传入",
          en: "Serves the static HTML shell for the spreadsheet previewer embed; carries no file data, which arrives only over the message bridge",
        },
      },
      {
        method: "GET",
        path: "/ui/docx",
        access: "public",
        purpose: {
          zh: "向浏览器返回 Word 文档预览嵌入页的静态 HTML 外壳，不含任何文件内容，文件数据仅通过消息桥传入",
          en: "Serves the static HTML shell for the Word document previewer embed; carries no file data, which arrives only over the message bridge",
        },
      },
      {
        method: "GET",
        path: "/ui/pdf",
        access: "public",
        purpose: {
          zh: "向浏览器返回 PDF 预览嵌入页的静态 HTML 外壳，不含任何文件内容，文件数据仅通过消息桥传入",
          en: "Serves the static HTML shell for the PDF previewer embed; carries no file data, which arrives only over the message bridge",
        },
      },
      {
        method: "GET",
        path: "/ui/svg",
        access: "public",
        purpose: {
          zh: "向浏览器返回 SVG 预览嵌入页的静态 HTML 外壳，不含任何文件内容，文件数据仅通过消息桥传入",
          en: "Serves the static HTML shell for the SVG previewer embed; carries no file data, which arrives only over the message bridge",
        },
      },
      {
        method: "GET",
        path: "/ui/assets/:file",
        access: "public",
        purpose: {
          zh: "向文件预览嵌入页提供构建产物清单中的静态脚本、样式和渲染器资源，不含任何对话数据",
          en: "Serves static scripts, styles, and renderer assets listed in the build manifest for the file previewer embeds; carries no conversation data",
        },
      },
    ],
    ui: {
      embeds: [
        {
          covers: PREVIEWERS.map((p) => p.id),
          purpose: {
            zh: "在对话右侧面板以沙箱嵌入页只读展示代码、压缩包、表格、Word 文档、PDF 和 SVG 文件",
            en: "Renders read-only sandboxed embeds in the conversation side panel for code, archives, spreadsheets, Word documents, PDFs, and SVGs",
          },
        },
      ],
    },
  },
  setup(ctx) {
    const assets = createUiAssets();
    ctx.http.registerRouter({ "GET /ui/code": () => assets.shell("code") });
    ctx.http.registerRouter({ "GET /ui/zip": () => assets.shell("zip") });
    ctx.http.registerRouter({ "GET /ui/sheet": () => assets.shell("sheet") });
    ctx.http.registerRouter({ "GET /ui/docx": () => assets.shell("docx") });
    ctx.http.registerRouter({ "GET /ui/pdf": () => assets.shell("pdf") });
    ctx.http.registerRouter({ "GET /ui/svg": () => assets.shell("svg") });
    ctx.http.registerRouter({ "GET /ui/assets/:file": (req) => assets.asset(req) });

    ctx.provide(FILE_PREVIEW_EXTENSION_POINT, toProvider());
  },
});
