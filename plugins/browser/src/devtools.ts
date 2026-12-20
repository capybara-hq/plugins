import {
  type ExtensionContext,
  ToolError,
  type ToolHandler,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { BROWSER_PERMISSIONS, type ToolOp, VIEWPORT_MAX } from "../daemon/protocol.js";
import { type BrowserDeps, runRequest, TOOL_TIMEOUT_MS, toResult } from "./browser.js";

const SINCE_SEQ = {
  type: "integer",
  minimum: 0,
  description: "The sinceSeq cursor from a previous log reply, e.g. 42.",
} as const;
const LIMIT = {
  type: "integer",
  minimum: 1,
  maximum: 200,
  description: "Maximum number of recent matching entries. Default 50.",
} as const;

const CONSOLE: ToolSpec = {
  name: "browser_console",
  title: "Read page console",
  description:
    "Read recent console messages and script errors from the active tab. Use it to diagnose a page or check what it logged. Use browser_network for request metadata.",
  inputSchema: {
    type: "object",
    properties: {
      sinceSeq: SINCE_SEQ,
      limit: LIMIT,
      level: {
        type: "string",
        enum: ["all", "error", "warning"],
        description: "Message level, default all. Uncaught exceptions count as errors.",
      },
      textContains: {
        type: "string",
        maxLength: 1_000,
        description: "Only messages containing this case-sensitive text, e.g. TypeError.",
      },
    },
    additionalProperties: false,
  },
  keyArgs: ["level", "textContains"],
  defaultPolicy: "allow",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const NETWORK: ToolSpec = {
  name: "browser_network",
  title: "Read page requests",
  description:
    "Read recent network request metadata from the active tab, including methods, status, timing and failures. Use it to diagnose failed requests and check what the page loaded. Use browser_console for script errors.",
  inputSchema: {
    type: "object",
    properties: {
      sinceSeq: SINCE_SEQ,
      limit: LIMIT,
      urlContains: {
        type: "string",
        maxLength: 300,
        description: "Only URLs containing this case-sensitive text, e.g. /api/todos.",
      },
      resourceTypes: {
        type: "array",
        items: { type: "string", maxLength: 40 },
        maxItems: 32,
        description: "Only these resource types, e.g. document, fetch, xhr, or image.",
      },
      failedOnly: {
        type: "boolean",
        description: "Show only network failures and HTTP responses with status 400 or higher.",
      },
    },
    additionalProperties: false,
  },
  keyArgs: ["urlContains"],
  defaultPolicy: "allow",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const PDF: ToolSpec = {
  name: "browser_pdf",
  title: "Save page as PDF",
  description:
    "Save the active page as a PDF in the workspace downloads directory. Use it to deliver a printed copy of a page. Use browser_screenshot for its current screen layout.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        maxLength: 200,
        description: "Filename, e.g. Report.pdf. Defaults to the page title.",
      },
      landscape: { type: "boolean", description: "Print in landscape orientation. Default false." },
      printBackground: {
        type: "boolean",
        description: "Include background colors and images. Default true.",
      },
      format: { type: "string", enum: ["A4", "Letter"], description: "Paper format, default A4." },
      pageRanges: {
        type: "string",
        maxLength: 200,
        description: "Printed page ranges, e.g. 1-3,5. Defaults to all pages.",
      },
    },
    additionalProperties: false,
  },
  keyArgs: ["name"],
  defaultPolicy: "allow",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const ELEMENT = {
  type: "string",
  maxLength: 40,
  description: "An element ref in the latest browser_snapshot, e.g. e12.",
} as const;

const DRAG: ToolSpec = {
  name: "browser_drag",
  title: "Drag an element",
  description:
    "Drag one element to another on the active page. Use it for HTML drag and drop, such as moving a card. Use browser_drag_at for a canvas.",
  inputSchema: {
    type: "object",
    properties: {
      fromRef: { ...ELEMENT, description: "Source ref from the latest snapshot, e.g. e12." },
      toRef: { ...ELEMENT, description: "Drop target ref from the latest snapshot, e.g. e18." },
    },
    required: ["fromRef", "toRef"],
    additionalProperties: false,
  },
  keyArgs: ["fromRef", "toRef"],
  defaultPolicy: "ask",
  timeoutMs: TOOL_TIMEOUT_MS,
};

function pointAxis(axis: "x" | "y", end: "Starting" | "Ending") {
  return {
    type: "number",
    minimum: 0,
    maximum: axis === "x" ? VIEWPORT_MAX.width : VIEWPORT_MAX.height,
    description: `${end} ${axis} position in viewport CSS pixels from browser_screenshot.`,
  } as const;
}

const DRAG_AT: ToolSpec = {
  name: "browser_drag_at",
  title: "Drag between points",
  description:
    "Drag from one point to another in the active tab's viewport. Use coordinates from browser_screenshot for a canvas or custom widget. Use browser_drag for elements with refs.",
  inputSchema: {
    type: "object",
    properties: {
      fromX: pointAxis("x", "Starting"),
      fromY: pointAxis("y", "Starting"),
      toX: pointAxis("x", "Ending"),
      toY: pointAxis("y", "Ending"),
    },
    required: ["fromX", "fromY", "toX", "toY"],
    additionalProperties: false,
  },
  defaultPolicy: "ask",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const FILL_FORM: ToolSpec = {
  name: "browser_fill_form",
  title: "Fill form fields",
  description:
    "Fill up to 50 fields on the active page in one call. Use refs from browser_snapshot, passing exactly one of text (for inputs), checked (for checkboxes and radios), or values (for multi-selects) per field. Call browser_click separately to submit the form.",
  inputSchema: {
    type: "object",
    properties: {
      fields: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        description:
          "The fields to fill in order. Pass each field's ref and exactly one of text, checked, or values.",
        items: {
          type: "object",
          properties: {
            ref: ELEMENT,
            text: {
              type: "string",
              maxLength: 20_000,
              description: "Text value for input fields.",
            },
            checked: {
              type: "boolean",
              description: "Checked state (true or false) for checkboxes and radios.",
            },
            values: {
              type: "array",
              maxItems: 100,
              items: { type: "string", maxLength: 1_000 },
              description: "Option values for multi-selects and select elements.",
            },
          },
          required: ["ref"],
          additionalProperties: false,
        },
      },
    },
    required: ["fields"],
    additionalProperties: false,
  },
  keyArgs: ["fields"],
  defaultPolicy: "ask",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const EVALUATE: ToolSpec = {
  name: "browser_evaluate",
  title: "Run page script",
  description:
    "Run JavaScript in the active page and return the result and its console messages. Use it to inspect or change app state. Sites outside loopback require site approval. Use browser_snapshot for the accessibility tree.",
  inputSchema: {
    type: "object",
    properties: {
      expression: {
        type: "string",
        maxLength: 20_000,
        description:
          "The expression to evaluate, e.g. document.title. With ref, pass a function body using el.",
      },
      ref: ELEMENT,
      timeoutMs: {
        type: "integer",
        minimum: 1_000,
        maximum: 60_000,
        description: "Execution deadline in milliseconds. Default 10000.",
      },
    },
    required: ["expression"],
    additionalProperties: false,
  },
  keyArgs: ["expression"],
  defaultPolicy: "ask",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const ORIGIN = {
  type: "string",
  maxLength: 300,
  description:
    "An exact http or https origin, e.g. http://localhost:4000. Defaults to the active page.",
} as const;

const STORAGE: ToolSpec = {
  name: "browser_storage",
  title: "Manage browser site data",
  description:
    "List or clear cookies, local storage and session storage. Use it to inspect saved state or reset a session. Sites outside loopback must be the active page and require site approval. Clearing cookies affects the shared browser profile.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "clear"],
        description: "Show or remove the selected site data.",
      },
      kinds: {
        type: "array",
        items: { type: "string", enum: ["cookies", "localStorage", "sessionStorage"] },
        minItems: 1,
        maxItems: 3,
        description: "Storage types to include. Defaults to all three.",
      },
      origin: ORIGIN,
      name: {
        type: "string",
        maxLength: 1_000,
        description: "Limit to one cookie name or storage key.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  keyArgs: ["action", "origin", "name"],
  defaultPolicy: "ask",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const VIEWPORT: ToolSpec = {
  name: "browser_viewport",
  title: "Set browser viewport",
  description:
    "Set viewport size and mobile emulation for this conversation's browser tabs. Use it to test a responsive layout. The person's takeover can temporarily override it.",
  inputSchema: {
    type: "object",
    properties: {
      preset: {
        type: "string",
        enum: ["desktop", "laptop", "tablet", "phone", "phone-landscape"],
        description: "A preset, e.g. phone for 390×844. Default desktop (1280×800).",
      },
      width: {
        type: "integer",
        minimum: 320,
        maximum: VIEWPORT_MAX.width,
        description: "Width in CSS pixels, e.g. 1024. Pass height too for a custom viewport.",
      },
      height: {
        type: "integer",
        minimum: 320,
        maximum: VIEWPORT_MAX.height,
        description: "Height in CSS pixels, e.g. 768. Pass width too for a custom viewport.",
      },
      deviceScaleFactor: {
        type: "number",
        minimum: 1,
        maximum: 3,
        description: "Pixel density override, e.g. 2. Defaults to the preset's scale.",
      },
      mobile: {
        type: "boolean",
        description:
          "Use touch emulation and a mobile user agent. Defaults to the preset's setting.",
      },
    },
    additionalProperties: false,
  },
  keyArgs: ["preset", "width", "height"],
  defaultPolicy: "allow",
  timeoutMs: TOOL_TIMEOUT_MS,
};

const PERMISSIONS: ToolSpec = {
  name: "browser_permissions",
  title: "Manage browser permissions",
  description:
    "List, grant or revoke supported web permissions for a site, or set the conversation's emulated location. Use it to test permission flows with fake media and the browser clipboard. Grants apply device-wide until the browser restarts. Clipboard read on a site outside loopback requires site approval.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "grant", "revoke"],
        description: "List or change the site's grants.",
      },
      origin: ORIGIN,
      permissions: {
        type: "array",
        items: { type: "string", enum: [...BROWSER_PERMISSIONS] },
        minItems: 1,
        maxItems: BROWSER_PERMISSIONS.length,
        description:
          "Permission names to grant or revoke. Camera and microphone use Chromium's fake devices.",
      },
      geolocation: {
        type: ["object", "null"],
        description: "An emulated position for all the conversation's tabs, or null to clear it.",
        properties: {
          latitude: {
            type: "number",
            minimum: -90,
            maximum: 90,
            description: "Latitude in degrees.",
          },
          longitude: {
            type: "number",
            minimum: -180,
            maximum: 180,
            description: "Longitude in degrees.",
          },
          accuracy: {
            type: "number",
            minimum: 0,
            description: "Accuracy in meters, default 0.",
          },
        },
        required: ["latitude", "longitude"],
        additionalProperties: false,
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  keyArgs: ["action", "origin"],
  defaultPolicy: "ask",
  timeoutMs: TOOL_TIMEOUT_MS,
};

/** Forward only the tool's schema fields. The runtime validates their types before invoking us. */
function devtool(deps: BrowserDeps, spec: ToolSpec, op: ToolOp["op"]): ToolHandler {
  return async (input, call) => {
    const args =
      typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
    const fields = Object.fromEntries(
      Object.keys(spec.inputSchema.properties ?? {})
        .filter((name) => args[name] !== undefined)
        .map((name) => [name, args[name]]),
    );
    return toResult(await runRequest(deps, call, { ...fields, op } as ToolOp));
  };
}

function permissionsTool(deps: BrowserDeps): ToolHandler {
  const base = devtool(deps, PERMISSIONS, "permissions");
  return async (input, call) => {
    const permissions =
      typeof input === "object" && input !== null
        ? (input as Record<string, unknown>).permissions
        : undefined;
    if (Array.isArray(permissions) && new Set(permissions).size !== permissions.length) {
      throw new ToolError(
        "browser_permissions does not accept duplicate permission names; pass each permission once and retry.",
      );
    }
    return base(input, call);
  };
}

function storageTool(deps: BrowserDeps): ToolHandler {
  const base = devtool(deps, STORAGE, "storage");
  return async (input, call) => {
    const kinds =
      typeof input === "object" && input !== null
        ? (input as Record<string, unknown>).kinds
        : undefined;
    if (Array.isArray(kinds) && new Set(kinds).size !== kinds.length) {
      throw new ToolError(
        "browser_storage does not accept duplicate storage kinds; pass each kind once and retry.",
      );
    }
    return base(input, call);
  };
}

function fillFormTool(deps: BrowserDeps): ToolHandler {
  return async (input, call) => {
    const rawFields =
      typeof input === "object" && input !== null
        ? (input as Record<string, unknown>).fields
        : undefined;
    if (!Array.isArray(rawFields)) {
      throw new ToolError(
        "browser_fill_form requires a fields array; pass fields with ref and one of text, checked, or values and retry.",
      );
    }
    const fields = rawFields.map((entry, index) => {
      const field =
        typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
      const refLabel =
        typeof field.ref === "string" && field.ref.length > 0 ? field.ref : `index ${index}`;
      const provided = [field.text, field.checked, field.values].filter((v) => v !== undefined);
      if (provided.length !== 1) {
        throw new ToolError(
          `Field ${refLabel} in browser_fill_form requires exactly one of text, checked, or values; pass one of them and retry.`,
        );
      }
      const value =
        field.text !== undefined
          ? field.text
          : field.checked !== undefined
            ? field.checked
            : field.values;
      return { ref: field.ref, value };
    });
    return toResult(await runRequest(deps, call, { op: "fill_form", fields } as ToolOp));
  };
}

export function registerDevTools(
  ctx: { tools: Pick<ExtensionContext["tools"], "register"> },
  deps: BrowserDeps,
): void {
  ctx.tools.register(VIEWPORT, devtool(deps, VIEWPORT, "viewport"));
  ctx.tools.register(PERMISSIONS, permissionsTool(deps));
  ctx.tools.register(CONSOLE, devtool(deps, CONSOLE, "console"));
  ctx.tools.register(NETWORK, devtool(deps, NETWORK, "network"));
  ctx.tools.register(EVALUATE, devtool(deps, EVALUATE, "evaluate"));
  ctx.tools.register(STORAGE, storageTool(deps));
  ctx.tools.register(PDF, devtool(deps, PDF, "pdf"));
  ctx.tools.register(DRAG, devtool(deps, DRAG, "drag"));
  ctx.tools.register(DRAG_AT, devtool(deps, DRAG_AT, "drag_at"));
  ctx.tools.register(FILL_FORM, fillFormTool(deps));
}
