import {
  EFFORT_VALUES,
  type Effort,
  ModelError,
  type ModelInfo,
  type ModelKind,
  type ModelParameter,
} from "@capybara-hq/plugin-sdk";
import type { ArkEndpoint } from "./endpoints.js";
import { fetchError, httpError } from "./errors.js";
import {
  cacheMinTokens,
  cachesAutomatically,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT,
  embeddingInfo,
  imageGenerationInfo,
  publisherOf,
} from "./tables.js";

/** Thinking can go quiet for a long time. */
const REASONING_IDLE_TIMEOUT_MS = 300_000;
const LIST_TIMEOUT_MS = 30_000;

/**
 * One entry of `GET /api/v3/models` (the inference key lists models; live 2026-11-08, cn-beijing,
 * 53 entries). Every field is optional here: the list mixes chat, embedding, image, video and 3D
 * models, and old entries carry little more than an id.
 */
interface RawModel {
  id?: unknown;
  name?: unknown;
  version?: unknown;
  domain?: unknown;
  status?: unknown;
  api_supported?: Record<string, unknown> | null;
  context_window?: unknown;
  max_output_tokens?: unknown;
  token_limits?: { context_window?: unknown; max_output_token_length?: unknown } | null;
  modalities?: { input_modalities?: unknown } | null;
  effort?: { supported_levels?: unknown; default_level?: unknown } | null;
  features?: {
    thinking?: { types?: unknown } | null;
    tools?: { function_calling?: unknown } | null;
    cache?: { prefix_cache?: unknown; session_cache?: unknown } | null;
  } | null;
}

const posInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Models still served: `Published`, and `Retiring` until their shutdown date. */
const listedStatus = (s: string): boolean => s === "Published" || s === "Retiring";

/**
 * The SDK kind of an entry, or null to skip it (no SDK kind: 3D generation, the smart router whose
 * limits and parameters the list leaves out, entries with no API). Chat needs the chat API;
 * embedding needs the multimodal embedding API and bundled facts (dimensions are not listed).
 */
function kindOf(raw: RawModel, id: string): ModelKind | null {
  const api = raw.api_supported ?? {};
  const domain = typeof raw.domain === "string" ? raw.domain : "";
  if ((domain === "LLM" || domain === "VLM") && api["chat/completions"] === true) return "chat";
  if (api["embeddings/multimodal"] === true && embeddingInfo(id) !== undefined) {
    return "embedding";
  }
  if (domain === "ImageGeneration") return "image_generation";
  if (domain === "VideoGeneration") return "video_generation";
  return null;
}

const temperature: ModelParameter = {
  key: "temperature",
  standard: "temperature",
  schema: { type: "number", minimum: 0, maximum: 2 },
  label: { zh: "温度", en: "Temperature" },
  description: {
    zh: "采样随机性，越高越发散",
    en: "Sampling randomness; higher is more diverse",
  },
};

/**
 * Parameters from the list: `thinking` (off / on) when the model can switch thinking both ways
 * (`features.thinking.types` has `enabled` and `disabled`); no default, since the API default
 * differs per model and endpoint. `effort` with the standard levels among `supported_levels`
 * (`minimal` / `none` are not standard and are left out), defaulting to the listed
 * `default_level` when it is one of them: the list states the API's own default.
 */
function parameters(raw: RawModel): ModelParameter[] {
  const out: ModelParameter[] = [];
  const types = strings(raw.features?.thinking?.types);
  if (types.includes("enabled") && types.includes("disabled")) {
    out.push({
      key: "thinking",
      standard: "thinking",
      schema: { type: "string", enum: ["off", "on"] },
      label: { zh: "思考模式", en: "Thinking" },
      description: { zh: "是否先思考再回答", en: "Whether the model thinks before answering" },
    });
  }
  if (raw.effort != null) {
    const supported = strings(raw.effort.supported_levels);
    const levels = EFFORT_VALUES.filter((l) => supported.includes(l));
    if (levels.length > 0) {
      const def = raw.effort.default_level;
      out.push({
        key: "effort",
        standard: "effort",
        schema: { type: "string", enum: levels },
        ...(typeof def === "string" && levels.includes(def as Effort) ? { default: def } : {}),
        label: { zh: "思考深度", en: "Effort" },
        description: {
          zh: "越高思考越充分，耗时与用量越多",
          en: "Higher means more thorough reasoning, more time and tokens",
        },
      });
    }
  }
  // Ark documents temperature 0-2; its default differs per model, so none is declared
  out.push(temperature);
  return out;
}

const NO_CAPABILITIES = {
  tools: false,
  vision: false,
  reasoning: false,
  midConversationSystem: false,
};

function formatDisplayName(
  id: string,
  name: string | undefined,
  version: string | undefined,
): string {
  if (name === undefined) return id;
  if (version === undefined) return name;
  return `${name} (${version})`;
}

function mapModel(raw: RawModel, id: string, kind: ModelKind): ModelInfo {
  const name = typeof raw.name === "string" && raw.name !== "" ? raw.name : undefined;
  const version = typeof raw.version === "string" && raw.version !== "" ? raw.version : undefined;
  const publisher = publisherOf(name ?? id);
  const common = {
    id,
    displayName: formatDisplayName(id, name, version),
    kind,
    ...(publisher !== undefined ? { publisher } : {}),
  };
  if (kind === "embedding") {
    const embedding = embeddingInfo(id);
    if (embedding === undefined) throw new Error("unreachable: kindOf checks the table");
    return {
      ...common,
      embedding,
      contextWindow: embedding.maxInputTokens,
      maxOutputTokens: 0,
      capabilities: NO_CAPABILITIES,
      parameters: [],
    };
  }
  if (kind !== "chat") {
    // The kernel ignores the chat fields. An image model the family table knows is callable
    // (`generateImage`); any other non-chat entry is list-only.
    const imageGeneration = kind === "image_generation" ? imageGenerationInfo(id) : undefined;
    return {
      ...common,
      ...(imageGeneration !== undefined ? { imageGeneration } : {}),
      contextWindow: 0,
      maxOutputTokens: 0,
      capabilities: NO_CAPABILITIES,
      parameters: [],
    };
  }
  const params = parameters(raw);
  const types = strings(raw.features?.thinking?.types);
  const reasoning = types.includes("enabled") || params.some((p) => p.key === "effort");
  const input = strings(raw.modalities?.input_modalities);
  return {
    ...common,
    contextWindow:
      posInt(raw.context_window) ??
      posInt(raw.token_limits?.context_window) ??
      DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens:
      posInt(raw.max_output_tokens) ??
      posInt(raw.token_limits?.max_output_token_length) ??
      DEFAULT_MAX_OUTPUT,
    capabilities: {
      tools: raw.features?.tools?.function_calling === true,
      vision: input.includes("image"),
      // Live 2026-11-08: the chat API read a PDF `file` part on the image-input models
      // (doubao-seed-2-0-lite, deepseek-v4-1-flash, kimi-k3-1-pro); the text-only
      // deepseek-v4-flash-ga answered without seeing it. So documents follow image input.
      documents: input.includes("image"),
      reasoning,
      // `[system]` user turns, see map-request.ts
      midConversationSystem: false,
    },
    ...(cachesAutomatically(id, raw.features?.cache)
      ? {
          // implicit: Volcengine stores prefixes on its own, no lifetime to choose, hits not promised
          cache: {
            mechanism: "implicit" as const,
            ttlOptions: [],
            ttlIsMinimum: false,
            refreshOnHit: false,
            ttlClock: "unknown" as const,
            minTokens: cacheMinTokens(id),
            guaranteed: false,
          },
        }
      : {}),
    ...(reasoning ? { streamIdleTimeoutMs: REASONING_IDLE_TIMEOUT_MS } : {}),
    parameters: params,
  };
}

/** The mapped list plus an index by the foundation model's `name` + `version` (for endpoints). */
export interface ArkCatalog {
  models: ModelInfo[];
  byNameVersion: Map<string, ModelInfo>;
}

export const nameVersionKey = (name: string, version: string) => `${name}\u0000${version}`;

async function fetchModelListData(
  baseUrl: string,
  apiKey: string | undefined,
  http: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const timeoutSignal = AbortSignal.timeout(LIST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await http(`${baseUrl}/models`, {
      headers: {
        ...(apiKey !== undefined && { authorization: `Bearer ${apiKey}` }),
        accept: "application/json",
      },
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
  } catch (cause) {
    if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
    throw fetchError(cause, "listing models");
  }
  if (!res.ok) {
    const error = await httpError(res, "listing models");
    if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
    throw error;
  }
  let body: { data?: unknown };
  try {
    body = (await res.json()) as { data?: unknown };
  } catch (cause) {
    if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
    if (timeoutSignal.aborted)
      throw new ModelError("timeout", "Ark: model listing timed out", { cause });
    throw new ModelError("server", "Ark: the model list is not JSON", { cause });
  }
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  if (timeoutSignal.aborted) throw new ModelError("timeout", "Ark: model listing timed out");
  if (!Array.isArray(body.data)) {
    throw new ModelError("server", "Ark: the model list has no data array");
  }
  return body.data;
}

function buildArkCatalog(entries: unknown[]): ArkCatalog {
  const models: ModelInfo[] = [];
  const byNameVersion = new Map<string, ModelInfo>();
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry as RawModel;
    if (typeof raw.id !== "string" || raw.id === "" || seen.has(raw.id)) continue;
    if (typeof raw.status === "string" && !listedStatus(raw.status)) continue;
    const kind = kindOf(raw, raw.id);
    if (kind === null) continue;
    seen.add(raw.id);
    const info = mapModel(raw, raw.id, kind);
    models.push(info);
    if (typeof raw.name === "string" && typeof raw.version === "string") {
      byNameVersion.set(nameVersionKey(raw.name, raw.version), info);
    }
  }
  return { models, byNameVersion };
}

/**
 * `GET {baseUrl}/models` with the inference key: the models the platform serves, as ModelInfo.
 * One odd entry is skipped, never the whole list. The account's inference endpoints (`ep-…`) are
 * not in it: they come from the control plane's ListEndpoints when management keys are set
 * (see `withEndpoints`).
 */
export async function listArkModels(
  baseUrl: string,
  apiKey: string | undefined,
  http: typeof fetch,
  signal?: AbortSignal,
): Promise<ArkCatalog> {
  const entries = await fetchModelListData(baseUrl, apiKey, http, signal);
  return buildArkCatalog(entries);
}

/**
 * The account's chat endpoints as models: id `ep-…`, the endpoint's name with its foundation
 * model's display name, and that model's kind, limits, capabilities and parameters from the list.
 * - Parameter defaults are dropped: an endpoint may set its own inference defaults
 *   (`InferenceDefaultParam`, e.g. thinking disabled or effort low, seen live), so the model's API
 *   default is not the endpoint's.
 * - Only chat endpoints: `embed` reads its facts by the model id, and an endpoint id would need the
 *   endpoint → model mapping at call time.
 * - Only `Running` endpoints; an endpoint whose foundation model the list does not have (retired,
 *   custom model, an unmapped kind) is skipped with one warn.
 */
export function withEndpoints(
  catalog: ArkCatalog,
  endpoints: ArkEndpoint[],
  warn: (msg: string, fields?: Record<string, unknown>) => void,
): ModelInfo[] {
  const out = [...catalog.models];
  const ids = new Set(out.map((m) => m.id));
  for (const ep of endpoints) {
    if (ids.has(ep.Id) || ep.Status !== "Running") continue;
    const model = ep.ModelReference?.FoundationModel;
    const fm =
      model !== undefined
        ? catalog.byNameVersion.get(nameVersionKey(model.Name, model.ModelVersion))
        : undefined;
    if (fm === undefined) {
      warn("ark: endpoint skipped, its foundation model is not in the model list", {
        endpoint: ep.Id,
        model,
      });
      continue;
    }
    if ((fm.kind ?? "chat") !== "chat") continue;
    ids.add(ep.Id);
    out.push({
      ...fm,
      id: ep.Id,
      displayName: `${ep.Name || ep.Id} (${fm.displayName})`,
      parameters: fm.parameters.map(({ default: _d, ...p }) => p),
    });
  }
  return out;
}
